import { App, Plugin, PluginSettingTab, Setting, ItemView, WorkspaceLeaf, setIcon, Notice, TFolder, TFile, FuzzySuggestModal, TAbstractFile, Menu, Modal, Platform, debounce } from 'obsidian';
// import ffmpegStatic from 'ffmpeg-static';
import { MediaItem, CrossPlayerData, CrossPlayerSettings, CrossPlayerSharedData, DeviceStateFile, DownloadStatus, ConsumptionStatBucket } from './types';
import { buildSharedDataPayload, mergeDeviceStates, isFileDeletionAuthoritative, DEFAULT_DELETED_FILE_GUARD_MS, DEFAULT_RECREATED_FILE_TOLERANCE_MS } from './sync';
import Sortable from 'sortablejs';

interface ActiveDownload extends DownloadStatus {
    childProcess?: SpawnedProcess;
    /** Separate yt-dlp process that resolves the media title. */
    titleProcess?: SpawnedProcess;
    /** Numeric, monotonic progress used by the download panel. */
    progressValue?: number;
    /** Automatic restart attempts already used for this download. */
    autoRetries?: number;
    /** Vault-relative files this download produced (from yt-dlp output). */
    outputPaths?: string[];
}

interface DeviceStatus {
    id: string;
    name: string;
    freeSpace: number; // in bytes
    timestamp: number;
}

type DownloadRowRefs = {
    root: HTMLElement;
    nameEl: HTMLElement;
    percentEl: HTMLElement;
    fillEl: HTMLElement;
    metaEl: HTMLElement;
    actionsEl: HTMLElement;
    status: string;
};

interface StoredManifestData {
    id?: string;
    version?: string;
}

interface VaultAdapterWithBasePath {
    getBasePath(): string;
}

interface SpawnedProcessStream {
    on(event: 'data', callback: (data: Uint8Array | string) => void): void;
}

interface SpawnedProcess {
    stdout?: SpawnedProcessStream;
    stderr?: SpawnedProcessStream;
    on(event: 'error', callback: (error: Error) => void): void;
    on(event: 'close', callback: (code: number | null) => void): void;
    kill(): void;
}

type SpawnFunction = (
    command: string,
    args: string[],
    options: { cwd?: string; env?: Record<string, string | undefined> }
) => SpawnedProcess;

interface ChildProcessModule {
    spawn: SpawnFunction;
}

interface NodeProcessInfo {
    env: Record<string, string | undefined>;
    platform: string;
}

interface AudioContextWindow extends Window {
    AudioContext?: typeof AudioContext;
    webkitAudioContext?: typeof AudioContext;
    require?: (moduleName: string) => unknown;
}

const VIEW_TYPE_CROSS_PLAYER_LIST = "cross-player-list-view";
const VIEW_TYPE_CROSS_PLAYER_MAIN = "cross-player-main-view";

const DEFAULT_SETTINGS: CrossPlayerSettings = {
    watchedFolder: '',
    defaultPlaybackSpeed: 2.0,
    speedPresets: '1, 1.5, 2, 2.5',
    sleepTimerPresets: '5, 15, 30, 45, 60, 90',
    seekSecondsForward: 10,
    seekSecondsBackward: 10,
    youtubeDlpPath: 'yt-dlp',
    ffmpegPath: '',
    jsRuntimePath: '',
    downloadFolder: '',
    showMediaIndicator: true,
    storageLimitGB: 10,
    autoplayNext: true,
    showProgressColor: true,
    pauseOnMobileTap: true,
    wrapQueueText: false,
    volumeBoostPercent: 100,
    soundNormalization: false
}

const LAST_WATCHED_FOLDER_KEY = 'cross-player:last-good-watched-folder';
const REQUIRED_PLUGIN_FILES = ['manifest.json', 'main.js'];
const DEVICE_STATE_DIR = 'state';
const DEVICE_STATE_SCHEMA_VERSION = 1;
const DELETED_PATH_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const RECENT_DOWNLOAD_OUTPUT_TTL_MS = 15 * 60 * 1000;
const ADDED_NOTICE_DEDUPE_MS = 60 * 1000;
const MAX_AUTO_DOWNLOAD_RETRIES = 1;
const AUDIO_EXTENSIONS = ['mp3', 'wav', 'ogg', 'opus', 'm4a', 'm4b', 'weba', 'aac', 'flac', 'aif', 'aiff', 'caf'];
const VIDEO_EXTENSIONS = ['mp4', 'webm', 'ogv', 'mkv', '3gp'];
const SUPPORTED_MEDIA_EXTENSIONS = [...VIDEO_EXTENSIONS, ...AUDIO_EXTENSIONS];

type FileDeletionDisposition = 'keep' | 'wait' | 'delete';

export default class CrossPlayerPlugin extends Plugin {
    data: CrossPlayerData;
    listView: CrossPlayerListView | null = null;
    mainView: CrossPlayerMainView | null = null;
    activeDownloads: ActiveDownload[] = [];
    // Finished downloads that already left activeDownloads still count in the
    // current batch's total progress, so removing a finished row does not make
    // the total jump. Reset when the batch is empty.
    private completedDownloadCount: number = 0;
    // One "added to queue" notice per path, even when several vault events
    // report the same file while a download or sync settles.
    private notifiedAdditions: Map<string, number> = new Map();
    private isBulkScanInProgress: boolean = false;
    debouncedReload: () => void = () => undefined;

    deviceId: string = '';
    deviceName: string = '';
    dynamicStorageLimit: number = 0; // bytes
    limitingDevice: string = '';

    debouncedUpdateDeviceStatus: () => void = () => undefined;
    lastSyncIssueKey: string = '';
    lastKnownDataMtime: number = 0;
    lastKnownDataSize: number = 0;
    isReloadingSyncedData: boolean = false;
    private saveDataChain: Promise<void> = Promise.resolve();
    private saveInProgress: number = 0;
    private pendingQueueChange: boolean = false;
    private deferredMetadataPaths: Set<string> = new Set();
    private deferredMetadataTimer: number | null = null;
    private isHydratingDeferredMetadata: boolean = false;
    private pendingPlaybackStateKeys: Set<string> = new Set();

    // Per-device sync state. Every device is the only writer of its own
    // state file, so sync tools never have to resolve concurrent writes.
    private deviceStateWriteChain: Promise<void> = Promise.resolve();
    private deviceStateSaveInProgress: number = 0;
    private lastKnownStateFileStat: Record<string, string> = {};
    private lastSharedDataJson: string = '';
    private lastPersistedDeviceStateComparable: string = '';
    private sharedDataRepairPending: boolean = false;
    private recentDownloadOutputs: Map<string, number> = new Map();
    private tombstoneRecheckTimers: Map<string, number> = new Map();

    // Sleep timer state is intentionally in-memory only: it is device-local
    // and must not be synced through data.json.
    private sleepTimerEndsAt: number | null = null;
    private sleepTimerMinutes: number | null = null;
    private sleepTimerStopAtFileEnd: boolean = false;

    private getLocalStorage(): Storage | null {
        if (typeof window === 'undefined') return null;
        return window.localStorage;
    }

    private getStoredString(key: string): string {
        try {
            return this.getLocalStorage()?.getItem(key) ?? '';
        } catch (error) {
            console.warn('[Cross Player] Failed to read local storage', error);
            return '';
        }
    }

    private setStoredString(key: string, value: string) {
        try {
            const storage = this.getLocalStorage();
            if (!storage) return;

            if (value) {
                storage.setItem(key, value);
            } else {
                storage.removeItem(key);
            }
        } catch (error) {
            console.warn('[Cross Player] Failed to write local storage', error);
        }
    }

    private getDesktopRequire(): AudioContextWindow['require'] | null {
        const runtimeWindow = window as AudioContextWindow;
        return typeof runtimeWindow.require === 'function' ? runtimeWindow.require : null;
    }

    private getNodeProcess(): NodeProcessInfo | null {
        // Read the Node.js process object without referencing the `process`
        // global directly, so TypeScript never resolves it as `any`
        // (community review: no-unsafe-member-access on process.env).
        // Prefer activeWindow for popout compatibility, fall back to window.
        const scope = typeof activeWindow !== 'undefined' ? activeWindow : window;
        const holder = scope as unknown as { process?: unknown };
        const proc = holder.process;
        if (!proc || typeof proc !== 'object') return null;
        const record = proc as Record<string, unknown>;
        const env: Record<string, string | undefined> = {};
        const rawEnv = record['env'];
        if (rawEnv && typeof rawEnv === 'object') {
            for (const key of Object.keys(rawEnv)) {
                const value: unknown = (rawEnv as Record<string, unknown>)[key];
                env[key] = typeof value === 'string' ? value : undefined;
            }
        }
        const platformRaw: unknown = record['platform'];
        return { env, platform: typeof platformRaw === 'string' ? platformRaw : '' };
    }

    private getMediaItemKeys(item: MediaItem): string[] {
        return [`id:${item.id}`, `path:${item.path}`];
    }

    markPlaybackStateChanged(item: MediaItem, timestamp: number = Date.now()) {
        // Strictly increase relative to the newest value this device has seen.
        // Wall clocks can be skewed between devices; without the bump, a device
        // whose clock is behind would keep producing "older" progress and its
        // playback would lose every merge until the clock caught up.
        item.playbackUpdatedAt = Math.max(timestamp, (item.playbackUpdatedAt || 0) + 1);
        for (const key of this.getMediaItemKeys(item)) {
            this.pendingPlaybackStateKeys.add(key);
        }
    }

    private findMatchingQueueItem(queue: MediaItem[] | undefined, item: MediaItem): MediaItem | undefined {
        return queue?.find(candidate => candidate.id === item.id)
            || queue?.find(candidate => candidate.path === item.path);
    }

    findQueueItem(idOrPath: string, path?: string): MediaItem | undefined {
        return this.data.queue.find(item => item.id === idOrPath)
            || (path ? this.data.queue.find(item => item.path === path) : undefined)
            || this.data.queue.find(item => item.path === idOrPath);
    }

    private getCurrentQueueIndex(): number {
        const currentItem = this.mainView?.currentItem;
        if (!currentItem) return -1;
        return this.data.queue.findIndex(item =>
            item.id === currentItem.id || item.path === currentItem.path
        );
    }

    /**
     * Two devices can end up with the same path under different item ids
     * (an independently discovered file, or a rename arriving via sync).
     * Keep one entry per path, preferring the newest playback snapshot, so
     * the queue never shows duplicates and progress cannot split in two.
     */
    private dedupeQueueByPath(): boolean {
        const byPath = new Map<string, MediaItem>();
        const deduped: MediaItem[] = [];
        let changed = false;

        for (const item of this.data.queue) {
            const existing = byPath.get(item.path);
            if (!existing) {
                byPath.set(item.path, item);
                deduped.push(item);
                continue;
            }

            changed = true;
            if ((item.playbackUpdatedAt || 0) > (existing.playbackUpdatedAt || 0)) {
                this.copyPlaybackState(existing, item);
            }
            if ((item.duration || 0) > (existing.duration || 0)) {
                existing.duration = item.duration;
            }
            if ((item.size || 0) > (existing.size || 0)) {
                existing.size = item.size;
            }
        }

        if (changed) {
            this.data.queue = deduped;
        }
        return changed;
    }

    private copyPlaybackState(target: MediaItem, source: MediaItem) {
        target.position = source.position || 0;
        target.status = source.status;
        target.finished = source.finished;
        target.countedAsConsumed = source.countedAsConsumed;
        target.consumedAt = source.consumedAt;
        target.playbackUpdatedAt = source.playbackUpdatedAt;
    }

    markQueueChanged() {
        // Same monotonic rule as playback: a local queue edit must beat every
        // snapshot this device has already merged, even with clock skew.
        this.data.queueUpdatedAt = Math.max(Date.now(), (this.data.queueUpdatedAt || 0) + 1);
        this.pendingQueueChange = true;
    }

    private hasUnsyncedChanges(): boolean {
        return this.saveInProgress > 0
            || this.pendingQueueChange
            || this.pendingPlaybackStateKeys.size > 0;
    }

    private getDeletedPaths(): Record<string, number> {
        if (!this.data.deletedPaths || typeof this.data.deletedPaths !== 'object') {
            this.data.deletedPaths = {};
        }
        return this.data.deletedPaths;
    }

    private getDeletedFiles(): Record<string, number> {
        if (!this.data.deletedFiles || typeof this.data.deletedFiles !== 'object') {
            this.data.deletedFiles = {};
        }
        return this.data.deletedFiles;
    }

    private setTombstone(target: Record<string, number>, path: string, timestamp: number) {
        target[path] = Math.max(target[path] || 0, timestamp);
        // Bound growth: keep at most 200 most recent entries.
        const keys = Object.keys(target);
        if (keys.length > 200) {
            keys.sort((a, b) => (target[a] || 0) - (target[b] || 0));
            for (let i = 0; i < keys.length - 200; i++) {
                delete target[keys[i]];
            }
        }
    }

    private markPathDeleted(path: string, timestamp: number = Date.now(), deleteFile: boolean = false) {
        this.setTombstone(this.getDeletedPaths(), path, timestamp);
        if (deleteFile) {
            // A stronger tombstone: this path was explicitly removed from disk,
            // so stale copies restored by a sync tool must be deleted too.
            this.setTombstone(this.getDeletedFiles(), path, timestamp);
        }
    }

    private clearPathDeleted(path: string) {
        const deleted = this.getDeletedPaths();
        if (deleted[path] !== undefined) {
            delete deleted[path];
        }
        const deletedFiles = this.getDeletedFiles();
        if (deletedFiles[path] !== undefined) {
            delete deletedFiles[path];
        }
    }

    private pruneDeletedPaths(maxAgeMs: number = DELETED_PATH_MAX_AGE_MS) {
        const cutoff = Date.now() - maxAgeMs;
        for (const tombstones of [this.getDeletedPaths(), this.getDeletedFiles()]) {
            for (const path of Object.keys(tombstones)) {
                if ((tombstones[path] || 0) < cutoff) {
                    delete tombstones[path];
                }
            }
        }
    }

    private mergeTombstoneMap(
        diskDeleted: Record<string, number> | undefined,
        localDeleted: Record<string, number>
    ): Record<string, number> {
        const merged: Record<string, number> = { ...(diskDeleted ?? {}) };
        for (const path of Object.keys(localDeleted)) {
            const ts: number = localDeleted[path] || 0;
            merged[path] = Math.max(merged[path] || 0, ts);
        }
        return merged;
    }

    private mergeDeletedPaths(diskDeleted?: Record<string, number>): Record<string, number> {
        this.data.deletedPaths = this.mergeTombstoneMap(diskDeleted, this.getDeletedPaths());
        this.pruneDeletedPaths();
        return this.getDeletedPaths();
    }

    private mergeDeletedFiles(diskDeleted?: Record<string, number>): Record<string, number> {
        this.data.deletedFiles = this.mergeTombstoneMap(diskDeleted, this.getDeletedFiles());
        this.pruneDeletedPaths();
        return this.getDeletedFiles();
    }

    private isPathTombstoned(path: string): boolean {
        return this.getDeletedPaths()[path] !== undefined
            || this.getDeletedFiles()[path] !== undefined;
    }

    private isRecentDownloadOutput(path: string): boolean {
        const expiresAt = this.recentDownloadOutputs.get(path);
        if (expiresAt === undefined) return false;
        if (expiresAt < Date.now()) {
            this.recentDownloadOutputs.delete(path);
            return false;
        }
        return true;
    }

    private rememberDownloadOutput(rawPath: string, cwd: string): string | null {
        let candidate = rawPath.trim().replace(/^["']+|["']+$/g, '');
        if (!candidate) return null;

        const isAbsolute = candidate.startsWith('/') || /^[A-Za-z]:[\\/]/.test(candidate);
        if (!isAbsolute) {
            candidate = `${cwd.replace(/[\\/]+$/, '')}/${candidate}`;
        }

        const relative = this.getVaultRelativePath(candidate);
        if (!relative) return null;

        const normalized = relative.replace(/\\/g, '/').replace(/^\/+/, '');
        if (!normalized || normalized.split('/').includes('..')) return null;

        this.recentDownloadOutputs.set(normalized, Date.now() + RECENT_DOWNLOAD_OUTPUT_TTL_MS);

        // A fresh download is an intentional recreation, not a sync
        // resurrection. Let it queue normally even if the same path was
        // deleted moments earlier.
        if (this.isPathTombstoned(normalized)) {
            this.clearPathDeleted(normalized);
            void this.saveData(false);
        }

        return normalized;
    }

    private getFileDeletionDisposition(path: string, fileModifiedAt: number): FileDeletionDisposition {
        const deletedAt = this.getDeletedFiles()[path];
        if (deletedAt === undefined) return 'keep';
        if (this.isRecentDownloadOutput(path)) return 'keep';

        const authoritative = isFileDeletionAuthoritative(deletedAt, fileModifiedAt, {
            now: Date.now(),
            guardMs: DEFAULT_DELETED_FILE_GUARD_MS,
            recreateToleranceMs: DEFAULT_RECREATED_FILE_TOLERANCE_MS
        });
        if (!authoritative) return 'keep';

        if (fileModifiedAt <= deletedAt + DEFAULT_RECREATED_FILE_TOLERANCE_MS) {
            // Clearly an older copy brought back by a sync tool.
            return 'delete';
        }
        // The file has a fresh mtime, but the delete is still recent. A sync
        // tool may have recreated it; hide it now and re-check after the
        // guard window so an intentional new download is not lost.
        return 'wait';
    }

    private scheduleTombstoneRecheck(path: string, delayMs: number) {
        if (this.tombstoneRecheckTimers.has(path)) return;

        const timer = window.setTimeout(() => {
            this.tombstoneRecheckTimers.delete(path);
            const file = this.app.vault.getAbstractFileByPath(path);
            if (file instanceof TFile) {
                void this.handleFileChange(file);
            }
        }, Math.max(1000, delayMs));
        this.tombstoneRecheckTimers.set(path, timer);
    }

    getDeviceStateDirPath(): string {
        return `${this.manifest.dir}/${DEVICE_STATE_DIR}`;
    }

    getDeviceStatePath(deviceId: string = this.deviceId): string {
        return `${this.getDeviceStateDirPath()}/${deviceId || 'unknown-device'}.json`;
    }

    isDeviceStatePath(path: string): boolean {
        const dir = this.getDeviceStateDirPath();
        return path.startsWith(dir + '/') && path.endsWith('.json') && !path.endsWith('.tmp');
    }

    private async ensureDeviceStateDir() {
        const dir = this.getDeviceStateDirPath();
        const adapter = this.app.vault.adapter;
        if (await adapter.exists(dir)) return;

        try {
            await adapter.mkdir(dir);
        } catch (error) {
            // Another call may have created it between exists() and mkdir().
            if (!(await adapter.exists(dir))) {
                throw error;
            }
        }
    }

    private parseDeviceState(text: string): DeviceStateFile | null {
        try {
            const parsed = (text.trim() ? JSON.parse(text) : null) as Partial<DeviceStateFile> | null;
            if (!parsed || typeof parsed !== 'object') return null;
            if (typeof parsed.deviceId !== 'string' || !Array.isArray(parsed.queue)) return null;

            return {
                schemaVersion: typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 1,
                deviceId: parsed.deviceId,
                deviceName: typeof parsed.deviceName === 'string' ? parsed.deviceName : undefined,
                updatedAt: typeof parsed.updatedAt === 'number' ? parsed.updatedAt : 0,
                queueUpdatedAt: typeof parsed.queueUpdatedAt === 'number' ? parsed.queueUpdatedAt : 0,
                queue: parsed.queue,
                deletedPaths: parsed.deletedPaths && typeof parsed.deletedPaths === 'object'
                    ? parsed.deletedPaths
                    : {},
                deletedFiles: parsed.deletedFiles && typeof parsed.deletedFiles === 'object'
                    ? parsed.deletedFiles
                    : {},
                queueScrollTop: typeof parsed.queueScrollTop === 'number' ? parsed.queueScrollTop : 0
            };
        } catch (error) {
            console.warn('[Cross Player] Could not parse a device state file', error);
            return null;
        }
    }

    private async readDeviceStateFiles(): Promise<DeviceStateFile[]> {
        const dir = this.getDeviceStateDirPath();
        const adapter = this.app.vault.adapter;
        if (!(await adapter.exists(dir))) return [];

        let listing: { files: string[]; folders: string[] };
        try {
            listing = await adapter.list(dir);
        } catch (error) {
            console.warn('[Cross Player] Could not list device state directory', error);
            return [];
        }

        const states: DeviceStateFile[] = [];
        for (const path of listing.files) {
            if (!this.isDeviceStatePath(path)) continue;
            try {
                const text = await adapter.read(path);
                const state = this.parseDeviceState(text);
                if (state) states.push(state);
            } catch (error) {
                // A sync tool can expose a file mid-write. Keep the other
                // devices' state and retry on the next poll.
                console.warn('[Cross Player] Could not read device state file', path, error);
            }
        }

        return states;
    }

    private async getDeviceStateFingerprints(): Promise<Record<string, string>> {
        const dir = this.getDeviceStateDirPath();
        const adapter = this.app.vault.adapter;
        const fingerprints: Record<string, string> = {};
        if (!(await adapter.exists(dir))) return fingerprints;

        let listing: { files: string[]; folders: string[] };
        try {
            listing = await adapter.list(dir);
        } catch (error) {
            console.warn('[Cross Player] Could not list device state directory', error);
            return fingerprints;
        }

        for (const path of listing.files) {
            if (!this.isDeviceStatePath(path)) continue;
            const stat = await adapter.stat(path);
            if (stat) {
                fingerprints[path] = `${stat.mtime}:${stat.size}`;
            }
        }

        return fingerprints;
    }

    private buildDeviceState(): DeviceStateFile {
        return {
            schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
            deviceId: this.deviceId || 'unknown-device',
            deviceName: this.deviceName,
            updatedAt: Date.now(),
            queueUpdatedAt: this.data.queueUpdatedAt || 0,
            queue: this.data.queue.map(item => ({ ...item })),
            deletedPaths: { ...this.getDeletedPaths() },
            deletedFiles: { ...this.getDeletedFiles() },
            queueScrollTop: this.data.queueScrollTop || 0
        };
    }

    private async persistDeviceState(): Promise<void> {
        const runWrite = async (): Promise<void> => {
            this.deviceStateSaveInProgress++;
            try {
                const state = this.buildDeviceState();
                const comparable = JSON.stringify({ ...state, updatedAt: 0 });
                const statePath = this.getDeviceStatePath(state.deviceId);

                // Avoid rewriting an identical snapshot on every settings
                // save. If the file disappeared or was replaced by a sync
                // tool, the fingerprint check forces a rewrite.
                const existingStat = await this.app.vault.adapter.stat(statePath);
                const existingFingerprint = existingStat
                    ? `${existingStat.mtime}:${existingStat.size}`
                    : '';
                if (
                    comparable === this.lastPersistedDeviceStateComparable
                    && existingFingerprint === (this.lastKnownStateFileStat[statePath] || '')
                    && existingFingerprint !== ''
                ) {
                    return;
                }

                await this.ensureDeviceStateDir();
                const text = JSON.stringify(state, null, 2);
                const tempPath = `${statePath}.tmp`;

                try {
                    await this.app.vault.adapter.write(tempPath, text);
                    await this.app.vault.adapter.rename(tempPath, statePath);
                } catch (error) {
                    // Some adapters do not allow rename() to overwrite an
                    // existing file. Fall back to a direct write and clean up
                    // the temporary file.
                    await this.app.vault.adapter.write(statePath, text);
                    try {
                        await this.app.vault.adapter.remove(tempPath);
                    } catch (cleanupError) {
                        // Ignore: the temp file is ignored by readers.
                    }
                }

                const stat = await this.app.vault.adapter.stat(statePath);
                this.lastKnownStateFileStat[statePath] = stat
                    ? `${stat.mtime}:${stat.size}`
                    : '';
                this.lastPersistedDeviceStateComparable = comparable;
            } finally {
                this.deviceStateSaveInProgress--;
            }
        };

        const queuedWrite: Promise<void> = this.deviceStateWriteChain
            .catch(() => {})
            .then(runWrite);
        this.deviceStateWriteChain = queuedWrite.catch(() => {});
        await queuedWrite;
    }

    private buildSharedPayload(): CrossPlayerSharedData {
        return buildSharedDataPayload(
            this.data.settings,
            this.data.playbackSpeed,
            this.data.consumptionStats
        );
    }

    private async persistSharedDataIfChanged(force: boolean = false): Promise<void> {
        const payload = this.buildSharedPayload();
        const serialized = JSON.stringify(payload);
        if (!force && serialized === this.lastSharedDataJson) return;

        await super.saveData(payload);
        this.lastSharedDataJson = serialized;
        await this.refreshTrackedDataFileState();
    }

    private async haveSyncedFilesChanged(): Promise<boolean> {
        const dataStat = await this.getPluginDataStat();
        const nextMtime = dataStat?.mtime ?? 0;
        const nextSize = dataStat?.size ?? 0;
        if (nextMtime !== this.lastKnownDataMtime || nextSize !== this.lastKnownDataSize) {
            return true;
        }

        const fingerprints = await this.getDeviceStateFingerprints();
        const oldKeys = Object.keys(this.lastKnownStateFileStat);
        const newKeys = Object.keys(fingerprints);
        if (oldKeys.length !== newKeys.length) return true;

        for (const path of newKeys) {
            if (fingerprints[path] !== this.lastKnownStateFileStat[path]) {
                return true;
            }
        }

        return false;
    }

    private loadDesktopModule<T>(moduleParts: string[]): T | null {
        const desktopRequire = this.getDesktopRequire();
        if (!desktopRequire) return null;

        try {
            return desktopRequire(moduleParts.join('')) as T;
        } catch (error) {
            console.warn('[Cross Player] Failed to load desktop module', error);
            return null;
        }
    }

    private getSpawnFunction(): SpawnFunction | null {
        const childProcessModule = this.loadDesktopModule<ChildProcessModule>(['child', '_', 'process']);
        return childProcessModule?.spawn ?? null;
    }

    private getVaultBasePath(): string | null {
        const adapter = this.app.vault.adapter as Partial<VaultAdapterWithBasePath>;
        return typeof adapter.getBasePath === 'function' ? adapter.getBasePath() : null;
    }

    private buildAbsoluteVaultPath(relativePath: string): string | null {
        const basePath = this.getVaultBasePath();
        if (!basePath) return null;
        const normalizedBase = basePath.replace(/[\\/]+$/, '');
        const normalizedRelative = relativePath.replace(/^[/\\]+/, '');
        return normalizedRelative ? `${normalizedBase}/${normalizedRelative}` : normalizedBase;
    }

    private getVaultRelativePath(absolutePath: string): string | null {
        const basePath = this.getVaultBasePath();
        if (!basePath) return null;

        const normalizedBase = basePath.replace(/\\/g, '/').replace(/\/+$/, '');
        const normalizedAbsolute = absolutePath.replace(/\\/g, '/');
        if (normalizedAbsolute === normalizedBase) return '';
        if (!normalizedAbsolute.startsWith(normalizedBase + '/')) return null;
        return normalizedAbsolute.slice(normalizedBase.length + 1);
    }

    getLastGoodWatchedFolder(): string {
        return this.getStoredString(LAST_WATCHED_FOLDER_KEY);
    }

    setLastGoodWatchedFolder(path: string) {
        this.setStoredString(LAST_WATCHED_FOLDER_KEY, path);
    }

    isPathInsideWatchedFolder(path: string, watchedFolder: string = this.data?.settings?.watchedFolder ?? ''): boolean {
        if (!watchedFolder) return true;
        return path === watchedFolder || path.startsWith(watchedFolder + '/');
    }

    private collectMediaFiles(folder: TFolder): TFile[] {
        const files: TFile[] = [];

        const visitFolder = (currentFolder: TFolder) => {
            for (const child of currentFolder.children) {
                if (child instanceof TFile) {
                    files.push(child);
                } else if (child instanceof TFolder) {
                    visitFolder(child);
                }
            }
        };

        visitFolder(folder);
        return files;
    }

    getVaultFolders(): TFolder[] {
        const folders: TFolder[] = [];

        const visitFolder = (currentFolder: TFolder) => {
            folders.push(currentFolder);
            for (const child of currentFolder.children) {
                if (child instanceof TFolder) {
                    visitFolder(child);
                }
            }
        };

        visitFolder(this.app.vault.getRoot());
        return folders;
    }

    rememberQueueScrollPosition() {
        this.listView?.captureScrollPosition();
    }

    async reportSyncIssue(issueKey: string, message: string) {
        if (this.lastSyncIssueKey === issueKey) return;
        this.lastSyncIssueKey = issueKey;
        new Notice(message, 9000);
    }

    clearSyncIssue(issueKey?: string) {
        if (!issueKey || this.lastSyncIssueKey === issueKey) {
            this.lastSyncIssueKey = '';
        }
    }

    getPluginDataPath() {
        return `${this.manifest.dir}/data.json`;
    }

    async getPluginDataStat() {
        try {
            return await this.app.vault.adapter.stat(this.getPluginDataPath());
        } catch (error) {
            console.warn('[Cross Player] Failed to stat data.json', error);
            return null;
        }
    }

    async refreshTrackedDataFileState() {
        const stat = await this.getPluginDataStat();
        this.lastKnownDataMtime = stat?.mtime ?? 0;
        this.lastKnownDataSize = stat?.size ?? 0;
        this.lastKnownStateFileStat = await this.getDeviceStateFingerprints();
    }

    private isConfirmedDeletedPath(path: string): boolean {
        const file = this.app.vault.getAbstractFileByPath(path);
        const fileDeletedAt = this.getDeletedFiles()[path];
        if (fileDeletedAt !== undefined) {
            if (!(file instanceof TFile)) return true;
            return this.getFileDeletionDisposition(path, file.stat.mtime) !== 'keep';
        }

        if (this.getDeletedPaths()[path] === undefined) return false;
        // Missing file + queue tombstone = confirmed delete. A file that
        // still exists wins so partial sync cannot remove a real queue item.
        return !file;
    }

    private pruneDeletedQueueItems(): boolean {
        const before = this.data.queue.length;
        this.data.queue = this.data.queue.filter(item => !this.isConfirmedDeletedPath(item.path));
        return this.data.queue.length !== before;
    }

    /**
     * Enforce explicit file deletions on this device. A peer may have
     * received the delete while an older copy of the file was already on
     * disk; deleting it here stops the sync tool from offering that copy
     * back to the device where the user pressed Delete.
     */
    private async enforceFileDeletionTombstones(): Promise<boolean> {
        let changed = false;

        for (const path of Object.keys(this.getDeletedFiles())) {
            const file = this.app.vault.getAbstractFileByPath(path);
            if (!(file instanceof TFile)) continue;

            const disposition = this.getFileDeletionDisposition(path, file.stat.mtime);
            if (disposition === 'keep') {
                this.clearPathDeleted(path);
                changed = true;
                continue;
            }
            if (disposition === 'wait') {
                this.scheduleTombstoneRecheck(
                    path,
                    DEFAULT_DELETED_FILE_GUARD_MS - (Date.now() - this.getDeletedFiles()[path])
                );
                continue;
            }

            try {
                await this.permanentlyDeleteVaultFile(file);
                changed = true;
            } catch (error) {
                console.error('[Cross Player] Failed to remove a resurrected file', path, error);
            }
        }

        if (this.pruneDeletedQueueItems()) {
            this.markQueueChanged();
            changed = true;
        }

        return changed;
    }

    async reloadSyncedDataIfChanged(force: boolean = false) {
        if (this.isReloadingSyncedData) return;
        // Never reload in the middle of a save: the on-disk read would be
        // stale and loadData() would discard what we are writing.
        if (this.saveInProgress > 0 || this.deviceStateSaveInProgress > 0) return;
        // Skip background reloads while local edits haven't been saved yet
        // (delete/reorder in flight, position dirty). The next 5s tick or
        // focus event retries after the save completes. Explicit force
        // reloads (manual command) still go through.
        if (!force && this.hasUnsyncedChanges()) return;

        const changed = force || await this.haveSyncedFilesChanged();
        if (!changed) return;

        // Stash in-memory state before the destructive loadData(). Even with
        // per-device files, a save can be in flight when a sync tool lands a
        // newer snapshot; keeping the newer in-memory playback prevents a
        // short window of progress loss.
        const prevQueue: MediaItem[] = this.data?.queue ?? [];
        const prevDeleted: Record<string, number> = { ...(this.data?.deletedPaths ?? {}) };
        const prevDeletedFiles: Record<string, number> = { ...(this.data?.deletedFiles ?? {}) };
        const prevStats: Record<string, ConsumptionStatBucket> = { ...(this.data?.consumptionStats ?? {}) };

        this.isReloadingSyncedData = true;
        try {
            await this.loadData();
            // Union tombstones + stats so both sides learn deletes/completions
            // even if a state file was delivered late.
            this.mergeDeletedPaths(prevDeleted);
            this.mergeDeletedFiles(prevDeletedFiles);
            if (Object.keys(prevStats).length > 0) {
                this.data.consumptionStats = Object.assign({}, this.data.consumptionStats ?? {}, prevStats);
            }

            const enforcedDeletions = await this.enforceFileDeletionTombstones();
            if (enforcedDeletions) {
                this.pendingQueueChange = true;
            }

            // Restore any in-memory playback that is newer than the merged
            // state (for example, a save that had not reached disk yet).
            let healedPlayback = false;
            for (const newItem of this.data.queue) {
                const oldItem = this.findMatchingQueueItem(prevQueue, newItem);
                if (!oldItem) continue;
                const newTs = newItem.playbackUpdatedAt || 0;
                const oldTs = oldItem.playbackUpdatedAt || 0;
                if (oldTs > newTs) {
                    const isCurrentlyPlayingLocally = !!this.mainView
                        && !!this.mainView.currentItem
                        && (
                            this.mainView.currentItem.id === newItem.id
                            || this.mainView.currentItem.path === newItem.path
                        )
                        && !!this.mainView.isActivelyPlayingLocally();
                    if (!isCurrentlyPlayingLocally) {
                        this.copyPlaybackState(newItem, oldItem);
                        this.markPlaybackStateChanged(newItem, newItem.playbackUpdatedAt || Date.now());
                        healedPlayback = true;
                    }
                }
                if ((!newItem.duration || newItem.duration <= 0) && oldItem.duration && oldItem.duration > 0) {
                    newItem.duration = oldItem.duration;
                }
                if (!newItem.size && oldItem.size) {
                    newItem.size = oldItem.size;
                }
            }

            await this.validatePluginSyncHealth();
            if (healedPlayback || enforcedDeletions) {
                // Persist the healed version / confirmed deletes back into
                // this device's file. saveData() refreshes the tracked
                // fingerprints, so the next tick sees no change.
                await this.saveData(false);
            } else {
                await this.refreshTrackedDataFileState();
            }

            if (this.mainView) {
                this.mainView.handleSyncedDataReload();
            }

            if (this.listView) {
                this.listView.refresh();
            }
        } finally {
            this.isReloadingSyncedData = false;
        }
    }

    async validatePluginSyncHealth() {
        try {
            const adapter = this.app.vault.adapter;
            const pluginDir = this.manifest.dir;

            for (const fileName of REQUIRED_PLUGIN_FILES) {
                const filePath = `${pluginDir}/${fileName}`;
                if (!(await adapter.exists(filePath))) {
                    await this.reportSyncIssue(
                        `missing:${fileName}`,
                        `Cross Player sync issue: ${fileName} is missing. The plugin may not be fully synced on this device.`
                    );
                    return;
                }
            }

            const manifestText = await adapter.read(`${pluginDir}/manifest.json`);
            const manifest = JSON.parse(manifestText) as StoredManifestData;
            if (!manifest?.id || !manifest?.version) {
                await this.reportSyncIssue(
                    'invalid:manifest',
                    'Cross Player sync issue: manifest.json looks incomplete. The plugin may not be fully synced on this device.'
                );
                return;
            }

            const dataPath = `${pluginDir}/data.json`;
            const hasDataFile = await adapter.exists(dataPath);
            const backupWatchedFolder = this.getLastGoodWatchedFolder();

            if (!hasDataFile) {
                if (backupWatchedFolder || (this.data?.queue?.length ?? 0) > 0) {
                    await this.reportSyncIssue(
                        'missing:data',
                        'Cross Player sync issue: data.json is missing, so synced settings may be incomplete on this device.'
                    );
                    return;
                }

                this.clearSyncIssue('missing:data');
                return;
            }

            const dataText = await adapter.read(dataPath);
            const parsed = (dataText.trim() ? JSON.parse(dataText) : {}) as Partial<CrossPlayerData>;
            if (typeof parsed !== 'object' || parsed === null) {
                await this.reportSyncIssue(
                    'invalid:data',
                    'Cross Player sync issue: data.json could not be read correctly. Settings may be partially synced.'
                );
                return;
            }

            if (backupWatchedFolder && !parsed.settings?.watchedFolder) {
                await this.reportSyncIssue(
                    'incomplete:data',
                    'Cross Player sync issue: data.json is missing the watched folder. A local backup was restored on this device.'
                );
                return;
            }

            this.clearSyncIssue();
        } catch (error) {
            console.error('[Cross Player] Failed to validate plugin sync health', error);
            await this.reportSyncIssue(
                'check:failed',
                'Cross Player could not verify its synced files. This device may have an incomplete plugin sync.'
            );
        }
    }

    async onload() {
        await this.loadData();
        try {
            if (await this.enforceFileDeletionTombstones()) {
                await this.saveData(false);
            }
        } catch (error) {
            console.error('[Cross Player] Failed to enforce deletion tombstones on startup', error);
        }
        if (this.sharedDataRepairPending) {
            // Repairs from a partial sync used to be flushed by the next
            // whole-data save. Progress no longer touches data.json, so write
            // the repaired settings explicitly.
            try {
                await this.persistSharedDataIfChanged(true);
                this.sharedDataRepairPending = false;
            } catch (error) {
                console.error('[Cross Player] Failed to persist repaired shared settings', error);
            }
        }
        await this.refreshTrackedDataFileState();
        await this.validatePluginSyncHealth();
        await this.calculateDynamicLimit();

        // ffmpeg-static is removed because it causes issues on mobile (bundling Node-only code).
        // Users should install ffmpeg systematically.

        // Debounced update for device status
        this.debouncedUpdateDeviceStatus = debounce(async () => {
            await this.updateDeviceStatus();
        }, 2000, true);

        this.addCommand({
            id: 'test-yt-dlp',
            name: 'Test yt-dlp Configuration',
            callback: async () => {
                if (!Platform.isDesktop) {
                    new Notice("This command is only available on Desktop.");
                    return;
                }

                const { youtubeDlpPath } = this.data.settings;
                const ytPath = youtubeDlpPath.trim();
                new Notice(`Testing yt-dlp at: ${ytPath}`);

                try {
                    const spawn = this.getSpawnFunction();
                    if (!spawn) {
                        new Notice('Desktop process access is unavailable in this build.');
                        return;
                    }

                    // Fix PATH for macOS GUI
                    const nodeProcess = this.getNodeProcess();
                    const env: Record<string, string | undefined> = { ...(nodeProcess?.env ?? {}) };
                    if (Platform.isDesktop && nodeProcess?.platform === 'darwin') {
                        const extraPaths = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
                        env['PATH'] = extraPaths.join(':') + (env['PATH'] ? ':' + env['PATH'] : '');
                    }

                    const { jsRuntimePath } = this.data.settings;
                    const testArgs = ['--version'];
                    if (jsRuntimePath) {
                        testArgs.push('--js-runtimes', `node:${jsRuntimePath}`);
                    } else {
                        testArgs.push('--js-runtimes', 'node');
                    }

                    const child = spawn(ytPath, testArgs, { env });
                    child.stdout?.on('data', (data: Uint8Array | string) => {
                        const version = data.toString().trim();
                        new Notice(`yt-dlp version: ${version}`);
                        // Simple check: if version starts with 2021, 2022, 2023, it's likely too old given it's 2025+
                        if (version.startsWith('2021') || version.startsWith('2022') || version.startsWith('2023')) {
                            new Notice("⚠️ Your yt-dlp is very old! Please update it.");
                        }
                    });
                    child.stderr?.on('data', (data: Uint8Array | string) => {
                        new Notice(`yt-dlp error: ${data.toString()}`);
                    });
                    child.on('error', (err: Error) => {
                        new Notice(`Failed to run yt-dlp: ${err.message}`);
                    });

                    // Also check ffmpeg if configured
                    const { ffmpegPath } = this.data.settings;
                    if (ffmpegPath) {
                        const ffmpegChild = spawn(ffmpegPath, ['-version'], { env });
                        ffmpegChild.on('error', () => {
                            new Notice(`⚠️ FFmpeg not found at: ${ffmpegPath}`);
                        });
                        ffmpegChild.stdout?.on('data', (data: Uint8Array | string) => {
                            if (data.toString().includes('ffmpeg version')) {
                                // detected
                            }
                        });
                    }

                } catch (error) {
                    const message = error instanceof Error ? error.message : 'Unknown error';
                    new Notice(`Exception: ${message}`);
                }
            }
        });

        this.addSettingTab(new CrossPlayerSettingTab(this.app, this));

        this.registerView(
            VIEW_TYPE_CROSS_PLAYER_LIST,
            (leaf) => new CrossPlayerListView(leaf, this)
        );

        this.registerView(
            VIEW_TYPE_CROSS_PLAYER_MAIN,
            (leaf) => new CrossPlayerMainView(leaf, this)
        );

        this.addRibbonIcon('play-circle', 'Open Cross Player', () => {
            void this.activateListView();
        });

        this.addCommand({
            id: 'clean-consumed-media',
            name: 'Clean Consumed Media',
            callback: () => new ConfirmCleanConsumedMediaModal(this.app, this).open()
        });

        this.addCommand({
            id: 'open-player',
            name: 'Open Player',
            callback: () => {
                void this.activateListView();
            }
        });

        this.addCommand({
            id: 'set-watched-folder',
            name: 'Set Watched Folder',
            callback: () => {
                new FolderSuggestModal(this.app, this).open();
            }
        });

        this.addCommand({
            id: 'increase-playback-speed',
            name: 'Increase Playback Speed',
            callback: () => {
                if (this.mainView) void this.mainView.changePlaybackSpeed(0.1);
            }
        });

        this.addCommand({
            id: 'decrease-playback-speed',
            name: 'Decrease Playback Speed',
            callback: () => {
                if (this.mainView) void this.mainView.changePlaybackSpeed(-0.1);
            }
        });

        this.addCommand({
            id: 'delete-current-file',
            name: 'Delete Current File',
            callback: () => this.deleteCurrentFile()
        });

        this.addCommand({
            id: 'play-next-file',
            name: 'Go to Next File',
            callback: () => this.playNextItem()
        });

        this.addCommand({
            id: 'play-previous-file',
            name: 'Go to Previous File',
            callback: () => this.playPreviousItem()
        });

        this.addCommand({
            id: 'set-current-unread',
            name: 'Set Current File as Unread',
            callback: () => this.setCurrentAsUnread()
        });

        this.addCommand({
            id: 'refresh-watched-folder',
            name: 'Refresh Watched Folder',
            callback: () => {
                if (this.data.settings.watchedFolder) {
                    void this.scanFolder(this.data.settings.watchedFolder);
                    new Notice("Watched folder refreshed.");
                } else {
                    new Notice("No watched folder set.");
                }
            }
        });

        this.addCommand({
            id: 'download-youtube-video',
            name: 'Download YouTube Video',
            callback: () => {
                new YouTubeDownloadModal(this.app, this).open();
            }
        });

        this.addCommand({
            id: 'reload-data',
            name: 'Reload Data from Disk',
            callback: async () => {
                await this.reloadSyncedDataIfChanged(true);
                new Notice("Data reloaded.");
            }
        });

        this.addCommand({
            id: 'toggle-fullscreen',
            name: 'Toggle Fullscreen',
            callback: () => {
                if (this.mainView) {
                    this.mainView.toggleFullscreen();
                } else {
                    new Notice("Open a media file first.");
                }
            }
        });

        this.addCommand({
            id: 'toggle-subtitles',
            name: 'Toggle Subtitles On/Off',
            callback: () => {
                if (this.mainView) {
                    this.mainView.toggleSubtitles();
                } else {
                    new Notice("Open a media file first.");
                }
            }
        });

        this.addCommand({
            id: 'switch-subtitle-track',
            name: 'Switch Subtitle Track',
            callback: () => {
                if (this.mainView) {
                    this.mainView.switchSubtitleTrack();
                } else {
                    new Notice("Open a media file first.");
                }
            }
        });

        this.addCommand({
            id: 'set-sleep-timer',
            name: 'Set Sleep Timer',
            callback: async () => {
                await this.activateListView();
                // The list view may have just been created; give it a frame to
                // render the sleep-timer button before anchoring the menu.
                window.setTimeout(() => {
                    this.listView?.openSleepTimerMenu();
                }, 80);
            }
        });

        this.addCommand({
            id: 'cancel-sleep-timer',
            name: 'Cancel Sleep Timer',
            checkCallback: (checking: boolean) => {
                if (!this.isSleepTimerActive()) return false;
                if (!checking) this.cancelSleepTimer();
                return true;
            }
        });

        this.debouncedReload = debounce(async () => {
            await this.reloadSyncedDataIfChanged();
        }, 1000, true);

        // Also reload when window gains focus (best for switching devices)
        this.registerDomEvent(window, 'focus', () => {
            this.debouncedReload();
            this.tickSleepTimer();
        });
        this.registerDomEvent(activeDocument, 'visibilitychange', () => {
            if (activeDocument.visibilityState === 'visible') {
                this.debouncedReload();
                this.tickSleepTimer();
            }
        });
        this.registerInterval(window.setInterval(() => {
            this.debouncedReload();
        }, 5000));
        this.registerInterval(window.setInterval(() => {
            this.tickSleepTimer();
        }, 1000));

        this.registerWatchers();

        if (this.data.settings.watchedFolder) {
            // Delay the first scan so Resilio Sync has time to deliver updated
            // device state files from other devices before we bump
            // queueUpdatedAt. scanFolder() itself force-reloads first; this
            // delay covers the case where Resilio hasn't even written the
            // files to disk yet when Obsidian opens.
            const watched = this.data.settings.watchedFolder;
            window.setTimeout(() => {
                void this.scanFolder(watched);
            }, 8000);
        }

        // Initialize Device Status
        await this.loadDeviceId();
        void this.updateDeviceStatus();

        // Removed interval check as requested, relying on file events
    }

    onunload() {
        // Sleep timers are session-only. Never persist the deadline; a stale
        // timer should not pause playback after Obsidian restarts.
        this.sleepTimerEndsAt = null;
        this.sleepTimerMinutes = null;
        this.sleepTimerStopAtFileEnd = false;

        for (const timer of this.tombstoneRecheckTimers.values()) {
            window.clearTimeout(timer);
        }
        this.tombstoneRecheckTimers.clear();
    }

    async loadDeviceId() {
        // Try to load from localStorage
        let id = this.getStoredString('cross-player-device-id');
        if (!id) {
            id = Math.random().toString(36).substring(2, 15) + Math.random().toString(36).substring(2, 15);
            this.setStoredString('cross-player-device-id', id);
        }
        this.deviceId = id;

        // Set device name
        let name = Platform.isMobile ? "Mobile" : "Desktop";
        if (!Platform.isDesktop) {
            if (Platform.isIosApp) name = "iPad/iPhone";
            if (Platform.isAndroidApp) name = "Android";
        }
        this.deviceName = name;
    }

    async getFreeSpace(): Promise<number> {
        // Try navigator.storage
        if (navigator.storage && navigator.storage.estimate) {
            try {
                const estimate = await navigator.storage.estimate();
                if (estimate.quota && estimate.usage !== undefined) {
                    return estimate.quota - estimate.usage;
                }
            } catch (e) {
                console.error("Storage estimate failed", e);
            }
        }

        // Fallback default 10GB
        return 10 * 1024 * 1024 * 1024;
    }

    async updateDeviceStatus() {
        if (!this.deviceId) await this.loadDeviceId();

        const freeSpace = await this.getFreeSpace();
        const status: DeviceStatus = {
            id: this.deviceId,
            name: this.deviceName,
            freeSpace: freeSpace,
            timestamp: Date.now()
        };

        // Determine folder path
        const watchedFolder = this.data.settings.watchedFolder;
        if (!watchedFolder) return;

        const devicesDir = watchedFolder + "/.cross-player-devices";

        try {
            if (!(await this.app.vault.adapter.exists(devicesDir))) {
                await this.app.vault.createFolder(devicesDir);
            }

            const filePath = `${devicesDir}/${this.deviceId}.json`;
            await this.app.vault.adapter.write(filePath, JSON.stringify(status, null, 2));

            // Also calculate limit now
            await this.calculateDynamicLimit();

        } catch (e) {
            console.error("Failed to update device status", e);
        }
    }

    async calculateDynamicLimit() {
        // Use manual setting
        const limitGB = this.data.settings.storageLimitGB || 10;
        this.dynamicStorageLimit = limitGB * 1024 * 1024 * 1024;
        this.limitingDevice = "Manual Setting";

        // Update stats in queue view
        if (this.listView) this.listView.refresh();
    }

    async loadData() {
        if (!this.deviceId) {
            await this.loadDeviceId();
        }

        const loaded = await super.loadData() as Partial<CrossPlayerData> | null;

        // Ensure settings are merged with defaults
        const settings: CrossPlayerSettings = Object.assign({}, DEFAULT_SETTINGS, loaded?.settings ?? {});

        // Recover from partial sync / overwritten data.json by restoring the last valid
        // per-device watched folder when synced settings arrive blank.
        const loadedWatchedFolder = typeof loaded?.settings?.watchedFolder === 'string'
            ? loaded.settings.watchedFolder
            : '';
        if (!settings.watchedFolder) {
            const backupWatchedFolder = this.getLastGoodWatchedFolder();
            if (backupWatchedFolder) {
                settings.watchedFolder = backupWatchedFolder;
            }
        }
        this.sharedDataRepairPending = !loadedWatchedFolder && !!settings.watchedFolder;

        const playbackSpeed = typeof loaded?.playbackSpeed === 'number'
            ? loaded.playbackSpeed
            : settings.defaultPlaybackSpeed;
        const consumptionStats = loaded?.consumptionStats && typeof loaded.consumptionStats === 'object'
            ? loaded.consumptionStats
            : {};

        const sharedPayload = buildSharedDataPayload(settings, playbackSpeed, consumptionStats);
        // If the watched folder had to be recovered, do not treat the repaired
        // payload as already saved: the first save must write it back so the
        // other devices get the full settings again.
        this.lastSharedDataJson = loaded && !this.sharedDataRepairPending
            ? JSON.stringify(sharedPayload)
            : '';

        const states = await this.readDeviceStateFiles();
        const ownState = states.find(state => state.deviceId === this.deviceId);
        let performedLegacyMigration = false;

        if (!ownState) {
            // One-time migration: the first version of this device's state
            // comes from the old shared data.json. Doing this per device (not
            // globally) preserves each device's legacy progress during a
            // staggered upgrade.
            const legacyQueue = Array.isArray(loaded?.queue) ? loaded.queue : [];
            const legacyDeletedPaths = loaded?.deletedPaths && typeof loaded.deletedPaths === 'object'
                ? loaded.deletedPaths
                : {};
            const legacyDeletedFiles = loaded?.deletedFiles && typeof loaded.deletedFiles === 'object'
                ? loaded.deletedFiles
                : {};
            const legacyQueueUpdatedAt = typeof loaded?.queueUpdatedAt === 'number'
                ? loaded.queueUpdatedAt
                : (legacyQueue.length > 0 ? Date.now() : 0);

            states.push({
                schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
                deviceId: this.deviceId || 'unknown-device',
                deviceName: this.deviceName,
                updatedAt: Date.now(),
                queueUpdatedAt: legacyQueueUpdatedAt,
                queue: legacyQueue,
                deletedPaths: { ...legacyDeletedPaths },
                deletedFiles: { ...legacyDeletedFiles },
                queueScrollTop: typeof loaded?.queueScrollTop === 'number' ? loaded.queueScrollTop : 0
            });
            performedLegacyMigration = true;
        } else if (Array.isArray(loaded?.queue) && loaded.queue.length > 0) {
            // Keep the legacy data.json queue as a passive merge source for
            // the upgrade window and for the rare fallback where a device
            // could not write its state file. It has no writer semantics:
            // newer per-device timestamps always win, and tombstones still
            // remove deleted items.
            states.push({
                schemaVersion: DEVICE_STATE_SCHEMA_VERSION,
                deviceId: '__legacy_data_json__',
                deviceName: 'Legacy data.json',
                updatedAt: 0,
                queueUpdatedAt: typeof loaded?.queueUpdatedAt === 'number' ? loaded.queueUpdatedAt : 0,
                queue: loaded.queue,
                deletedPaths: {},
                deletedFiles: loaded?.deletedFiles && typeof loaded.deletedFiles === 'object'
                    ? loaded.deletedFiles
                    : {},
                queueScrollTop: 0
            });
        }

        const merged = mergeDeviceStates(states, {
            isPathPresent: (path) => !!this.app.vault.getAbstractFileByPath(path),
            isPathAllowed: (path) => !settings.watchedFolder
                || this.isPathInsideWatchedFolder(path, settings.watchedFolder),
            getPathModifiedTime: (path) => {
                const file = this.app.vault.getAbstractFileByPath(path);
                return file instanceof TFile ? file.stat.mtime : null;
            },
            isRecreatedPath: (path) => this.isRecentDownloadOutput(path),
            localDeviceId: this.deviceId,
            legacyDeletedPaths: loaded?.deletedPaths,
            now: Date.now(),
            maxTombstoneAgeMs: DELETED_PATH_MAX_AGE_MS,
            tombstoneGuardMs: DEFAULT_DELETED_FILE_GUARD_MS,
            recreateToleranceMs: DEFAULT_RECREATED_FILE_TOLERANCE_MS
        });

        this.data = {
            settings,
            queue: merged.queue,
            queueUpdatedAt: merged.queueUpdatedAt,
            deletedPaths: merged.deletedPaths,
            deletedFiles: merged.deletedFiles,
            playbackSpeed,
            queueScrollTop: merged.queueScrollTop,
            consumptionStats
        };

        // A fresh load means nothing is pending from the previous in-memory
        // state: pending flags describe unsaved edits, which loadData()
        // discards by definition. Guarded reloads already skip when dirty.
        this.pendingPlaybackStateKeys.clear();
        this.pendingQueueChange = false;
        if (settings.watchedFolder) {
            this.setLastGoodWatchedFolder(settings.watchedFolder);
        }

        await this.refreshTrackedDataFileState();

        if (performedLegacyMigration) {
            // Persist the migrated snapshot immediately so a crash does not
            // leave the old data.json as the only copy of this device's queue.
            this.lastPersistedDeviceStateComparable = '';
            try {
                await this.persistDeviceState();
            } catch (error) {
                // Keep the legacy queue in data.json as the only copy rather
                // than letting the startup settings repair overwrite it.
                this.sharedDataRepairPending = false;
                console.error('[Cross Player] Failed to write initial device state', error);
            }
        }
    }

    getTodayStatKey(): string {
        return new Date().toISOString().slice(0, 10);
    }

    recordConsumption(item: MediaItem) {
        if (item.countedAsConsumed) return;

        const day = this.getTodayStatKey();
        const bucket: ConsumptionStatBucket = this.data.consumptionStats?.[day] || {
            seconds: 0,
            completedCount: 0
        };

        bucket.seconds += Math.max(0, Math.round(item.duration || 0));
        bucket.completedCount += 1;

        this.data.consumptionStats = this.data.consumptionStats || {};
        this.data.consumptionStats[day] = bucket;
        item.countedAsConsumed = true;
        item.consumedAt = day;
    }

    revertConsumption(item: MediaItem) {
        if (!item.countedAsConsumed || !item.consumedAt || !this.data.consumptionStats) return;

        const bucket = this.data.consumptionStats[item.consumedAt];
        if (bucket) {
            bucket.seconds = Math.max(0, bucket.seconds - Math.max(0, Math.round(item.duration || 0)));
            bucket.completedCount = Math.max(0, bucket.completedCount - 1);

            if (bucket.seconds === 0 && bucket.completedCount === 0) {
                delete this.data.consumptionStats[item.consumedAt];
            } else {
                this.data.consumptionStats[item.consumedAt] = bucket;
            }
        }

        item.countedAsConsumed = false;
        delete item.consumedAt;
    }

    getConsumptionSummary(days?: number) {
        const stats = this.data.consumptionStats || {};
        const keys = Object.keys(stats).sort();
        const now = new Date();

        let seconds = 0;
        let completedCount = 0;
        let activeDays = 0;

        for (const key of keys) {
            const bucket = stats[key];
            if (!bucket) continue;

            if (typeof days === 'number') {
                const diff = now.getTime() - new Date(`${key}T00:00:00`).getTime();
                const diffDays = Math.floor(diff / 86400000);
                if (diffDays < 0 || diffDays >= days) continue;
            }

            seconds += bucket.seconds || 0;
            completedCount += bucket.completedCount || 0;
            if ((bucket.seconds || 0) > 0 || (bucket.completedCount || 0) > 0) {
                activeDays += 1;
            }
        }

        return { seconds, completedCount, activeDays, trackedDays: keys.length };
    }

    async saveData(refresh: boolean = true) {
        this.rememberQueueScrollPosition();

        const runSave = async (): Promise<void> => {
            this.saveInProgress++;
            let usedFallback = false;
            try {
                try {
                    await this.persistDeviceState();
                } catch (error) {
                    // Last-resort compatibility path: if the state directory
                    // is unavailable, keep the old behaviour and write the
                    // full queue into data.json so no local work is lost.
                    console.error('[Cross Player] Failed to write device state; falling back to data.json', error);
                    await super.saveData(this.data);
                    usedFallback = true;
                    this.lastSharedDataJson = JSON.stringify(this.buildSharedPayload());
                }

                if (usedFallback) {
                    // data.json now contains the full snapshot; do not
                    // immediately overwrite it with a shared-only payload.
                    await this.refreshTrackedDataFileState();
                } else {
                    await this.persistSharedDataIfChanged();
                }
                this.pendingPlaybackStateKeys.clear();
                this.pendingQueueChange = false;
            } finally {
                this.saveInProgress--;
            }
            if (refresh && this.listView) this.listView.refresh();
        };

        const queuedSave: Promise<void> = this.saveDataChain.catch(() => {}).then(runSave);
        this.saveDataChain = queuedSave.catch(() => {});
        await queuedSave;
    }

    registerWatchers() {
        // Register event
        this.registerEvent(
            this.app.vault.on('create', (file) => {
                if (this.isDeviceStatePath(file.path) || file.path === this.getPluginDataPath()) {
                    // Another device's state file (or data.json) arrived.
                    this.debouncedReload();
                    return;
                }
                void this.handleFileChange(file);
                // Update device status if file added
                this.debouncedUpdateDeviceStatus();
            })
        );

        this.registerEvent(
            this.app.vault.on('rename', (file, oldPath) => {
                if (
                    this.isDeviceStatePath(file.path)
                    || this.isDeviceStatePath(oldPath)
                    || file.path === this.getPluginDataPath()
                    || oldPath === this.getPluginDataPath()
                ) {
                    this.debouncedReload();
                    return;
                }
                // Handle rename/move
                void this.handleRename(file, oldPath);
            })
        );

        this.registerEvent(
            this.app.vault.on('delete', (file) => {
                if (this.isDeviceStatePath(file.path) || file.path === this.getPluginDataPath()) {
                    this.debouncedReload();
                    return;
                }
                void this.handleDelete(file);
                // Update device status if file deleted
                this.debouncedUpdateDeviceStatus();
            })
        );

        // Also watch for modifications to sync files from other devices
        this.registerEvent(
            this.app.vault.on('modify', (file) => {
                if (this.isDeviceStatePath(file.path) || file.path === this.getPluginDataPath()) {
                    this.debouncedReload();
                    return;
                }
                const watchedFolder = this.data.settings.watchedFolder;
                if (watchedFolder && file.path.startsWith(watchedFolder + "/.cross-player-devices/")) {
                    // Another device updated its status
                    void this.calculateDynamicLimit();
                }
            })
        );
    }

    async setWatchedFolder(path: string) {
        const normalizedPath = path.trim();
        const folder = this.app.vault.getAbstractFileByPath(normalizedPath);

        if (!(folder instanceof TFolder)) {
            new Notice(`Folder not found: ${normalizedPath}`);
            return;
        }

        this.data.settings.watchedFolder = normalizedPath;
        this.setLastGoodWatchedFolder(normalizedPath);

        // Remove stale queue items that were added while watching a different
        // folder. Tombstone them so another device's stale state file cannot
        // append them back through the merge.
        const removedItems = this.data.queue.filter(item => !this.isPathInsideWatchedFolder(item.path, normalizedPath));
        if (removedItems.length > 0) {
            this.data.queue = this.data.queue.filter(item => this.isPathInsideWatchedFolder(item.path, normalizedPath));
            for (const item of removedItems) {
                this.markPathDeleted(item.path);
            }
            this.markQueueChanged();
        }

        if (this.mainView?.currentItem && !this.isPathInsideWatchedFolder(this.mainView.currentItem.path, normalizedPath)) {
            this.mainView.clearCurrentMedia();
        }

        try {
            await this.saveData();
            new Notice(`Watched folder set to: ${normalizedPath}`);

            // Just scan new folder.
            void this.scanFolder(normalizedPath);
        } catch (error) {
            console.error('[Cross Player] Failed to save watched folder', error);
            new Notice('Failed to save watched folder. Check disk space and sync state.');
        }
    }

    async scanFolder(folderPath: string) {
        // A sync tool can deliver fresher device state files to disk after our
        // last poll. A scan that adds a file bumps queueUpdatedAt, so working
        // from a stale in-memory snapshot could produce a queue order that
        // loses on the next merge. Reload first when possible; the reload
        // preserves newer in-memory playback, so forcing it here is safe even
        // when dirty.
        try {
            await this.reloadSyncedDataIfChanged(true);
        } catch (error) {
            console.warn('[Cross Player] Pre-scan reload failed', error);
        }
        const folder = this.app.vault.getAbstractFileByPath(folderPath === "" ? "/" : folderPath);
        if (folder instanceof TFolder) {
            const filesInFolder = this.collectMediaFiles(folder);

            // A scan is bulk work: adding 50 files must not fire 50 notices.
            this.isBulkScanInProgress = true;
            try {
                // Process all files without saving individually.
                const promises = filesInFolder.map(file => this.handleFileChange(file, false));
                const changedItems = await Promise.all(promises);

                // Save once at the end, and only when the scan actually changed queue data.
                if (changedItems.some(Boolean)) {
                    await this.saveData();
                }
            } finally {
                this.isBulkScanInProgress = false;
            }
        } else {
            console.warn("Watched path is not a folder:", folderPath);
        }
    }

    async getMediaDuration(file: TFile): Promise<number> {
        return new Promise((resolve) => {
            let video: HTMLVideoElement;
            try {
                // Global Obsidian helper (not Document.createElement): satisfies
                // the prefer-create-el review rule and always exists.
                video = createEl('video');
            } catch (error) {
                console.warn('[Cross Player] Could not probe media duration', error);
                resolve(0);
                return;
            }
            video.preload = 'metadata';
            video.onloadedmetadata = () => {
                resolve(video.duration);
                video.remove();
            };
            video.onerror = () => {
                resolve(0);
                video.remove();
            };
            try {
                video.src = this.app.vault.getResourcePath(file);
            } catch (error) {
                console.warn('[Cross Player] Could not load media for duration probe', error);
                video.remove();
                resolve(0);
            }
        });
    }

    isAndroidPlaybackProbeSensitive(): boolean {
        if (!Platform.isMobile) return false;
        return Platform.isAndroidApp;
    }

    shouldDeferMetadataProbe(): boolean {
        return this.isAndroidPlaybackProbeSensitive() && !!this.mainView?.isActivelyPlayingLocally();
    }

    queueDeferredMetadataHydration(path: string) {
        this.deferredMetadataPaths.add(path);
        this.scheduleDeferredMetadataHydration();
    }

    scheduleDeferredMetadataHydration(delay: number = 2000) {
        if (this.deferredMetadataTimer !== null) return;

        this.deferredMetadataTimer = window.setTimeout(() => {
            this.deferredMetadataTimer = null;
            void this.flushDeferredMetadataHydration();
        }, delay);
    }

    async flushDeferredMetadataHydration() {
        if (this.isHydratingDeferredMetadata) return;
        if (this.shouldDeferMetadataProbe()) {
            this.scheduleDeferredMetadataHydration(3000);
            return;
        }

        this.isHydratingDeferredMetadata = true;
        try {
            while (this.deferredMetadataPaths.size > 0) {
                if (this.shouldDeferMetadataProbe()) {
                    this.scheduleDeferredMetadataHydration(3000);
                    break;
                }

                let nextPath: string | undefined;
                this.deferredMetadataPaths.forEach((path) => {
                    if (nextPath === undefined) nextPath = path;
                });
                if (nextPath === undefined) break;

                this.deferredMetadataPaths.delete(nextPath);

                const file = this.app.vault.getAbstractFileByPath(nextPath);
                if (!(file instanceof TFile)) continue;

                const queueItem = this.data.queue.find(item => item.path === nextPath);
                if (!queueItem || queueItem.duration > 0) continue;

                const duration = await this.getMediaDuration(file);
                if (duration <= 0) continue;

                const latestItem = this.data.queue.find(item => item.path === nextPath);
                if (!latestItem || latestItem.duration > 0) continue;

                latestItem.duration = duration;
                latestItem.size = latestItem.size || file.stat.size;
                await this.saveData(false);

                if (this.listView) {
                    this.listView.updateStats();
                }
            }
        } finally {
            this.isHydratingDeferredMetadata = false;

            if (this.deferredMetadataPaths.size > 0) {
                this.scheduleDeferredMetadataHydration(3000);
            }
        }
    }

    getQueueStats() {
        let totalDuration = 0;
        let totalSize = 0;

        for (const item of this.data.queue) {
            // Try to get size from vault file (most accurate)
            const file = this.app.vault.getAbstractFileByPath(item.path);
            if (file instanceof TFile) {
                totalSize += file.stat.size;
            } else if (item.size) {
                // Fallback to stored size
                totalSize += item.size;
            }

            // Only count remaining duration for pending/playing items? 
            // User said "estimated time to complete all media in the queue".
            // Usually means remaining time.
            // If item is 'completed', should we count it? 
            // "complete all media in the queue" implies remaining.
            // But let's assume all items in queue are "to be watched" or "being watched".
            // If status is 'completed', user usually removes it or we clean it.
            // If it's still in queue, maybe we should count it? 
            // Let's count only 'pending' and 'playing'.

            if (item.status === 'pending' || item.status === 'playing') {
                // Subtract current position (if any) for both playing and pending items
                // This allows ETC to account for partially watched items in the queue
                const position = item.position || 0;
                totalDuration += Math.max(0, item.duration - position);
            }
        }

        return { totalDuration, totalSize };
    }

    formatDuration(seconds: number): string {
        if (!seconds || isNaN(seconds)) return "0s";
        const h = Math.floor(seconds / 3600);
        const m = Math.floor((seconds % 3600) / 60);
        const s = Math.floor(seconds % 60);
        if (h > 0) return `${h}h ${m}m ${s}s`;
        return `${m}m ${s}s`;
    }

    async handleRename(file: TAbstractFile, oldPath: string) {
        // 1. If file was in queue (by oldPath), update its path
        // We need to check if oldPath was in queue. 
        // But wait, if it's a folder rename, oldPath is the folder path.

        // Find items in queue that start with oldPath
        // Case 1: Exact match (file rename)
        // Case 2: Prefix match (folder rename)

        const queue = this.data.queue;

        const itemsToUpdate = queue.filter((item: MediaItem) => item.path === oldPath || item.path.startsWith(oldPath + "/"));

        if (itemsToUpdate.length > 0) {
            for (const item of itemsToUpdate) {
                // Calculate new path
                // If oldPath = "A/Old.mp4", newPath = "A/New.mp4" (file.path)
                // If oldPath = "A/OldFolder", newPath = "A/NewFolder" (file.path)
                // item.path = "A/OldFolder/File.mp4"
                // new item path = "A/NewFolder/File.mp4"

                // Tombstone the old path so a device that missed the rename
                // cannot append the old queue entry back after merging states.
                this.markPathDeleted(item.path);

                const newPath = item.path.replace(oldPath, file.path);
                item.path = newPath;

                // Check if new path is still inside watched folder
                const watchedFolder = this.data.settings.watchedFolder;
                if (watchedFolder && !this.isPathInsideWatchedFolder(newPath, watchedFolder)) {
                    // Moved OUT of watched folder -> Delete
                    item.status = 'completed'; // Mark for cleanup or delete immediately
                    // Let's delete immediately from queue to be clean
                    // We can't mutate array while iterating easily if we filter. 
                    // But we are iterating a filtered list.
                    // Better to just mark them or filter queue later.
                }
            }

            // Remove items that moved out
            const watchedFolder = this.data.settings.watchedFolder;
            if (watchedFolder) {
                this.data.queue = this.data.queue.filter(item => this.isPathInsideWatchedFolder(item.path, watchedFolder));
            }

            // A synced rename can arrive as delete+create, leaving the same
            // path under two ids until the next merge. Collapse it now.
            this.dedupeQueueByPath();

            this.markQueueChanged();
            await this.saveData();
        }

        // 2. Check if the new location is inside watched folder (Move In)
        // Even if we updated paths, we might have moved a NEW folder IN.
        // If we just renamed inside, handleFileChange will check if it's already in queue.
        void this.handleFileChange(file);
    }

    async handleDelete(file: TAbstractFile) {
        // If file or folder deleted, remove from queue
        const path = file.path;

        // Stop playback if current item is deleted
        if (this.mainView && this.mainView.currentItem) {
            // Check if deleted file is the current item
            // OR if deleted file is a folder containing the current item
            if (this.mainView.currentItem.path === path || this.mainView.currentItem.path.startsWith(path + "/")) {
                this.mainView.clearCurrentMedia();
                new Notice("Playing media was deleted.");
            }
        }

        const initialLength = this.data.queue.length;
        const removed = this.data.queue.filter(item => item.path === path || item.path.startsWith(path + "/"));
        this.data.queue = this.data.queue.filter(item => item.path !== path && !item.path.startsWith(path + "/"));

        if (this.data.queue.length !== initialLength) {
            for (const item of removed) {
                this.markPathDeleted(item.path);
            }
            this.markQueueChanged();
            await this.saveData();
        }
    }

    async handleFileChange(file: TAbstractFile, shouldSave: boolean = true): Promise<boolean> {
        const folderPath = this.data.settings.watchedFolder ?? "";
        // If it's undefined somehow, return, but allow "" for root
        if (this.data.settings.watchedFolder === undefined) return false;

        // Ignore hidden files and folders (starting with .)
        if (file.name.startsWith('.') || file.path.includes('/.')) return false;

        // Recursively handle folders
        if (file instanceof TFolder) {
            let changed = false;
            for (const child of file.children) {
                changed = (await this.handleFileChange(child, shouldSave)) || changed;
            }
            return changed;
        }

        if (!(file instanceof TFile)) return false;

        // Double check it is in the folder
        if (!this.isPathInsideWatchedFolder(file.path, folderPath)) return false;

        const ext = file.extension.toLowerCase();
        if (!SUPPORTED_MEDIA_EXTENSIONS.includes(ext)) return false;

        // Skip yt-dlp's per-stream fragments while a download is in flight.
        if (this.isDownloadIntermediaryFile(file.name)) return false;

        // An explicit file deletion wins over a stale copy that a sync tool
        // restored at the same path. Queue-only tombstones (renames, watched
        // folder changes) still let an existing file queue normally.
        let clearedTombstone = false;
        if (this.getDeletedFiles()[file.path] !== undefined) {
            const disposition = this.getFileDeletionDisposition(file.path, file.stat.mtime);
            if (disposition !== 'keep') {
                if (disposition === 'delete') {
                    try {
                        await this.permanentlyDeleteVaultFile(file);
                    } catch (error) {
                        console.error('[Cross Player] Failed to delete a resurrected file', file.path, error);
                    }
                } else {
                    const deletedAt = this.getDeletedFiles()[file.path] || Date.now();
                    this.scheduleTombstoneRecheck(
                        file.path,
                        DEFAULT_DELETED_FILE_GUARD_MS - (Date.now() - deletedAt)
                    );
                }

                const before = this.data.queue.length;
                this.data.queue = this.data.queue.filter(item => item.path !== file.path);
                const removedFromQueue = this.data.queue.length !== before;
                if (removedFromQueue) {
                    this.markQueueChanged();
                }
                if (shouldSave && (disposition === 'delete' || removedFromQueue)) {
                    await this.saveData(false);
                }
                return false;
            }

            this.clearPathDeleted(file.path);
            clearedTombstone = true;
        } else if (this.getDeletedPaths()[file.path] !== undefined) {
            // File exists in the vault: ground truth wins for queue-only
            // tombstones. The file is a newer incarnation, so let it queue.
            this.clearPathDeleted(file.path);
            clearedTombstone = true;
        }

        // Check if already in queue
        let existing = this.data.queue.find(item => item.path === file.path);
        if (!existing) {
            const deferDurationProbe = this.shouldDeferMetadataProbe();
            const duration = deferDurationProbe ? 0 : await this.getMediaDuration(file);

            // Double check existence after async duration fetch to prevent race conditions
            existing = this.data.queue.find(item => item.path === file.path);
            if (existing) {
                // If it appeared while we were waiting, verify its props
                if (!existing.duration && duration > 0) {
                    existing.duration = duration;
                    if (shouldSave) await this.saveData();
                    return true;
                }
                return false;
            }

            const newItem: MediaItem = {
                id: Math.random().toString(36).substring(2, 11),
                path: file.path, // Store vault relative path
                name: file.name,
                status: 'pending',
                position: 0,
                duration: duration,
                size: file.stat.size
            };
            this.data.queue.push(newItem);
            if (deferDurationProbe) {
                this.queueDeferredMetadataHydration(file.path);
            }
            this.markQueueChanged();
            if (shouldSave) {
                await this.saveData();
            }
            if (!this.isBulkScanInProgress) {
                this.notifyFileAdded(newItem.path, newItem.name);
            }
            return true;
        } else {
            // Update duration/size if missing (migration)
            let changed = false;
            if (!existing.duration) {
                if (this.shouldDeferMetadataProbe()) {
                    this.queueDeferredMetadataHydration(file.path);
                } else {
                    const duration = await this.getMediaDuration(file);
                    if (duration > 0) {
                        existing.duration = duration;
                        changed = true;
                    }
                }
            }
            if (!existing.size) {
                existing.size = file.stat.size;
                changed = true;
            }
            if ((changed || clearedTombstone) && shouldSave) await this.saveData();
            return changed || clearedTombstone;
        }
    }

    async activateListView() {
        const { workspace } = this.app;
        let leaf: WorkspaceLeaf | null = null;
        const leaves = workspace.getLeavesOfType(VIEW_TYPE_CROSS_PLAYER_LIST);

        if (leaves.length > 0) {
            leaf = leaves[0];
        } else {
            leaf = workspace.getLeftLeaf(false);
            await leaf.setViewState({ type: VIEW_TYPE_CROSS_PLAYER_LIST, active: true });
        }
        this.listView = leaf.view instanceof CrossPlayerListView ? leaf.view : null;
        await workspace.revealLeaf(leaf);
    }

    async activateMainView() {
        const { workspace } = this.app;
        let leaf: WorkspaceLeaf | null = null;
        const leaves = workspace.getLeavesOfType(VIEW_TYPE_CROSS_PLAYER_MAIN);

        if (leaves.length > 0) {
            leaf = leaves[0];
        } else {
            // Center leaf
            leaf = workspace.getLeaf(false);
            await leaf.setViewState({ type: VIEW_TYPE_CROSS_PLAYER_MAIN, active: true });
        }
        await workspace.revealLeaf(leaf);
        workspace.setActiveLeaf(leaf, { focus: true });

        // Ensure we get the view instance
        if (leaf.view instanceof CrossPlayerMainView) {
            this.mainView = leaf.view;
            // Force focus on the container element
            // We need a slight delay to ensure the view is fully active and DOM is ready
            window.setTimeout(() => {
                if (this.mainView) {
                    this.mainView.contentEl.focus();
                    if (this.mainView.videoEl) {
                        this.mainView.videoEl.focus();
                    }
                }
            }, 100);
        }
    }

    async playMedia(item: MediaItem, autoPlay: boolean = false) {
        this.rememberQueueScrollPosition();

        // 1. Prepare Main View and stop any current playback immediately
        await this.activateMainView();
        if (this.mainView) {
            await this.mainView.stop();
        }

        // 2. Update status of previous item if playing
        const currentPlaying = this.data.queue.find(i => i.status === 'playing');
        if (currentPlaying && currentPlaying.id !== item.id) {
            if (currentPlaying.finished) {
                currentPlaying.status = 'completed';
            } else {
                currentPlaying.status = 'pending';
            }
            this.markPlaybackStateChanged(currentPlaying);
        }

        if (item.status === 'completed') {
            item.finished = true;
        }

        item.status = 'playing';
        this.markPlaybackStateChanged(item);
        await this.saveData();

        // 3. Start new playback
        if (this.mainView) {
            const success = await this.mainView.play(item, autoPlay);
            if (!success) {
                // Revert status if playback failed
                item.status = 'pending';
                this.markPlaybackStateChanged(item);
                await this.saveData();
                new Notice(`Failed to play ${item.name}`);
            }
        }
    }

    async playNextUnread() {
        this.rememberQueueScrollPosition();

        // Find the index of the last played item (which might be completed now)
        let currentIndex = this.getCurrentQueueIndex();

        // If not found, fallback to searching from beginning
        if (currentIndex === -1) {
            // Try to find any playing item
            currentIndex = this.data.queue.findIndex(i => i.status === 'playing');
        }

        // Find next pending after currentIndex
        const nextItem = this.data.queue.find((item, index) => index > currentIndex && item.status === 'pending');

        if (nextItem) {
            await this.playMedia(nextItem, true);
        }
    }

    private async permanentlyDeleteVaultFile(file: TAbstractFile) {
        // Always permanently delete: bypasses Obsidian trash and the user's
        // trash setting so deleted media does not linger in .trash / system
        // trash and cannot be re-synced back into the queue.
        await this.app.vault.delete(file, true);
    }

    async playNextItem() {
        this.rememberQueueScrollPosition();

        const currentIndex = this.getCurrentQueueIndex();

        const nextIndex = currentIndex + 1;
        if (nextIndex < this.data.queue.length) {
            await this.playMedia(this.data.queue[nextIndex], true);
        }
    }

    async playPreviousItem() {
        this.rememberQueueScrollPosition();

        const currentIndex = this.getCurrentQueueIndex();

        if (currentIndex === -1) return;

        const prevIndex = currentIndex - 1;
        if (prevIndex >= 0) {
            await this.playMedia(this.data.queue[prevIndex], true);
        }
    }

    getSpeedPresets(): number[] {
        // Parse the comma-separated presets setting into a sorted list of
        // unique speeds. Invalid entries are ignored; an empty setting
        // disables the presets dropdown. Values round to 0.1 to match the
        // speed display format.
        const raw = this.data.settings.speedPresets ?? '';
        const seen: Record<string, boolean> = {};
        const presets: number[] = [];
        for (const part of raw.split(',')) {
            const parsed = parseFloat(part.trim());
            if (!isFinite(parsed)) continue;
            const clamped = Math.min(10, Math.max(0.1, Math.round(parsed * 10) / 10));
            const key = clamped.toFixed(1);
            if (seen[key]) continue;
            seen[key] = true;
            presets.push(clamped);
        }
        presets.sort((a, b) => a - b);
        return presets;
    }

    getSleepTimerPresets(): number[] {
        // Same compact, tolerant parsing as the speed presets. Values are
        // whole minutes: 1 minute minimum, 12 hours maximum.
        const raw = this.data.settings.sleepTimerPresets ?? '';
        const seen: Record<string, boolean> = {};
        const presets: number[] = [];
        for (const part of raw.split(',')) {
            const parsed = parseInt(part.trim(), 10);
            if (!isFinite(parsed)) continue;
            const clamped = Math.min(720, Math.max(1, parsed));
            const key = String(clamped);
            if (seen[key]) continue;
            seen[key] = true;
            presets.push(clamped);
        }
        presets.sort((a, b) => a - b);
        return presets;
    }

    formatSleepTimerPresetLabel(minutes: number): string {
        const total = Math.max(1, Math.floor(minutes));
        if (total < 60) {
            return total === 1 ? '1 minute' : `${total} minutes`;
        }

        const hours = Math.floor(total / 60);
        const remainder = total % 60;
        const hourLabel = hours === 1 ? '1 hour' : `${hours} hours`;
        if (remainder === 0) return hourLabel;
        const minuteLabel = remainder === 1 ? '1 minute' : `${remainder} minutes`;
        return `${hourLabel} ${minuteLabel}`;
    }

    formatSleepTimerRemaining(remainingMs: number): string {
        const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
        if (totalSeconds <= 60) {
            const minutes = Math.floor(totalSeconds / 60);
            const seconds = totalSeconds % 60;
            const paddedSeconds = seconds < 10 ? `0${seconds}` : String(seconds);
            return `${minutes}:${paddedSeconds}`;
        }

        const totalMinutes = Math.ceil(totalSeconds / 60);
        if (totalMinutes < 60) return `${totalMinutes}m`;

        const hours = Math.floor(totalMinutes / 60);
        const minutes = totalMinutes % 60;
        return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
    }

    isSleepTimerActive(): boolean {
        return this.sleepTimerEndsAt !== null || this.sleepTimerStopAtFileEnd;
    }

    isSleepTimerEndOfFile(): boolean {
        return this.sleepTimerStopAtFileEnd;
    }

    getSleepTimerRemainingMs(): number | null {
        if (this.sleepTimerEndsAt === null) return null;
        return Math.max(0, this.sleepTimerEndsAt - Date.now());
    }

    getActiveSleepTimerMinutes(): number | null {
        return this.sleepTimerEndsAt !== null ? this.sleepTimerMinutes : null;
    }

    setSleepTimer(minutes: number): void {
        const safeMinutes = Math.min(720, Math.max(1, Math.floor(minutes)));
        if (!isFinite(safeMinutes)) return;

        this.sleepTimerEndsAt = Date.now() + safeMinutes * 60_000;
        this.sleepTimerMinutes = safeMinutes;
        this.sleepTimerStopAtFileEnd = false;
        this.updateSleepTimerDisplays();
        new Notice(`Sleep timer set for ${this.formatSleepTimerPresetLabel(safeMinutes)}.`);
    }

    setSleepTimerToEndOfFile(): void {
        this.sleepTimerEndsAt = null;
        this.sleepTimerMinutes = null;
        this.sleepTimerStopAtFileEnd = true;
        this.updateSleepTimerDisplays();
        new Notice('Sleep timer: playback will stop after the current file.');
    }

    cancelSleepTimer(notify: boolean = true): void {
        const wasActive = this.isSleepTimerActive();
        this.sleepTimerEndsAt = null;
        this.sleepTimerMinutes = null;
        this.sleepTimerStopAtFileEnd = false;
        this.updateSleepTimerDisplays();

        if (wasActive && notify) {
            new Notice('Sleep timer cancelled.');
        }
    }

    tickSleepTimer(): void {
        if (this.sleepTimerEndsAt === null) return;

        if (Date.now() >= this.sleepTimerEndsAt) {
            this.fireSleepTimer();
            return;
        }

        this.updateSleepTimerDisplays();
    }

    checkSleepTimerDeadline(): void {
        if (this.sleepTimerEndsAt === null) return;
        if (Date.now() >= this.sleepTimerEndsAt) {
            this.fireSleepTimer();
        }
    }

    handleSleepTimerFileEnded(): boolean {
        if (!this.sleepTimerStopAtFileEnd) return false;

        this.sleepTimerStopAtFileEnd = false;
        this.updateSleepTimerDisplays();
        new Notice('Sleep timer ended. Playback stopped after the current file.');
        return true;
    }

    private fireSleepTimer(): void {
        const mainView = this.mainView;
        const wasPlaying = !!mainView && mainView.isActivelyPlayingLocally();

        this.sleepTimerEndsAt = null;
        this.sleepTimerMinutes = null;
        this.sleepTimerStopAtFileEnd = false;
        this.updateSleepTimerDisplays();

        if (wasPlaying && mainView) {
            mainView.videoEl.pause();
            new Notice('Sleep timer ended. Playback paused.');
        }
    }

    updateSleepTimerDisplays(): void {
        const leaves = this.app.workspace.getLeavesOfType(VIEW_TYPE_CROSS_PLAYER_LIST);
        for (const leaf of leaves) {
            if (leaf.view instanceof CrossPlayerListView) {
                leaf.view.updateSleepTimerDisplay();
            }
        }
    }

    async updateStatus(id: string, status: 'pending' | 'playing' | 'completed', path?: string) {
        const item = this.findQueueItem(id, path);
        if (item && item.status !== status) {
            const previousStatus = item.status;
            item.status = status;
            if (status === 'completed') {
                item.finished = true;
                this.recordConsumption(item);
            } else if (previousStatus === 'completed') {
                // Keep historical stats unless the user explicitly marks it unread.
            }
            this.markPlaybackStateChanged(item);
            await this.saveData();
        }
    }

    async updatePosition(id: string, position: number, force: boolean = false, path?: string): Promise<boolean> {
        const item = this.findQueueItem(id, path);
        if (item && (force || Math.abs(item.position - position) > 1)) {
            item.position = position;
            this.markPlaybackStateChanged(item);
            await this.saveData(false);
            return true;
        }
        return false;
    }

    async moveItem(index: number, direction: number) {
        const newIndex = index + direction;
        if (newIndex < 0 || newIndex >= this.data.queue.length) return;

        const item = this.data.queue[index];
        this.data.queue.splice(index, 1);
        this.data.queue.splice(newIndex, 0, item);
        this.markQueueChanged();
        await this.saveData();
    }

    async reorderItem(oldIndex: number, newIndex: number) {
        if (oldIndex < 0 || oldIndex >= this.data.queue.length || newIndex < 0 || newIndex >= this.data.queue.length) return;
        const item = this.data.queue[oldIndex];
        this.data.queue.splice(oldIndex, 1);
        this.data.queue.splice(newIndex, 0, item);
        this.markQueueChanged();
        await this.saveData();
    }

    async sortQueue(by: 'name' | 'type' | 'size', order: 'asc' | 'desc') {
        this.data.queue.sort((a, b) => {
            let valA: string | number = a.name.toLowerCase();
            let valB: string | number = b.name.toLowerCase();

            if (by === 'type') {
                valA = a.path.split('.').pop()?.toLowerCase() || '';
                valB = b.path.split('.').pop()?.toLowerCase() || '';
            } else if (by === 'size') {
                valA = a.size || 0;
                valB = b.size || 0;
            }

            if (valA < valB) return order === 'asc' ? -1 : 1;
            if (valA > valB) return order === 'asc' ? 1 : -1;
            return 0;
        });
        this.markQueueChanged();
        await this.saveData();
    }

    async cleanConsumedMedia() {
        this.rememberQueueScrollPosition();

        const toRemove = this.data.queue.filter(item => item.status === 'completed');
        if (toRemove.length === 0) {
            new Notice("No completed media to clean.");
            return;
        }

        const removedIds = new Set<string>();
        let count = 0;
        let failedCount = 0;
        for (const item of toRemove) {
            try {
                if (this.mainView?.currentItem
                    && (this.mainView.currentItem.id === item.id || this.mainView.currentItem.path === item.path)) {
                    this.mainView.clearCurrentMedia();
                }

                const file = this.app.vault.getAbstractFileByPath(item.path);
                if (file instanceof TFile) {
                    await this.permanentlyDeleteVaultFile(file);
                    count++;
                    removedIds.add(item.id);
                } else if (!file) {
                    removedIds.add(item.id);
                }
            } catch (e) {
                console.error("Failed to delete", item.path, e);
                failedCount++;
            }
        }

        this.data.queue = this.data.queue.filter(item => item.status !== 'completed' || !removedIds.has(item.id));
        for (const item of toRemove) {
            if (removedIds.has(item.id)) {
                this.markPathDeleted(item.path, Date.now(), true);
            }
        }
        this.markQueueChanged();
        await this.saveData();
        if (failedCount > 0) {
            new Notice(`Permanently deleted ${count} media file(s). ${failedCount} item(s) stayed in the queue because deletion failed.`);
            return;
        }
        new Notice(`Permanently deleted ${count} media file(s).`);
    }

    async deleteMediaItem(item: MediaItem) {
        this.rememberQueueScrollPosition();

        // If it's the current playing item, stop playback
        const isCurrent = !!this.mainView?.currentItem
            && (this.mainView.currentItem.id === item.id || this.mainView.currentItem.path === item.path);

        // Find next item before mutating queue or clearing current playback.
        let nextItem: MediaItem | undefined;
        if (isCurrent) {
            const currentIndex = this.data.queue.findIndex(i => i.id === item.id || i.path === item.path);
            nextItem = this.data.queue.find((i, index) => index > currentIndex && i.status === 'pending');
            this.mainView?.clearCurrentMedia();
        }

        // Delete from vault
        let deletedFromDisk = false;
        try {
            const file = this.app.vault.getAbstractFileByPath(item.path);
            if (file instanceof TFile) {
                await this.permanentlyDeleteVaultFile(file);
                deletedFromDisk = true;
            } else if (!file) {
                deletedFromDisk = true;
            }
        } catch (e) {
            console.error("Error deleting file:", e);
        }

        if (!deletedFromDisk) {
            new Notice("Could not permanently delete the file. It was left in the queue.");
            return;
        }

        // Remove from queue
        this.data.queue = this.data.queue.filter(i => i.id !== item.id && i.path !== item.path);
        this.markPathDeleted(item.path, Date.now(), true);
        this.markQueueChanged();
        await this.saveData();
        new Notice(`Permanently deleted: ${item.name}`);

        if (isCurrent) {
            if (nextItem) {
                await this.playMedia(nextItem, true);
            } else {
                void this.activateListView();
            }
        }
    }

    async deleteCurrentFile() {
        if (!this.mainView || !this.mainView.currentItem) {
            new Notice("No active media to delete.");
            return;
        }
        await this.deleteMediaItem(this.mainView.currentItem);
    }

    async setMediaItemAsUnread(item: MediaItem) {
        this.rememberQueueScrollPosition();

        // Find the actual item in the queue to ensure we are modifying the source of truth
        // This prevents issues where 'item' might be a stale reference (e.g. from mainView.currentItem)
        const queueItem = this.findQueueItem(item.id, item.path);

        if (!queueItem) {
            new Notice("Item not found in queue.");
            return;
        }

        const isCurrent = !!this.mainView?.currentItem
            && (this.mainView.currentItem.id === item.id || this.mainView.currentItem.path === item.path);

        if (isCurrent && this.mainView) {
            // Stop playback without re-persisting the item we're resetting.
            this.mainView.clearCurrentMedia();
            void this.activateListView();
        }

        // Update state on the queue item
        this.revertConsumption(queueItem);
        queueItem.status = 'pending';
        queueItem.finished = false;
        queueItem.position = 0;
        this.markPlaybackStateChanged(queueItem);
        await this.saveData();

        // Always refresh list view to update visual progress and status icon
        if (this.listView) {
            this.listView.refresh();
        }

        new Notice(`Marked as unread: ${queueItem.name}`);
    }

    async setCurrentAsUnread() {
        if (!this.mainView || !this.mainView.currentItem) {
            new Notice("No active media.");
            return;
        }
        await this.setMediaItemAsUnread(this.mainView.currentItem);
    }

    /**
     * Download rows used to show the absolute path yt-dlp printed, with its
     * extension stripped. Show the media file name instead, so a user can tell
     * downloads apart when deciding what to pause, retry or cancel.
     */
    private setDownloadNameFromPath(download: ActiveDownload, rawPath: string) {
        const trimmed = rawPath.trim().replace(/^["']+|["']+$/g, '');
        if (!trimmed) return;

        const baseName = trimmed.split(/[\\/]/).pop() ?? '';
        const name = baseName
            .replace(/\.part$/i, '')
            .replace(/\.f[0-9a-z-]+(?=\.[a-z0-9]+$)/i, '')
            .trim();

        if (name) download.name = name;
    }

    /**
     * Ask yt-dlp for the media title before the real download starts, so the
     * download row shows the title even when the download fails before yt-dlp
     * prints a destination file name.
     */
    private resolveDownloadTitle(download: ActiveDownload, link: string, ytPath: string, cwd: string, env: Record<string, string | undefined>) {
        const spawn = this.getSpawnFunction();
        if (!spawn) return;
        try {
            const titleProcess = spawn(ytPath, ['--get-title', '--no-playlist', link], { cwd, env });
            download.titleProcess = titleProcess;
            let output = '';
            titleProcess.stdout?.on('data', (data: Uint8Array | string) => {
                output += data.toString();
                if (output.length > 4096) output = output.slice(-4096);
            });
            titleProcess.on('close', () => {
                if (download.titleProcess === titleProcess) download.titleProcess = undefined;
                const title = output
                    .split(/\r?\n/)
                    .map(line => line.trim())
                    .find(line => line.length > 0 && !line.startsWith('[info]') && !line.startsWith('ERROR'));
                if (!title) return;
                // Only fill the placeholder link; a real file name from yt-dlp wins.
                if (!download.name || download.name === link) {
                    download.name = title;
                    this.listView?.updateDownloadProgress();
                }
            });
            titleProcess.on('error', () => {
                if (download.titleProcess === titleProcess) download.titleProcess = undefined;
            });
        } catch (error) {
            console.warn('[Cross Player] Could not resolve download title', error);
        }
    }

    /**
     * yt-dlp writes every stream to a temporary fragment first
     * (`Title.f137.mp4`, `Title.part`, ...). Those are not user media: queuing
     * them produced duplicate entries, notice spam and a queue that kept
     * re-rendering while a download was still running.
     */
    private isDownloadIntermediaryFile(name: string): boolean {
        const lower = name.toLowerCase();
        if (lower.endsWith('.part') || lower.endsWith('.ytdl') || lower.endsWith('.temp')) {
            return true;
        }
        return /\.f[0-9a-z-]+\.[a-z0-9]+$/.test(lower);
    }

    /** One notice per file, and only once the queue actually holds it. */
    private notifyFileAdded(path: string, name: string) {
        const now = Date.now();
        const lastNotified = this.notifiedAdditions.get(path) ?? 0;
        if (now - lastNotified < ADDED_NOTICE_DEDUPE_MS) return;

        if (this.notifiedAdditions.size > 200) {
            const cutoff = now - ADDED_NOTICE_DEDUPE_MS;
            for (const [key, timestamp] of this.notifiedAdditions) {
                if (timestamp < cutoff) this.notifiedAdditions.delete(key);
            }
        }

        this.notifiedAdditions.set(path, now);
        new Notice(`Added to queue: ${name}`);
    }

    getDownloadProgressValue(download: ActiveDownload): number {
        if (download.status === 'completed') return 100;
        const value = download.progressValue ?? 0;
        if (!isFinite(value)) return 0;
        return Math.min(100, Math.max(0, value));
    }

    private setDownloadProgress(download: ActiveDownload, percent: number) {
        const clamped = Math.min(100, Math.max(0, isFinite(percent) ? percent : 0));
        // Progress only ever advances: yt-dlp reports per-stream percentages
        // and audio is scaled to leave room for conversion, so raw values can
        // jump backwards between lines.
        if (clamped <= (download.progressValue ?? 0)) return;
        download.progressValue = clamped;
        download.progress = `${clamped.toFixed(1)}%`;
    }

    getAggregateDownloadProgress(): number {
        const downloads = this.activeDownloads;
        if (downloads.length === 0) {
            this.resetAggregateDownloadProgress();
            return 0;
        }

        let total = 0;
        for (const download of downloads) {
            total += this.getDownloadProgressValue(download);
        }

        // Count every item in the current batch: active downloads plus ones
        // that already completed and left the list. A newly added download
        // adds a 0% item, so the total reflects the extra work instead of
        // staying frozen.
        const count = downloads.length + this.completedDownloadCount;
        const aggregate = (total + this.completedDownloadCount * 100) / count;
        return Math.min(100, Math.max(0, aggregate));
    }

    private resetAggregateDownloadProgress() {
        this.completedDownloadCount = 0;
    }

    private async finalizeCompletedDownload(outputPaths: string[], watchedFolder: string) {
        if (watchedFolder) {
            await this.scanFolder(watchedFolder);
        }

        // The scan is silent by design; announce each finished file once here.
        for (const path of outputPaths) {
            const item = this.data.queue.find(queueItem => queueItem.path === path);
            if (item) this.notifyFileAdded(item.path, item.name);
        }
    }

    async downloadVideos(links: string[], quality: string, type: 'video' | 'audio') {
        if (!Platform.isDesktop) {
            new Notice("Downloading is only supported on Desktop.");
            return;
        }
        const { downloadFolder, watchedFolder } = this.data.settings;
        const targetFolder = downloadFolder || watchedFolder;

        if (!targetFolder) {
            new Notice("Please set a download folder or watched folder first.");
            return;
        }

        // Resolve absolute path for the target folder
        const absolutePath = this.buildAbsoluteVaultPath(targetFolder);
        if (!absolutePath) {
            new Notice("Could not resolve absolute path for vault.");
            return;
        }

        if (!(await this.app.vault.adapter.exists(targetFolder))) {
            new Notice(`Target folder does not exist: ${targetFolder}`);
            return;
        }

        new Notice(`Starting download of ${links.length} items...`);

        for (const link of links) {
            if (!link.trim()) continue;
            void this.startDownload(link.trim(), quality, type, absolutePath);
        }
    }

    async startDownload(link: string, quality: string, type: 'video' | 'audio', cwd: string, existingId?: string) {
        if (!Platform.isDesktop) return;

        const { youtubeDlpPath, ffmpegPath, jsRuntimePath } = this.data.settings;
        const ytPath = youtubeDlpPath.trim();

        const downloadId = existingId || Math.random().toString(36).substring(7);

        let downloadStatus: ActiveDownload;

        if (existingId) {
            // Resume
            const existing = this.activeDownloads.find(d => d.id === existingId);
            if (existing) {
                downloadStatus = existing;
                if (downloadStatus.status === 'error') {
                    // A retry starts from scratch, so let its bar fill again.
                    downloadStatus.progressValue = 0;
                    downloadStatus.progress = '0%';
                    downloadStatus.outputPaths = [];
                }
                downloadStatus.status = 'downloading';
                downloadStatus.error = undefined;
            } else {
                // Should not happen usually
                return;
            }
        } else {
            downloadStatus = {
                id: downloadId,
                name: link,
                progress: '0%',
                progressValue: 0,
                speed: '0',
                eta: '?',
                status: 'downloading',
                params: { url: link, quality, type },
                outputPaths: []
            };
            if (this.activeDownloads.length === 0) {
                this.resetAggregateDownloadProgress();
            }
            this.activeDownloads.push(downloadStatus);
        }

        this.listView?.updateDownloadProgress();

        // Keep yt-dlp's fragments and .part files out of the vault: otherwise
        // every partial stream lands in the watched folder as its own media.
        const tempBase = this.loadDesktopModule<{ tmpdir(): string }>(['o', 's'])?.tmpdir?.();
        const downloadTempPath = tempBase
            ? `temp:${tempBase.replace(/[\\/]+$/, '')}/cross-player-downloads`
            : null;

        const args = [
            link,
            '-o', '%(title)s.%(ext)s',
            '--no-playlist',
            '--newline',
            '--restrict-filenames',
            '--no-mtime',
            '--js-runtimes', jsRuntimePath ? `node:${jsRuntimePath}` : 'node',
            '--format-sort', 'ext:mp4:m4a'
        ];

        if (downloadTempPath) {
            args.push('--paths', downloadTempPath);
        }

        if (ffmpegPath) {
            args.push('--ffmpeg-location', ffmpegPath);
        }

        if (type === 'audio') {
            args.push('-x', '--audio-format', 'mp3');
        } else {
            if (quality === 'best') {
                args.push('-f', 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best');
            } else if (quality === '1080p') {
                args.push('-f', 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best');
            } else if (quality === '720p') {
                args.push('-f', 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best');
            } else if (quality === '480p') {
                args.push('-f', 'bestvideo[height<=480][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=480]+bestaudio/best[height<=480]/best');
            }
            args.push('--merge-output-format', 'mp4');
        }

        try {
            const spawn = this.getSpawnFunction();
            if (!spawn) {
                new Notice('Desktop process access is unavailable in this build.');
                downloadStatus.status = 'error';
                downloadStatus.error = 'Desktop process access unavailable';
                this.listView?.updateDownloadProgress();
                return;
            }

            // Fix PATH for macOS GUI
            const nodeProcess = this.getNodeProcess();
            const env: Record<string, string | undefined> = { ...(nodeProcess?.env ?? {}) };
            if (Platform.isDesktop && nodeProcess?.platform === 'darwin') {
                const extraPaths = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin'];
                env['PATH'] = extraPaths.join(':') + (env['PATH'] ? ':' + env['PATH'] : '');
            }

            this.resolveDownloadTitle(downloadStatus, link, ytPath, cwd, env);
            const child = spawn(ytPath, args, { cwd: cwd, env });
            downloadStatus.childProcess = child;

            child.stdout?.on('data', (data: Uint8Array | string) => {
                const lines = data.toString().split('\n');
                for (const line of lines) {
                    const outputMatch = line.match(/(?:Destination:|Merging formats into)\s+"?([^"]+?)"?\s*$/);
                    if (outputMatch && outputMatch[1]) {
                        this.setDownloadNameFromPath(downloadStatus, outputMatch[1]);
                        const outputPath = this.rememberDownloadOutput(outputMatch[1], cwd);
                        const outputName = outputPath?.split('/').pop() ?? '';
                        if (outputPath && !this.isDownloadIntermediaryFile(outputName)) {
                            if (!downloadStatus.outputPaths) downloadStatus.outputPaths = [];
                            if (!downloadStatus.outputPaths.includes(outputPath)) {
                                downloadStatus.outputPaths.push(outputPath);
                            }
                        }
                    }

                    if (line.includes('[download]')) {
                        const percentMatch = line.match(/(\d+\.\d+)%/);
                        const speedMatch = line.match(/at\s+([^\s]+)/);
                        const etaMatch = line.match(/ETA\s+([^\s]+)/);

                        if (percentMatch) {
                            let percent = parseFloat(percentMatch[1]);
                            // If audio/converting expected, scale download progress to 90% max
                            if (type === 'audio') {
                                percent = percent * 0.9;
                            }
                            this.setDownloadProgress(downloadStatus, percent);
                        }
                        if (speedMatch) {
                            downloadStatus.speed = speedMatch[1];
                        }
                        if (etaMatch) {
                            downloadStatus.eta = etaMatch[1];
                        }
                        this.listView?.updateDownloadProgress();
                    }
                    if (line.includes('[download] Destination:')) {
                        this.setDownloadNameFromPath(downloadStatus, line.split('Destination:')[1]);
                        this.listView?.updateDownloadProgress();
                    }
                    // Conversion / Post-processing detection
                    if (line.includes('[ExtractAudio]') || line.includes('[ffmpeg]') || line.includes('[Merger]')) {
                        downloadStatus.status = 'converting';
                        this.setDownloadProgress(downloadStatus, 95); // Hold at 95% while post-processing

                        const destMatch = line.match(/(?:into|to)\s+"(.*)"/);
                        if (destMatch && destMatch[1]) {
                            this.setDownloadNameFromPath(downloadStatus, destMatch[1]);
                        }

                        this.listView?.updateDownloadProgress();
                    }
                }
            });

            child.stderr?.on('data', (data: Uint8Array | string) => {
                const errorMsg = data.toString();
                console.error(`yt-dlp stderr: ${errorMsg}`);

                // Detect specific errors
                if (errorMsg.includes("HTTP Error 400") || errorMsg.includes("Precondition check failed") || errorMsg.includes("Unable to extract")) {
                    downloadStatus.error = "Update yt-dlp!";
                    downloadStatus.status = 'error';
                    this.listView?.updateDownloadProgress();
                } else if (errorMsg.includes("ffmpeg-location") && errorMsg.includes("does not exist")) {
                    // This is a warning, but good to know
                    console.warn("FFmpeg path invalid");
                }
            });

            child.on('error', (err: Error) => {
                console.error("Failed to start process", err);
                downloadStatus.status = 'error';
                downloadStatus.error = err.message;
                this.listView?.updateDownloadProgress();
            });

            child.on('close', (code: number | null) => {
                // If code is null/signal, it might be killed manually
                const params = downloadStatus.params;
                const canAutoRetry = code !== 0
                    && code !== null
                    && downloadStatus.status !== 'paused'
                    && this.activeDownloads.includes(downloadStatus)
                    && !!params
                    && (downloadStatus.autoRetries ?? 0) < MAX_AUTO_DOWNLOAD_RETRIES;

                if (code === 0) {
                    downloadStatus.status = 'completed';
                    this.setDownloadProgress(downloadStatus, 100);

                    // Only queue the file once it is fully written, then send
                    // exactly one notice for it.
                    const { watchedFolder } = this.data.settings;
                    const outputPaths = [...(downloadStatus.outputPaths ?? [])];
                    window.setTimeout(() => {
                        void this.finalizeCompletedDownload(outputPaths, watchedFolder ?? '');
                    }, 2000);
                } else if (canAutoRetry) {
                    // One automatic retry before showing an error: yt-dlp
                    // failures are often transient (network or extraction).
                    downloadStatus.autoRetries = (downloadStatus.autoRetries ?? 0) + 1;
                    downloadStatus.status = 'downloading';
                    downloadStatus.error = undefined;
                    downloadStatus.progressValue = 0;
                    downloadStatus.progress = '0%';
                    downloadStatus.speed = '0';
                    downloadStatus.eta = '?';
                    downloadStatus.outputPaths = [];
                    window.setTimeout(() => {
                        if (this.activeDownloads.includes(downloadStatus) && !downloadStatus.childProcess) {
                            void this.startDownload(link, quality, type, cwd, downloadId);
                        }
                    }, 1500);
                } else if (downloadStatus.status !== 'paused' && code !== null) {
                    // Only mark error if not paused and not manually killed (though killed usually gives null code or signal)
                    // If we killed it for pause, we set status to 'paused' BEFORE calling kill, so we check that.
                    downloadStatus.status = 'error';
                    downloadStatus.error = `Exit code ${code}`;
                }

                downloadStatus.childProcess = undefined;
                this.listView?.updateDownloadProgress();

                if (downloadStatus.status === 'completed') {
                    window.setTimeout(() => {
                        const wasInList = this.activeDownloads.some(d => d.id === downloadId);
                        this.activeDownloads = this.activeDownloads.filter(d => d.id !== downloadId);
                        if (this.activeDownloads.length === 0) {
                            this.resetAggregateDownloadProgress();
                        } else if (wasInList) {
                            this.completedDownloadCount += 1;
                        }
                        this.listView?.updateDownloadProgress();
                    }, 5000);
                }
            });

        } catch (error) {
            console.error("Download failed", error);
            new Notice(`Failed to download: ${link}`);
            downloadStatus.status = 'error';
            downloadStatus.error = 'Failed to start';
            this.listView?.updateDownloadProgress();
        }
    }

    cancelDownload(id: string) {
        const dl = this.activeDownloads.find(d => d.id === id);
        if (dl) {
            if (dl.childProcess) {
                dl.childProcess.kill();
            }
            dl.titleProcess?.kill();
            this.activeDownloads = this.activeDownloads.filter(d => d.id !== id);
            if (this.activeDownloads.length === 0) {
                this.resetAggregateDownloadProgress();
            }
            this.listView?.updateDownloadProgress();
            new Notice("Download cancelled");
        }
    }

    pauseDownload(id: string) {
        const dl = this.activeDownloads.find(d => d.id === id);
        if (dl && dl.childProcess) {
            dl.status = 'paused';
            dl.childProcess.kill(); // Kill process to stop download
            this.listView?.updateDownloadProgress();
        }
    }

    retryDownload(id: string) {
        const dl = this.activeDownloads.find(d => d.id === id);
        if (dl && dl.status === 'error') {
            const params = dl.params;
            if (!params) return;
            const url: string = params.url;
            const quality: string = params.quality;
            const type: 'video' | 'audio' = params.type;
            // A manual retry gets its own automatic retry again.
            dl.autoRetries = 0;

            // Re-resolve cwd just in case, though we could store it in params too
            const { downloadFolder, watchedFolder } = this.data.settings;
            const targetFolder = downloadFolder || watchedFolder;

            const absolutePath = this.buildAbsoluteVaultPath(targetFolder);
            if (!absolutePath) {
                new Notice("Could not resolve absolute path for vault.");
                return;
            }

            void this.startDownload(url, quality, type, absolutePath, id);
        }
    }

    resumeDownload(id: string) {
        if (!Platform.isDesktop) return;

        const dl = this.activeDownloads.find(d => d.id === id);
        if (dl && dl.params) {
            const { downloadFolder, watchedFolder } = this.data.settings;
            const targetFolder = downloadFolder || watchedFolder;

            // Re-resolve path
            const absolutePath = this.buildAbsoluteVaultPath(targetFolder) ?? '';

            if (absolutePath) {
                void this.startDownload(dl.params.url, dl.params.quality, dl.params.type, absolutePath, id);
            }
        }
    }
}

class YouTubeDownloadModal extends Modal {
    plugin: CrossPlayerPlugin;
    videoLinks: string = '';
    audioLinks: string = '';
    quality: string;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app);
        this.plugin = plugin;
        this.quality = 'best';
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.createEl('h2', { text: 'Download from YouTube' });

        new Setting(contentEl)
            .setName('Video Links')
            .setDesc('Paste links to download as VIDEO (with audio), one per line.')
            .addTextArea(text => text
                .setPlaceholder('https://youtube.com/watch?v=...')
                .setValue(this.videoLinks)
                .onChange(async (value) => {
                    this.videoLinks = value;
                }));

        // Style the video textarea
        const textareas = contentEl.querySelectorAll('textarea');
        if (textareas.length > 0) {
            textareas[0].addClass('cross-player-download-textarea');
        }

        new Setting(contentEl)
            .setName('Audio Links')
            .setDesc('Paste links to download as AUDIO ONLY (mp3), one per line.')
            .addTextArea(text => text
                .setPlaceholder('https://youtube.com/watch?v=...')
                .setValue(this.audioLinks)
                .onChange(async (value) => {
                    this.audioLinks = value;
                }));

        // Style the audio textarea
        if (textareas.length > 1) { // It might not be created yet in DOM flow if I used querySelectorAll immediately after addTextArea.
            // Actually Setting.addTextArea creates it synchronously.
            // But let's be safe and query again or query specific one.
        }
        // Let's re-query to be safe and clear
        const allTextareas = contentEl.querySelectorAll('textarea');
        allTextareas.forEach(ta => {
            ta.addClass('cross-player-download-textarea');
        });

        new Setting(contentEl)
            .setName('Quality')
            .setDesc('Select max video quality (ignored for audio links).')
            .addDropdown(drop => drop
                .addOption('best', 'Best Available')
                .addOption('1080p', '1080p')
                .addOption('720p', '720p')
                .addOption('480p', '480p')
                .setValue(this.quality)
                .onChange(async (value) => {
                    this.quality = value;
                }));

        new Setting(contentEl)
            .addButton(btn => btn
                .setButtonText('Download All')
                .setCta()
                .onClick(() => {
                    const videoList = this.videoLinks.split('\n').filter(l => l.trim().length > 0);
                    const audioList = this.audioLinks.split('\n').filter(l => l.trim().length > 0);

                    if (videoList.length === 0 && audioList.length === 0) {
                        new Notice('Please enter at least one link.');
                        return;
                    }

                    if (videoList.length > 0) {
                        void this.plugin.downloadVideos(videoList, this.quality, 'video');
                    }

                    if (audioList.length > 0) {
                        void this.plugin.downloadVideos(audioList, this.quality, 'audio');
                    }

                    this.close();
                }));
    }

    onClose() {
        const { contentEl } = this;
        contentEl.empty();
    }
}

class FolderSuggestModal extends FuzzySuggestModal<TFolder> {
    plugin: CrossPlayerPlugin;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app);
        this.plugin = plugin;
    }

    getItems(): TFolder[] {
        return this.plugin.getVaultFolders();
    }

    getItemText(item: TFolder): string {
        return item.path;
    }

    onChooseItem(item: TFolder): void {
        void this.plugin.setWatchedFolder(item.path);
    }
}

class ConfirmCleanConsumedMediaModal extends Modal {
    plugin: CrossPlayerPlugin;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        const completedCount = this.plugin.data.queue.filter(item => item.status === 'completed').length;

        contentEl.empty();
        contentEl.createEl('h3', { text: 'Clean consumed media?' });
        contentEl.createEl('p', {
            text: completedCount > 0
                ? `This will permanently delete ${completedCount} completed media file(s) and remove them from the queue.`
                : 'There are no completed media files to clean right now.'
        });

        const actions = contentEl.createDiv({ cls: 'cross-player-modal-actions' });

        const cancelBtn = actions.createEl('button', { text: completedCount > 0 ? 'Cancel' : 'Close' });
        cancelBtn.onclick = () => this.close();

        if (completedCount > 0) {
            const confirmBtn = actions.createEl('button', { text: 'Clean Media', cls: 'mod-warning' });
            confirmBtn.onclick = async () => {
                this.close();
                await this.plugin.cleanConsumedMedia();
            };
        }
    }

    onClose() {
        this.contentEl.empty();
    }
}

class ConsumptionStatsModal extends Modal {
    plugin: CrossPlayerPlugin;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        const today = this.plugin.getConsumptionSummary(1);
        const week = this.plugin.getConsumptionSummary(7);
        const month = this.plugin.getConsumptionSummary(30);
        const allTime = this.plugin.getConsumptionSummary();

        contentEl.empty();
        contentEl.createEl('h3', { text: 'Consumption Statistics' });

        const summary = contentEl.createDiv({ cls: 'cross-player-consumption-summary' });
        const rows = [
            ['Today', today],
            ['Last 7 days', week],
            ['Last 30 days', month],
            ['All time', allTime]
        ] as const;

        rows.forEach(([label, data]) => {
            const row = summary.createDiv({ cls: 'cross-player-consumption-row' });
            row.createEl('strong', { text: label });
            row.createSpan({ text: `${this.plugin.formatDuration(data.seconds)} watched` });
            row.createSpan({ text: `${data.completedCount} item(s) completed` });
            if (label === 'All time') {
                row.createSpan({ text: `${data.trackedDays} tracked day(s)` });
            }
        });

        const hint = contentEl.createEl('p', {
            text: 'Stats are stored as small daily buckets, so they stay compact even over long periods.'
        });
        hint.addClass('cross-player-muted-text');

        const closeBtn = contentEl.createEl('button', { text: 'Close' });
        closeBtn.onclick = () => this.close();
    }

    onClose() {
        this.contentEl.empty();
    }
}

class SleepTimerCustomModal extends Modal {
    plugin: CrossPlayerPlugin;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app);
        this.plugin = plugin;
    }

    onOpen() {
        const { contentEl } = this;
        contentEl.empty();
        contentEl.createEl('h3', { text: 'Sleep Timer' });
        contentEl.createEl('p', {
            text: 'Pause playback after a custom number of minutes.',
            cls: 'cross-player-muted-text'
        });

        const input = contentEl.createEl('input', {
            type: 'number',
            cls: 'cross-player-sleep-custom-input',
            attr: {
                min: '1',
                max: '720',
                step: '1',
                placeholder: 'Minutes'
            }
        });
        input.value = '30';

        const actions = contentEl.createDiv({ cls: 'cross-player-modal-actions' });

        const cancelBtn = actions.createEl('button', { text: 'Cancel' });
        cancelBtn.onclick = () => this.close();

        const setBtn = actions.createEl('button', { text: 'Set Timer', cls: 'mod-cta' });
        const submit = () => {
            const minutes = parseInt(input.value, 10);
            if (!isFinite(minutes) || minutes < 1 || minutes > 720) {
                new Notice('Enter a number of minutes between 1 and 720.');
                input.focus();
                return;
            }
            this.plugin.setSleepTimer(minutes);
            this.close();
        };
        setBtn.onclick = submit;

        input.addEventListener('keydown', (event) => {
            if (event.key === 'Enter') {
                event.preventDefault();
                submit();
            }
        });

        window.setTimeout(() => {
            input.focus();
            input.select();
        }, 0);
    }

    onClose() {
        this.contentEl.empty();
    }
}

type DeclarativeSettingRender = (setting: Setting) => void;

interface DeclarativeSettingDefinition {
    name?: string;
    desc?: string;
    type?: 'group';
    heading?: string;
    items?: DeclarativeSettingDefinition[];
    render?: DeclarativeSettingRender;
}

class CrossPlayerSettingTab extends PluginSettingTab {
    plugin: CrossPlayerPlugin;

    constructor(app: App, plugin: CrossPlayerPlugin) {
        super(app, plugin);
        this.plugin = plugin;
    }

    // Each wire method attaches only the controls for one row. display()
    // (pre-1.13) and getSettingDefinitions() render callbacks (1.13+)
    // share them, so both paths behave identically.
    private wireWatchedFolderRow(setting: Setting): void {
        setting
            .addText(text => text
                .setPlaceholder('No folder set')
                .setValue(this.plugin.data.settings.watchedFolder)
                .setDisabled(true))
            .addButton(button => button
                .setButtonText('Set Watched Folder')
                .onClick(() => {
                    new FolderSuggestModal(this.app, this.plugin).open();
                }));
    }

    private wirePlaybackSpeedRow(setting: Setting): void {
        setting
            .addSlider(slider => slider
                .setLimits(0.5, 5.0, 0.1)
                .setValue(this.plugin.data.settings.defaultPlaybackSpeed)
                .onChange(async (value) => {
                    this.plugin.data.settings.defaultPlaybackSpeed = value;
                    await this.plugin.saveData();
                }));
    }

    private wireSpeedPresetsRow(setting: Setting): void {
        setting
            .addText(text => text
                .setPlaceholder('e.g. 1, 1.5, 2, 2.5')
                .setValue(this.plugin.data.settings.speedPresets)
                .onChange(async (value) => {
                    this.plugin.data.settings.speedPresets = value;
                    await this.plugin.saveData();
                }));
    }

    private wireSleepTimerPresetsRow(setting: Setting): void {
        setting
            .addText(text => text
                .setPlaceholder('e.g. 5, 15, 30, 45, 60, 90')
                .setValue(this.plugin.data.settings.sleepTimerPresets)
                .onChange(async (value) => {
                    this.plugin.data.settings.sleepTimerPresets = value;
                    await this.plugin.saveData();
                }));
    }

    private wireSeekForwardRow(setting: Setting): void {
        setting
            .addText(text => text
                .setValue(String(this.plugin.data.settings.seekSecondsForward))
                .onChange(async (value) => {
                    const parsed = parseInt(value);
                    if (!isNaN(parsed) && parsed > 0) {
                        this.plugin.data.settings.seekSecondsForward = parsed;
                        await this.plugin.saveData();
                    }
                }));
    }

    private wireSeekBackwardRow(setting: Setting): void {
        setting
            .addText(text => text
                .setValue(String(this.plugin.data.settings.seekSecondsBackward))
                .onChange(async (value) => {
                    const parsed = parseInt(value);
                    if (!isNaN(parsed) && parsed > 0) {
                        this.plugin.data.settings.seekSecondsBackward = parsed;
                        await this.plugin.saveData();
                    }
                }));
    }

    private wireMediaIndicatorRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.showMediaIndicator)
                .onChange(async (value) => {
                    this.plugin.data.settings.showMediaIndicator = value;
                    await this.plugin.saveData();
                }));
    }

    private wireProgressColorRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.showProgressColor)
                .onChange(async (value) => {
                    this.plugin.data.settings.showProgressColor = value;
                    await this.plugin.saveData();
                    this.plugin.listView?.refresh();
                }));
    }

    private wireAutoplayRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.autoplayNext)
                .onChange(async (value) => {
                    this.plugin.data.settings.autoplayNext = value;
                    await this.plugin.saveData();
                }));
    }

    private wirePauseOnTapRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.pauseOnMobileTap)
                .onChange(async (value) => {
                    this.plugin.data.settings.pauseOnMobileTap = value;
                    await this.plugin.saveData();
                }));
    }

    private wireWrapTextRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.wrapQueueText)
                .onChange(async (value) => {
                    this.plugin.data.settings.wrapQueueText = value;
                    await this.plugin.saveData();
                    this.plugin.listView?.refresh();
                }));
    }

    private wireVolumeBoostRow(setting: Setting): void {
        setting
            .addSlider(slider => slider
                .setLimits(100, 300, 10)
                .setValue(this.plugin.data.settings.volumeBoostPercent)
                .onChange(async (value) => {
                    this.plugin.data.settings.volumeBoostPercent = value;
                    await this.plugin.saveData(false);
                    this.plugin.mainView?.applyAudioSettings();
                }));
    }

    private wireSoundNormalizationRow(setting: Setting): void {
        setting
            .addToggle(toggle => toggle
                .setValue(this.plugin.data.settings.soundNormalization)
                .onChange(async (value) => {
                    this.plugin.data.settings.soundNormalization = value;
                    await this.plugin.saveData(false);
                    this.plugin.mainView?.applyAudioSettings();
                }));
    }

    private wireUsageSummaryRow(setting: Setting): void {
        setting
            .addButton(button => button
                .setButtonText('View Statistics')
                .onClick(() => {
                    new ConsumptionStatsModal(this.app, this.plugin).open();
                }));
    }

    private wireYtDlpPathRow(setting: Setting): void {
        setting
            .addText(text => text
                .setValue(this.plugin.data.settings.youtubeDlpPath)
                .onChange(async (value) => {
                    this.plugin.data.settings.youtubeDlpPath = value;
                    await this.plugin.saveData();
                }));
    }

    private wireFfmpegPathRow(setting: Setting): void {
        setting
            .addText(text => text
                .setValue(this.plugin.data.settings.ffmpegPath)
                .onChange(async (value) => {
                    this.plugin.data.settings.ffmpegPath = value;
                    await this.plugin.saveData();
                }));
    }

    private wireJsRuntimeRow(setting: Setting): void {
        setting
            .addText(text => text
                .setPlaceholder('e.g. /usr/local/bin/node')
                .setValue(this.plugin.data.settings.jsRuntimePath)
                .onChange(async (value) => {
                    this.plugin.data.settings.jsRuntimePath = value;
                    await this.plugin.saveData();
                }));
    }

    private wireDownloadFolderRow(setting: Setting): void {
        setting
            .addText(text => text
                .setValue(this.plugin.data.settings.downloadFolder)
                .onChange(async (value) => {
                    this.plugin.data.settings.downloadFolder = value;
                    await this.plugin.saveData();
                }));
    }

    private wireStorageLimitRow(setting: Setting): void {
        setting
            .addText(text => text
                .setPlaceholder('10')
                .setValue(String(this.plugin.data.settings.storageLimitGB || 10))
                .onChange(async (value) => {
                    const limit = parseFloat(value);
                    if (!isNaN(limit) && limit > 0) {
                        this.plugin.data.settings.storageLimitGB = limit;
                        await this.plugin.saveData();
                        void this.plugin.calculateDynamicLimit();
                    }
                }));
    }

    display(): void {
        const { containerEl } = this;
        containerEl.empty();

        new Setting(containerEl).setName('Playback').setHeading();

        this.wireWatchedFolderRow(new Setting(containerEl)
            .setName('Watched Folder')
            .setDesc('Current watched folder path (relative to vault root).'));

        this.wirePlaybackSpeedRow(new Setting(containerEl)
            .setName('Default Playback Speed')
            .setDesc('The default speed when the player starts or resets.'));

        this.wireSpeedPresetsRow(new Setting(containerEl)
            .setName('Speed Presets')
            .setDesc('Comma-separated speeds for the queue Presets menu. Leave empty to hide it.'));

        this.wireSleepTimerPresetsRow(new Setting(containerEl)
            .setName('Sleep Timer Presets')
            .setDesc('Comma-separated minutes for the sleep timer menu. Leave empty to only offer Custom and End of current file.'));

        this.wireSeekForwardRow(new Setting(containerEl)
            .setName('Seek Forward Seconds')
            .setDesc('Number of seconds to seek forward.'));

        this.wireSeekBackwardRow(new Setting(containerEl)
            .setName('Seek Backward Seconds')
            .setDesc('Number of seconds to seek backward.'));

        this.wireMediaIndicatorRow(new Setting(containerEl)
            .setName('Show Media Indicator')
            .setDesc('Show audio/video icon in the queue list.'));

        this.wireProgressColorRow(new Setting(containerEl)
            .setName('Show Progress Color in Queue')
            .setDesc('Color the queue items based on playback progress.'));

        this.wireAutoplayRow(new Setting(containerEl)
            .setName('Autoplay Next Video')
            .setDesc('Automatically play the next video in the queue when the current one finishes.'));

        this.wirePauseOnTapRow(new Setting(containerEl)
            .setName('Pause on Mobile Tap')
            .setDesc('Pause the player when tapping the video on mobile. If disabled, tapping only shows controls.'));

        this.wireWrapTextRow(new Setting(containerEl)
            .setName('Wrap Queue Item Text')
            .setDesc('Show full queue item names on multiple lines instead of truncating them.'));

        new Setting(containerEl).setName('Audio').setHeading();

        this.wireVolumeBoostRow(new Setting(containerEl)
            .setName('Volume Boost')
            .setDesc('Boost playback above 100% for quiet media. Higher values may cause distortion.'));

        this.wireSoundNormalizationRow(new Setting(containerEl)
            .setName('Sound Normalization')
            .setDesc('Apply dynamic range compression to make low-volume media easier to hear.'));

        new Setting(containerEl).setName('Consumption Statistics').setHeading();

        const allTime = this.plugin.getConsumptionSummary();
        this.wireUsageSummaryRow(new Setting(containerEl)
            .setName('Usage Summary')
            .setDesc(`${this.plugin.formatDuration(allTime.seconds)} watched across ${allTime.completedCount} completed item(s).`));

        new Setting(containerEl).setName('Downloads & Storage').setHeading();

        this.wireYtDlpPathRow(new Setting(containerEl)
            .setName('yt-dlp Binary Path')
            .setDesc('Absolute path to yt-dlp executable (or just "yt-dlp" if in PATH).'));

        this.wireFfmpegPathRow(new Setting(containerEl)
            .setName('FFmpeg Binary Path')
            .setDesc('Absolute path to ffmpeg executable (required for mp3 conversion and video merging). Leave empty if ffmpeg is on your PATH.'));

        this.wireJsRuntimeRow(new Setting(containerEl)
            .setName('JS Runtime Path')
            .setDesc('Absolute path to node, deno or bun (required for YouTube signature extraction).'));

        this.wireDownloadFolderRow(new Setting(containerEl)
            .setName('Download Folder')
            .setDesc('Folder to save downloads (relative to vault). Leave empty to use Watched Folder.'));

        this.wireStorageLimitRow(new Setting(containerEl)
            .setName('Storage Limit (GB)')
            .setDesc('Manual storage limit in Gigabytes.'));
    }

    // Declarative settings for Obsidian 1.13+ settings search. Each row
    // reuses the same wire methods as display(), so the rendered controls
    // behave identically. display() above remains the renderer on
    // pre-1.13 clients (dual support, minAppVersion unchanged).
    getSettingDefinitions(): DeclarativeSettingDefinition[] {
        const allTime = this.plugin.getConsumptionSummary();
        return [
            {
                type: 'group',
                heading: 'Playback',
                items: [
                    { name: 'Watched Folder', desc: 'Current watched folder path (relative to vault root).', render: (setting) => this.wireWatchedFolderRow(setting) },
                    { name: 'Default Playback Speed', desc: 'The default speed when the player starts or resets.', render: (setting) => this.wirePlaybackSpeedRow(setting) },
                    { name: 'Speed Presets', desc: 'Comma-separated speeds for the queue presets dropdown. Leave empty to hide it.', render: (setting) => this.wireSpeedPresetsRow(setting) },
                    { name: 'Sleep Timer Presets', desc: 'Comma-separated minutes for the sleep timer menu. Leave empty to only offer Custom and End of current file.', render: (setting) => this.wireSleepTimerPresetsRow(setting) },
                    { name: 'Seek Forward Seconds', desc: 'Number of seconds to seek forward.', render: (setting) => this.wireSeekForwardRow(setting) },
                    { name: 'Seek Backward Seconds', desc: 'Number of seconds to seek backward.', render: (setting) => this.wireSeekBackwardRow(setting) },
                    { name: 'Show Media Indicator', desc: 'Show audio/video icon in the queue list.', render: (setting) => this.wireMediaIndicatorRow(setting) },
                    { name: 'Show Progress Color in Queue', desc: 'Color the queue items based on playback progress.', render: (setting) => this.wireProgressColorRow(setting) },
                    { name: 'Autoplay Next Video', desc: 'Automatically play the next video in the queue when the current one finishes.', render: (setting) => this.wireAutoplayRow(setting) },
                    { name: 'Pause on Mobile Tap', desc: 'Pause the player when tapping the video on mobile. If disabled, tapping only shows controls.', render: (setting) => this.wirePauseOnTapRow(setting) },
                    { name: 'Wrap Queue Item Text', desc: 'Show full queue item names on multiple lines instead of truncating them.', render: (setting) => this.wireWrapTextRow(setting) },
                ],
            },
            {
                type: 'group',
                heading: 'Audio',
                items: [
                    { name: 'Volume Boost', desc: 'Boost playback above 100% for quiet media. Higher values may cause distortion.', render: (setting) => this.wireVolumeBoostRow(setting) },
                    { name: 'Sound Normalization', desc: 'Apply dynamic range compression to make low-volume media easier to hear.', render: (setting) => this.wireSoundNormalizationRow(setting) },
                ],
            },
            {
                type: 'group',
                heading: 'Consumption Statistics',
                items: [
                    { name: 'Usage Summary', desc: `${this.plugin.formatDuration(allTime.seconds)} watched across ${allTime.completedCount} completed item(s).`, render: (setting) => this.wireUsageSummaryRow(setting) },
                ],
            },
            {
                type: 'group',
                heading: 'Downloads & Storage',
                items: [
                    { name: 'yt-dlp Binary Path', desc: 'Absolute path to yt-dlp executable (or just "yt-dlp" if in PATH).', render: (setting) => this.wireYtDlpPathRow(setting) },
                    { name: 'FFmpeg Binary Path', desc: 'Absolute path to ffmpeg executable (required for mp3 conversion and video merging). Leave empty if ffmpeg is on your PATH.', render: (setting) => this.wireFfmpegPathRow(setting) },
                    { name: 'JS Runtime Path', desc: 'Absolute path to node, deno or bun (required for YouTube signature extraction).', render: (setting) => this.wireJsRuntimeRow(setting) },
                    { name: 'Download Folder', desc: 'Folder to save downloads (relative to vault). Leave empty to use Watched Folder.', render: (setting) => this.wireDownloadFolderRow(setting) },
                    { name: 'Storage Limit (GB)', desc: 'Manual storage limit in Gigabytes.', render: (setting) => this.wireStorageLimitRow(setting) },
                ],
            },
        ];
    }
}

class CrossPlayerListView extends ItemView {
    plugin: CrossPlayerPlugin;
    private savedScrollTop: number = 0;
    private downloadSectionEl: HTMLElement | null = null;
    private downloadContentEl: HTMLElement | null = null;
    private downloadListEl: HTMLElement | null = null;
    private downloadTitleEl: HTMLElement | null = null;
    private downloadSummaryEl: HTMLElement | null = null;
    private downloadSummaryPercentEl: HTMLElement | null = null;
    private downloadSummaryFillEl: HTMLElement | null = null;
    private downloadChevronEl: HTMLElement | null = null;
    private downloadRows: Map<string, DownloadRowRefs> = new Map();
    private downloadRenderFrame: number | null = null;
    private sleepTimerButtonEl: HTMLElement | null = null;
    private sleepTimerIconEl: HTMLElement | null = null;
    private sleepTimerLabelEl: HTMLElement | null = null;
    private sleepTimerIconName: string | null = null;

    constructor(leaf: WorkspaceLeaf, plugin: CrossPlayerPlugin) {
        super(leaf);
        this.plugin = plugin;
        this.savedScrollTop = this.plugin.data.queueScrollTop || 0;
    }

    getViewType() {
        return VIEW_TYPE_CROSS_PLAYER_LIST;
    }

    getDisplayText() {
        return "Cross Player Queue";
    }

    getIcon() {
        return "list-video";
    }

    async onOpen() {
        this.plugin.listView = this;
        this.savedScrollTop = this.plugin.data.queueScrollTop || 0;
        this.refresh();
    }

    async onClose() {
        if (this.downloadRenderFrame !== null) {
            window.cancelAnimationFrame(this.downloadRenderFrame);
            this.downloadRenderFrame = null;
        }
        if (this.plugin.listView === this) {
            this.plugin.listView = null;
        }
    }

    captureScrollPosition() {
        const list = this.contentEl.querySelector<HTMLElement>(".cross-player-list");
        if (!list) return;

        this.savedScrollTop = list.scrollTop;
        this.plugin.data.queueScrollTop = this.savedScrollTop;
    }

    updateStatsDisplay() {
        const stats = this.plugin.getQueueStats();
        const speed = this.plugin.data.playbackSpeed || 1.0;
        const adjustedDuration = stats.totalDuration / speed;
        const limitBytes = this.plugin.dynamicStorageLimit;
        const limitGB = limitBytes > 0 ? limitBytes / (1024 * 1024 * 1024) : 10;
        const sizeInGB = stats.totalSize / (1024 * 1024 * 1024);

        const etcEl = this.contentEl.querySelector<HTMLElement>(".cross-player-etc");
        if (etcEl) {
            etcEl.setText(`ETC: ${this.plugin.formatDuration(adjustedDuration)}`);
        }

        const sizeEl = this.contentEl.querySelector<HTMLElement>(".cross-player-size");
        if (sizeEl) {
            sizeEl.setText(`Size: ${sizeInGB.toFixed(2)} GB / ${limitGB.toFixed(1)} GB`);
            sizeEl.toggleClass('is-over-limit', sizeInGB > limitGB);
        }
    }

    updateSleepTimerDisplay() {
        const button = this.sleepTimerButtonEl;
        const icon = this.sleepTimerIconEl;
        const label = this.sleepTimerLabelEl;
        if (!button || !icon || !label || !button.isConnected) return;

        const active = this.plugin.isSleepTimerActive();
        const endOfFile = this.plugin.isSleepTimerEndOfFile();
        const remaining = this.plugin.getSleepTimerRemainingMs();

        let labelText = '';
        let tooltip = 'Set sleep timer';

        if (endOfFile) {
            labelText = 'End';
            tooltip = 'Sleep timer: stop after the current file';
        } else if (remaining !== null) {
            labelText = this.plugin.formatSleepTimerRemaining(remaining);
            const pauseAt = new Date(Date.now() + remaining).toLocaleTimeString([], {
                hour: '2-digit',
                minute: '2-digit'
            });
            tooltip = `Sleep timer: ${labelText} remaining (pauses at ${pauseAt})`;
        }

        button.toggleClass('is-active', active);
        button.toggleClass('is-ending', remaining !== null && remaining <= 60_000);
        button.ariaLabel = tooltip;

        const iconName = active ? 'moon-star' : 'moon';
        if (this.sleepTimerIconName !== iconName) {
            this.sleepTimerIconName = iconName;
            setIcon(icon, iconName);
        }

        if (label.textContent !== labelText) {
            label.setText(labelText);
        }
    }

    openSleepTimerMenu(evt?: MouseEvent) {
        const menu = new Menu();
        const presets = this.plugin.getSleepTimerPresets();
        const activeMinutes = this.plugin.getActiveSleepTimerMinutes();

        for (const minutes of presets) {
            menu.addItem(item => item
                .setTitle(this.plugin.formatSleepTimerPresetLabel(minutes))
                .setChecked(activeMinutes === minutes)
                .onClick(() => this.plugin.setSleepTimer(minutes)));
        }

        if (presets.length > 0) {
            menu.addSeparator();
        }

        menu.addItem(item => item
            .setTitle('End of current file')
            .setIcon('file-check')
            .setChecked(this.plugin.isSleepTimerEndOfFile())
            .onClick(() => this.plugin.setSleepTimerToEndOfFile()));

        menu.addItem(item => item
            .setTitle('Custom…')
            .setIcon('pencil')
            .onClick(() => new SleepTimerCustomModal(this.app, this.plugin).open()));

        if (this.plugin.isSleepTimerActive()) {
            menu.addSeparator();
            menu.addItem(item => item
                .setTitle('Turn off')
                .setIcon('x')
                .onClick(() => this.plugin.cancelSleepTimer()));
        }

        const anchor = this.sleepTimerButtonEl;
        if (anchor) {
            const rect = anchor.getBoundingClientRect();
            menu.showAtPosition({ x: rect.left, y: rect.bottom + 4 });
        } else if (evt) {
            menu.showAtMouseEvent(evt);
        } else {
            menu.showAtPosition({ x: 24, y: 80 });
        }
    }

    getDisplayNameParts(name: string): { title: string; extension: string } {
        const lastDotIndex = name.lastIndexOf(".");
        if (lastDotIndex <= 0 || lastDotIndex === name.length - 1) {
            return { title: name, extension: "" };
        }

        return {
            title: name.slice(0, lastDotIndex),
            extension: name.slice(lastDotIndex)
        };
    }

    refresh() {
        const container = this.contentEl;
        const storedScrollTop = this.plugin.data.queueScrollTop ?? this.savedScrollTop;

        // Save scroll position before emptying
        const oldList = container.querySelector<HTMLElement>(".cross-player-list");
        if (oldList) {
            const measuredScrollTop = oldList.scrollTop;
            if (measuredScrollTop > 0 || storedScrollTop === 0) {
                this.savedScrollTop = measuredScrollTop;
                this.plugin.data.queueScrollTop = measuredScrollTop;
            } else {
                this.savedScrollTop = storedScrollTop;
            }
        }

        container.empty();
        container.addClass('cross-player-list-view');

        // --- Header (Speed and Stats) ---
        const headerContainer = container.createDiv({ cls: "cross-player-header" });
        headerContainer.addClass('cross-player-header-layout');

        // Title Row with Sort Button
        const titleRow = headerContainer.createDiv({ cls: "cross-player-title-row" });
        titleRow.createEl("h4", { text: "Media Queue", cls: "cross-player-title", attr: { style: "margin: 0;" } });

        const sortBtn = titleRow.createDiv({ cls: "clickable-icon" });
        setIcon(sortBtn, "arrow-up-down");
        sortBtn.ariaLabel = "Sort Queue";
        sortBtn.onclick = (evt) => {
            const menu = new Menu();

            menu.addItem(item => item
                .setTitle("Name (A to Z)")
                .setIcon("sort-asc")
                .onClick(() => this.plugin.sortQueue('name', 'asc')));

            menu.addItem(item => item
                .setTitle("Name (Z to A)")
                .setIcon("sort-desc")
                .onClick(() => this.plugin.sortQueue('name', 'desc')));

            menu.addSeparator();

            menu.addItem(item => item
                .setTitle("Type (A to Z)")
                .setIcon("file")
                .onClick(() => this.plugin.sortQueue('type', 'asc')));

            menu.addItem(item => item
                .setTitle("Type (Z to A)")
                .setIcon("file")
                .onClick(() => this.plugin.sortQueue('type', 'desc')));

            menu.addSeparator();

            menu.addItem(item => item
                .setTitle("Size (Smallest)")
                .setIcon("chevrons-down")
                .onClick(() => this.plugin.sortQueue('size', 'asc')));

            menu.addItem(item => item
                .setTitle("Size (Largest)")
                .setIcon("chevrons-up")
                .onClick(() => this.plugin.sortQueue('size', 'desc')));

            menu.showAtMouseEvent(evt);
        };

        const refreshBtn = titleRow.createDiv({ cls: "clickable-icon" });
        setIcon(refreshBtn, "refresh-cw");
        refreshBtn.ariaLabel = "Refresh Data";
        refreshBtn.onclick = () => {
            void this.plugin.reloadSyncedDataIfChanged(true).then(() => {
                new Notice("Data reloaded.");
            });
        };

        const cleanBtn = titleRow.createDiv({ cls: "clickable-icon" });
        setIcon(cleanBtn, "trash-2");
        cleanBtn.ariaLabel = "Clean Consumed Media";
        cleanBtn.onclick = () => {
            new ConfirmCleanConsumedMediaModal(this.app, this.plugin).open();
        };

        const sleepBtn = titleRow.createDiv({ cls: "clickable-icon cross-player-sleep-timer" });
        const sleepIcon = sleepBtn.createSpan({ cls: "cross-player-sleep-timer-icon" });
        const sleepLabel = sleepBtn.createSpan({ cls: "cross-player-sleep-timer-label" });
        this.sleepTimerButtonEl = sleepBtn;
        this.sleepTimerIconEl = sleepIcon;
        this.sleepTimerLabelEl = sleepLabel;
        this.sleepTimerIconName = null;
        sleepBtn.ariaLabel = "Set sleep timer";
        sleepBtn.onclick = (evt) => {
            evt.stopPropagation();
            this.openSleepTimerMenu(evt);
        };
        this.updateSleepTimerDisplay();

        const speed = this.plugin.data.playbackSpeed || 1.0;
        const speedContainer = headerContainer.createDiv({ cls: "cross-player-speed-container" });
        const minusBtn = speedContainer.createDiv({ cls: "clickable-icon" });
        setIcon(minusBtn, "minus-circle");
        minusBtn.ariaLabel = "Decrease Speed";
        minusBtn.onclick = async () => {
            this.captureScrollPosition();
            if (this.plugin.mainView) {
                await this.plugin.mainView.changePlaybackSpeed(-0.1);
            } else {
                // Fallback if main view isn't open but we want to change default
                const newSpeed = Math.max(0.1, (this.plugin.data.playbackSpeed || 1.0) - 0.1);
                this.plugin.data.playbackSpeed = newSpeed;
                await this.plugin.saveData(false);
                this.updateSpeedDisplay();
            }
        };

        const speedEl = speedContainer.createDiv({ cls: "cross-player-speed-display" });
        speedEl.setText(`Speed: ${speed.toFixed(1)}x`);

        const plusBtn = speedContainer.createDiv({ cls: "clickable-icon" });
        setIcon(plusBtn, "plus-circle");
        plusBtn.ariaLabel = "Increase Speed";
        plusBtn.onclick = async () => {
            this.captureScrollPosition();
            if (this.plugin.mainView) {
                await this.plugin.mainView.changePlaybackSpeed(0.1);
            } else {
                const newSpeed = Math.min(10.0, (this.plugin.data.playbackSpeed || 1.0) + 0.1);
                this.plugin.data.playbackSpeed = newSpeed;
                await this.plugin.saveData(false);
                this.updateSpeedDisplay();
            }
        };

        const presets = this.plugin.getSpeedPresets();
        if (presets.length > 0) {
            // A fixed "Presets" button opens the speed list. The current speed
            // is shown only in the speed display next to it, so the control is
            // never repeated and always lists the presets.
            const presetBtn = speedContainer.createEl('button', { cls: 'cross-player-speed-presets' });
            presetBtn.type = 'button';
            presetBtn.ariaLabel = 'Speed presets';
            presetBtn.createSpan({ text: 'Presets' });
            const presetChevron = presetBtn.createSpan({ cls: 'cross-player-speed-presets-chevron' });
            setIcon(presetChevron, 'chevron-down');
            presetBtn.onclick = (evt) => {
                evt.stopPropagation();
                const currentSpeed = this.plugin.data.playbackSpeed || 1.0;
                const menu = new Menu();
                for (const preset of presets) {
                    menu.addItem(item => item
                        .setTitle(`${preset.toFixed(1)}x`)
                        .setChecked(Math.abs(currentSpeed - preset) < 0.05)
                        .onClick(() => {
                            void this.applyPresetSpeed(preset);
                        }));
                }
                menu.showAtMouseEvent(evt);
            };
        }

        // Stats Display
        const stats = this.plugin.getQueueStats();
        const adjustedDuration = stats.totalDuration / speed;

        // Dynamic Limit
        const limitBytes = this.plugin.dynamicStorageLimit;
        const limitGB = limitBytes > 0 ? limitBytes / (1024 * 1024 * 1024) : 10; // Default 10GB if waiting
        const sizeInGB = stats.totalSize / (1024 * 1024 * 1024);

        const statsContainer = headerContainer.createDiv({ cls: "cross-player-stats" });
        const etcText = `ETC: ${this.plugin.formatDuration(adjustedDuration)}`;
        statsContainer.createSpan({ text: etcText, cls: 'cross-player-etc' });

        statsContainer.createSpan({ text: " • " });

        const sizeSpan = statsContainer.createSpan({ text: `Size: ${sizeInGB.toFixed(2)} GB / ${limitGB.toFixed(1)} GB`, cls: 'cross-player-size' });
        sizeSpan.toggleClass('is-over-limit', sizeInGB > limitGB);

        // --- List (Scrollable) ---
        const list = container.createDiv({ cls: "cross-player-list cross-player-list-scroll" });

        // Save scroll position on scroll
        list.addEventListener('scroll', () => {
            this.savedScrollTop = list.scrollTop;
            this.plugin.data.queueScrollTop = this.savedScrollTop;
        });

        // list.style.minHeight = "0"; // Firefox fix for flex overflow

        this.plugin.data.queue.forEach((item) => {
            const itemEl = list.createDiv({ cls: "cross-player-item" });
            itemEl.dataset.id = item.id;

            // Check if item is currently playing (status 'playing' OR it is the active item in main view)
            // This prevents the "selection" color from disappearing when status changes to 'completed' at 95%
            const isPlaying = item.status === 'playing'
                || (!!this.plugin.mainView?.currentItem
                    && (this.plugin.mainView.currentItem.id === item.id
                        || this.plugin.mainView.currentItem.path === item.path));

            if (isPlaying) {
                itemEl.addClass('is-playing');
            }

            // Progress Highlight
            const progressEl = itemEl.createDiv({ cls: "cross-player-item-progress" });
            if (this.plugin.data.settings.showProgressColor && item.duration > 0 && (item.position > 0 || item.status === 'completed')) {
                const pct = item.status === 'completed' ? 100 : Math.min(100, (item.position / item.duration) * 100);
                progressEl.setCssProps({ width: `${pct}%` });
            } else {
                progressEl.setCssProps({ width: "0%" });
            }

            // Status Icon
            const statusIcon = itemEl.createDiv({ cls: "cross-player-status-icon" });
            if (item.status === 'completed') setIcon(statusIcon, "check-circle");
            else if (item.status === 'playing') setIcon(statusIcon, "play-circle");
            else setIcon(statusIcon, "circle");
            statusIcon.addClass('cross-player-status-icon-compact');

            // Type Icon
            if (this.plugin.data.settings.showMediaIndicator) {
                const typeIcon = itemEl.createDiv({ cls: "cross-player-type-icon" });
                const ext = item.path.split('.').pop()?.toLowerCase();
                const isAudio = AUDIO_EXTENSIONS.includes(ext || '');
                setIcon(typeIcon, isAudio ? "headphones" : "film");
                typeIcon.addClass('cross-player-type-icon-muted');
            }
            // typeIcon.style.fontSize = "0.8em"; // Icon size is usually handled by setIcon/svg, might need scaling if too big, but default is usually fine for rows.
            // setIcon produces an svg. Obsidian icons are standard size.
            // Let's make it slightly smaller to be subtle? Or just normal.
            // "small visual distinction" -> maybe opacity or color or size.
            // Let's stick to color text-muted and maybe scale if needed, but standard icon size (usually 16x16 or 24x24) is fine.
            // Actually, Obsidian setIcon usually fills the container. 
            // Let's set a fixed width/height for the container to control size if needed, but usually it's fine.
            // I'll just add the element.

            // Name
            const nameEl = itemEl.createDiv({ cls: "cross-player-name" });
            nameEl.title = item.path;
            if (this.plugin.data.settings.wrapQueueText) {
                nameEl.addClass("is-wrapped");
            }

            const { title, extension } = this.getDisplayNameParts(item.name);
            nameEl.createSpan({ text: title, cls: "cross-player-name-title" });
            if (extension) {
                nameEl.createSpan({ text: extension, cls: "cross-player-name-extension" });
            }

            nameEl.addEventListener("click", (e) => {
                e.stopPropagation();
                // Always auto-play when user clicks
                void this.plugin.playMedia(item, true);
            });

            // Context Menu
            itemEl.addEventListener("contextmenu", (event) => {
                // Prevent default context menu
                event.preventDefault();
                // Stop propagation so it doesn't trigger the click handler (which plays the media)
                event.stopPropagation();

                const menu = new Menu();

                menu.addItem((menuItem) =>
                    menuItem
                        .setTitle("Delete Media")
                        .setIcon("trash")
                        .onClick(() => {
                            this.captureScrollPosition();
                            void this.plugin.deleteMediaItem(item);
                        })
                );

                menu.addItem((menuItem) =>
                    menuItem
                        .setTitle("Set as Unread")
                        .setIcon("undo")
                        .onClick(() => {
                            this.captureScrollPosition();
                            void this.plugin.setMediaItemAsUnread(item);
                        })
                );

                menu.showAtPosition({ x: event.clientX, y: event.clientY });
            });

            // Controls
            const controls = itemEl.createDiv({ cls: "cross-player-controls cross-player-controls-compact" });

            // Drag Handle
            const handle = controls.createDiv({ cls: "clickable-icon sortable-handle" });
            setIcon(handle, "grip-horizontal");
        });

        Sortable.create(list, {
            animation: 150,
            handle: '.sortable-handle',
            ghostClass: 'sortable-ghost',
            // Disable forceFallback to use native DnD (fixes mobile offset issues)
            forceFallback: false,
            delay: 100, // Short delay to prevent accidental scrolling interference
            delayOnTouchOnly: true,
            touchStartThreshold: 5,
            onSort: (evt) => {
                if (evt.oldIndex !== undefined && evt.newIndex !== undefined) {
                    // We don't want to trigger a full refresh immediately because Sortable has already moved the DOM element.
                    // But we DO want to save the new order.
                    // The issue is that saveData() calls refresh().
                    // We can optimize this by updating the data without calling refresh(), or just let it refresh.
                    // Let's just let it refresh for now to ensure consistency.
                    void this.plugin.reorderItem(evt.oldIndex, evt.newIndex);
                }
            }
        });

        // --- Download Area (Collapsible, Bottom) ---
        // Create container for download area
        const downloadContainer = container.createDiv({ cls: 'cross-player-download-container' });

        this.updateDownloadProgress(downloadContainer);

        const scrollTopToRestore = this.plugin.data.queueScrollTop ?? this.savedScrollTop;
        if (scrollTopToRestore > 0) {
            list.scrollTop = scrollTopToRestore;
            window.requestAnimationFrame(() => {
                list.scrollTop = scrollTopToRestore;
            });
        }
    }

    updateStats() {
        const statsContainer = this.contentEl.querySelector(".cross-player-stats");
        if (!statsContainer) return;

        const speed = this.plugin.data.playbackSpeed || 1.0;
        const stats = this.plugin.getQueueStats();
        const adjustedDuration = stats.totalDuration / speed;

        const limitBytes = this.plugin.dynamicStorageLimit;
        const limitGB = limitBytes > 0 ? limitBytes / (1024 * 1024 * 1024) : 10;
        const sizeInGB = stats.totalSize / (1024 * 1024 * 1024);

        statsContainer.empty();

        const etcText = `ETC: ${this.plugin.formatDuration(adjustedDuration)}`;
        statsContainer.createSpan({ text: etcText });

        statsContainer.createSpan({ text: " • " });

        const sizeSpan = statsContainer.createSpan({ text: `Size: ${sizeInGB.toFixed(2)} GB / ${limitGB.toFixed(1)} GB` });
        sizeSpan.toggleClass('is-over-limit', sizeInGB > limitGB);
    }

    updateItemProgress(id: string, percentage: number) {
        const itemEl = this.contentEl.querySelector<HTMLElement>(`.cross-player-item[data-id="${id}"]`);
        if (itemEl) {
            const progressEl = itemEl.querySelector<HTMLElement>(".cross-player-item-progress");
            if (progressEl) {
                if (!this.plugin.data.settings.showProgressColor) {
                    progressEl.setCssProps({ width: "0%" });
                    return;
                }
                const pct = Math.min(100, Math.max(0, percentage));
                progressEl.setCssProps({ width: `${pct}%` });
            }
        }
    }

    updateDownloadProgress(parentContainer?: HTMLElement) {
        // Called for every yt-dlp output line. Render at most once per frame
        // and update existing nodes in place: rebuilding the whole panel made
        // the queue jump and the scrollbar flicker while downloads ran.
        if (parentContainer) {
            if (this.downloadRenderFrame !== null) {
                window.cancelAnimationFrame(this.downloadRenderFrame);
                this.downloadRenderFrame = null;
            }
            this.renderDownloadProgress(parentContainer);
            return;
        }

        if (this.downloadRenderFrame !== null) return;
        this.downloadRenderFrame = window.requestAnimationFrame(() => {
            this.downloadRenderFrame = null;
            const container = this.contentEl.querySelector<HTMLElement>('.cross-player-download-container');
            if (!container) return;
            this.renderDownloadProgress(container);
        });
    }

    private ensureDownloadSection(container: HTMLElement) {
        if (this.downloadSectionEl && this.downloadSectionEl.parentElement === container) {
            return;
        }

        container.empty();
        this.downloadRows.clear();

        const section = container.createDiv({ cls: 'cross-player-download-section' });

        const header = section.createDiv({ cls: 'cross-player-download-header' });
        header.ariaLabel = 'Toggle downloads';
        const label = header.createDiv({ cls: 'cross-player-download-header-label' });
        const headerIcon = label.createSpan({ cls: 'cross-player-download-header-icon' });
        setIcon(headerIcon, 'download');
        this.downloadTitleEl = label.createSpan({ cls: 'cross-player-download-header-text' });
        this.downloadChevronEl = header.createDiv({ cls: 'clickable-icon cross-player-download-chevron' });
        setIcon(this.downloadChevronEl, 'chevron-down');

        const content = section.createDiv({ cls: 'cross-player-download-content' });
        const summary = content.createDiv({ cls: 'cross-player-download-summary' });
        const summaryRow = summary.createDiv({ cls: 'cross-player-download-summary-row' });
        this.downloadSummaryEl = summaryRow.createSpan({ cls: 'cross-player-download-summary-text' });
        this.downloadSummaryPercentEl = summaryRow.createSpan({ cls: 'cross-player-download-summary-percent' });
        const summaryTrack = summary.createDiv({ cls: 'cross-player-download-bar' });
        this.downloadSummaryFillEl = summaryTrack.createDiv({ cls: 'cross-player-download-bar-fill' });

        this.downloadListEl = content.createDiv({ cls: 'cross-player-download-list' });

        header.onclick = () => {
            container.dataset.collapsed = container.dataset.collapsed === 'true' ? 'false' : 'true';
            this.applyDownloadCollapsedState(container);
        };

        this.downloadSectionEl = section;
        this.downloadContentEl = content;
        if (container.dataset.collapsed === undefined) {
            container.dataset.collapsed = 'false';
        }
        this.applyDownloadCollapsedState(container);
    }

    private applyDownloadCollapsedState(container: HTMLElement) {
        const collapsed = container.dataset.collapsed === 'true';
        this.downloadContentEl?.toggleClass('is-collapsed', collapsed);
        if (this.downloadChevronEl) {
            setIcon(this.downloadChevronEl, collapsed ? 'chevron-up' : 'chevron-down');
        }
    }

    private clearDownloadSection(container: HTMLElement) {
        this.downloadSectionEl?.remove();
        this.downloadSectionEl = null;
        this.downloadContentEl = null;
        this.downloadListEl = null;
        this.downloadTitleEl = null;
        this.downloadSummaryEl = null;
        this.downloadSummaryPercentEl = null;
        this.downloadSummaryFillEl = null;
        this.downloadChevronEl = null;
        this.downloadRows.clear();
        container.addClass('is-hidden');
    }

    private renderDownloadProgress(container: HTMLElement) {
        const downloads = this.plugin.activeDownloads;
        if (downloads.length === 0) {
            this.clearDownloadSection(container);
            return;
        }

        container.removeClass('is-hidden');
        this.ensureDownloadSection(container);
        if (!this.downloadListEl) return;

        const total = downloads.length;
        const completed = downloads.filter(download => download.status === 'completed').length;
        const running = downloads.filter(download =>
            download.status === 'downloading' || download.status === 'converting'
        ).length;
        const aggregate = this.plugin.getAggregateDownloadProgress();

        if (this.downloadTitleEl) {
            this.downloadTitleEl.setText(`Downloads · ${total}`);
        }
        if (this.downloadSummaryEl) {
            this.downloadSummaryEl.setText(
                completed === total
                    ? 'Finishing up…'
                    : running > 0
                        ? `Downloading ${running} of ${total}`
                        : `${completed} of ${total} complete`
            );
        }
        if (this.downloadSummaryPercentEl) {
            this.downloadSummaryPercentEl.setText(`${Math.round(aggregate)}%`);
        }
        this.downloadSummaryFillEl?.setCssProps({ width: `${aggregate}%` });

        const seen = new Set<string>();
        for (const download of downloads) {
            seen.add(download.id);
            let row: DownloadRowRefs | null | undefined = this.downloadRows.get(download.id);
            if (!row) {
                row = this.createDownloadRow();
                if (!row) return;
                this.downloadRows.set(download.id, row);
            }
            this.updateDownloadRow(row, download);
        }

        for (const [id, row] of this.downloadRows) {
            if (!seen.has(id)) {
                row.root.remove();
                this.downloadRows.delete(id);
            }
        }
    }

    private createDownloadRow(): DownloadRowRefs | null {
        const list = this.downloadListEl;
        if (!list) return null;

        const root = list.createDiv({ cls: 'cross-player-download-item' });
        const top = root.createDiv({ cls: 'cross-player-download-item-top' });
        const nameEl = top.createSpan({ cls: 'cross-player-download-item-name' });
        const percentEl = top.createSpan({ cls: 'cross-player-download-item-percent' });
        const track = root.createDiv({ cls: 'cross-player-download-bar cross-player-download-item-bar' });
        const fillEl = track.createDiv({ cls: 'cross-player-download-bar-fill' });
        const bottom = root.createDiv({ cls: 'cross-player-download-item-bottom' });
        const metaEl = bottom.createSpan({ cls: 'cross-player-download-item-meta' });
        const actionsEl = bottom.createDiv({ cls: 'cross-player-download-item-actions' });

        return { root, nameEl, percentEl, fillEl, metaEl, actionsEl, status: '' };
    }

    private updateDownloadRow(row: DownloadRowRefs, download: ActiveDownload) {
        if (row.nameEl.textContent !== download.name) {
            row.nameEl.setText(download.name);
            row.nameEl.title = download.name;
        }

        const value = this.plugin.getDownloadProgressValue(download);
        row.fillEl.setCssProps({ width: `${value}%` });

        const percentText = `${Math.round(value)}%`;
        let metaText = '';
        if (download.status === 'downloading') {
            const speed = download.speed && download.speed !== '0' && download.speed !== '?' ? download.speed : '';
            const eta = download.eta && download.eta !== '?' ? download.eta : '';
            metaText = speed || eta
                ? [speed, eta ? `ETA ${eta}` : ''].filter(Boolean).join(' · ')
                : 'Starting…';
        } else if (download.status === 'converting') {
            metaText = 'Processing media…';
        } else if (download.status === 'paused') {
            metaText = 'Paused';
        } else if (download.status === 'completed') {
            metaText = 'Completed';
        } else {
            metaText = download.error || 'Download failed';
        }

        if (row.percentEl.textContent !== percentText) {
            row.percentEl.setText(percentText);
        }
        if (row.metaEl.textContent !== metaText) {
            row.metaEl.setText(metaText);
        }

        row.root.toggleClass('is-error', download.status === 'error');
        row.root.toggleClass('is-paused', download.status === 'paused');
        row.root.toggleClass('is-completed', download.status === 'completed');

        if (row.status !== download.status) {
            row.status = download.status;
            this.buildDownloadActions(row, download);
        }
    }

    private buildDownloadActions(row: DownloadRowRefs, download: ActiveDownload) {
        row.actionsEl.empty();

        const addAction = (icon: string, label: string, onClick: () => void) => {
            const button = row.actionsEl.createDiv({ cls: 'clickable-icon cross-player-download-action' });
            setIcon(button, icon);
            button.ariaLabel = label;
            button.onclick = (event) => {
                event.stopPropagation();
                onClick();
            };
        };

        if (download.status === 'downloading') {
            addAction('pause', 'Pause download', () => this.plugin.pauseDownload(download.id));
        } else if (download.status === 'paused') {
            addAction('play', 'Resume download', () => this.plugin.resumeDownload(download.id));
        } else if (download.status === 'error') {
            addAction('rotate-ccw', 'Retry download', () => this.plugin.retryDownload(download.id));
        }

        if (download.status !== 'completed') {
            addAction('x', 'Cancel download', () => this.plugin.cancelDownload(download.id));
        }
    }
    private async applyPresetSpeed(preset: number) {
        if (!isFinite(preset)) return;
        this.captureScrollPosition();
        const clamped = Math.min(10, Math.max(0.1, preset));
        if (this.plugin.mainView) {
            await this.plugin.mainView.setPlaybackSpeed(clamped);
        } else {
            this.plugin.data.playbackSpeed = clamped;
            await this.plugin.saveData(false);
            this.updateSpeedDisplay();
        }
    }

    updateSpeedDisplay() {
        const speedEl = this.contentEl.querySelector<HTMLElement>(".cross-player-speed-display");
        if (speedEl) {
            const speed = this.plugin.data.playbackSpeed || 1.0;
            speedEl.setText(`Speed: ${speed.toFixed(1)}x`);
            this.updateStatsDisplay();
        }
    }

}

class CrossPlayerMainView extends ItemView {
    plugin: CrossPlayerPlugin;
    videoEl: HTMLVideoElement;
    videoWrapperEl: HTMLDivElement; // Added wrapper property
    overlayEl: HTMLElement | null = null;
    overlayProgressEl: HTMLInputElement | null = null;
    overlayProgressWrapEl: HTMLElement | null = null;
    overlayCurrentTimeEl: HTMLElement | null = null;
    overlayDurationEl: HTMLElement | null = null;
    overlayFullscreenBtn: HTMLElement | null = null;
    audioPlaceholderEl: HTMLElement | null = null;
    currentItem: MediaItem | null = null;
    lastEtcUpdate: number = 0;
    lastProgressUpdate: number = 0;
    audioContext: AudioContext | null = null;
    mediaSourceNode: MediaElementAudioSourceNode | null = null;
    gainNode: GainNode | null = null;
    compressorNode: DynamicsCompressorNode | null = null;
    mobileOverlayHideTimeout: number | null = null;
    activeMediaSrc: string | null = null;
    lastPositionPersist: number = 0;

    constructor(leaf: WorkspaceLeaf, plugin: CrossPlayerPlugin) {
        super(leaf);
        this.plugin = plugin;
    }

    getOverlayProgressBottomOffset(): string {
        if (activeDocument.fullscreenElement) {
            return "18px";
        }

        if (Platform.isTablet) {
            return "18px";
        }

        if (Platform.isMobile) {
            return "max(56px, calc(env(safe-area-inset-bottom, 0px) + 12px))";
        }

        return "18px";
    }

    getViewType() {
        return VIEW_TYPE_CROSS_PLAYER_MAIN;
    }

    getDisplayText() {
        return this.currentItem ? this.currentItem.name : "Cross Player";
    }

    getIcon() {
        return "play";
    }

    setViewTitle(title: string) {
        const viewWithTitles = this.leaf.view as ItemView & {
            headerTitleEl?: { setText(text: string): void };
            titleEl?: { setText(text: string): void };
        };
        if (viewWithTitles.headerTitleEl) {
            viewWithTitles.headerTitleEl.setText(title);
        } else if (viewWithTitles.titleEl) {
            viewWithTitles.titleEl.setText(title);
        }
    }

    isCurrentPlaybackSource() {
        if (!this.videoEl || !this.currentItem || !this.activeMediaSrc) return false;
        const currentSrc = this.videoEl.currentSrc || this.videoEl.src;
        return currentSrc === this.activeMediaSrc;
    }

    isActivelyPlayingLocally() {
        return !!this.videoEl && this.isCurrentPlaybackSource() && !this.videoEl.paused && !this.videoEl.ended;
    }

    async syncCurrentItemDuration() {
        if (!this.videoEl || !this.currentItem || !isFinite(this.videoEl.duration) || this.videoEl.duration <= 0) {
            return;
        }

        const actualDuration = this.videoEl.duration;
        if (Math.abs((this.currentItem.duration || 0) - actualDuration) <= 1) {
            return;
        }

        this.currentItem.duration = actualDuration;
        await this.plugin.saveData(false);

        if (this.plugin.listView) {
            this.plugin.listView.updateStats();
        }
    }

    async persistCurrentPlaybackPosition(force: boolean = false): Promise<boolean> {
        if (!this.videoEl || !this.currentItem || !this.isCurrentPlaybackSource() || !isFinite(this.videoEl.currentTime)) {
            return false;
        }

        // Do not persist the temporary 0:00 position while a new source is
        // still loading or seeking to its resume point. Otherwise a pause/
        // timeupdate during startup can overwrite valid synced progress.
        if (this.videoEl.readyState < 1 || this.videoEl.seeking) {
            return false;
        }

        return this.plugin.updatePosition(this.currentItem.id, this.videoEl.currentTime, force, this.currentItem.path);
    }

    async syncCompletionStatusFromPlayback() {
        if (
            !this.videoEl ||
            !this.currentItem ||
            !this.isCurrentPlaybackSource() ||
            this.currentItem.status === 'completed' ||
            !isFinite(this.videoEl.duration) ||
            this.videoEl.duration <= 0
        ) {
            return;
        }

        const progress = this.videoEl.currentTime / this.videoEl.duration;
        if (progress > 0.95) {
            await this.plugin.updateStatus(this.currentItem.id, 'completed', this.currentItem.path);
        }
    }

    async persistPlaybackSnapshotOnClose() {
        if (!this.currentItem) return;

        const queueItem = this.plugin.data.queue.find(item => item.id === this.currentItem?.id)
            || this.plugin.data.queue.find(item => item.path === this.currentItem?.path);
        if (!queueItem) return;

        const hasLoadedSource = !!this.videoEl
            && this.videoEl.readyState >= 1
            && !this.videoEl.seeking
            && isFinite(this.videoEl.currentTime);

        const currentTime = hasLoadedSource && this.videoEl
            ? this.videoEl.currentTime
            : (queueItem.position || 0);
        const duration = hasLoadedSource && this.videoEl
            && isFinite(this.videoEl.duration)
            && this.videoEl.duration > 0
            ? this.videoEl.duration
            : (queueItem.duration || 0);

        queueItem.position = currentTime;
        this.currentItem.position = currentTime;
        this.plugin.markPlaybackStateChanged(queueItem);

        if (duration > 0 && Math.abs((queueItem.duration || 0) - duration) > 1) {
            queueItem.duration = duration;
        }
        this.currentItem.duration = queueItem.duration;

        const progress = duration > 0 ? currentTime / duration : 0;
        if (progress > 0.95) {
            queueItem.status = 'completed';
            queueItem.finished = true;
            this.plugin.recordConsumption(queueItem);
            this.currentItem.status = 'completed';
            this.currentItem.finished = true;
            this.plugin.markPlaybackStateChanged(queueItem);
        } else if (queueItem.status === 'playing') {
            queueItem.status = queueItem.finished ? 'completed' : 'pending';
            this.currentItem.status = queueItem.status;
            this.plugin.markPlaybackStateChanged(queueItem);
        }

        await this.plugin.saveData();
    }

    handleSyncedDataReload() {
        if (!this.currentItem) return;

        const syncedItem = this.plugin.data.queue.find(item => item.id === this.currentItem?.id)
            || this.plugin.data.queue.find(item => item.path === this.currentItem?.path);
        if (!syncedItem) {
            // A peer confirmed this item deleted while we were not looking.
            this.clearCurrentMedia();
            return;
        }

        const isActivelyPlayingLocally = !!this.videoEl && this.isCurrentPlaybackSource() && !this.videoEl.paused && !this.videoEl.ended;
        this.currentItem = syncedItem;

        // When this device is not actively playing, trust the synced position.
        if (this.videoEl && !isActivelyPlayingLocally && isFinite(this.videoEl.duration) && this.videoEl.duration > 0) {
            const targetPosition = Math.max(0, Math.min(this.videoEl.duration, syncedItem.position || 0));
            if (Math.abs(this.videoEl.currentTime - targetPosition) > 1) {
                this.videoEl.currentTime = targetPosition;
            }
        }

        this.updateOverlayProgress();
        if (this.plugin.listView) {
            this.plugin.listView.updateStats();
        }
    }

    async onOpen() {
        this.plugin.mainView = this;
        const container = this.contentEl;
        container.empty();
        container.addClass("cross-player-main-view");
        // Make the view focusable so it can receive keyboard events
        container.tabIndex = 0;
        container.addClass('cross-player-no-outline');

        // Keyboard shortcuts handler.
        // Registered on the document in the capture phase so it runs before
        // the browser's native video controls. Without that, the native
        // controls also seek on ArrowLeft/ArrowRight (by a duration-based step
        // in Chromium), which made the jump larger than the configured seconds
        // in long files.
        const keyDoc = container.ownerDocument;
        this.registerDomEvent(keyDoc, 'keydown', (e: KeyboardEvent) => {
            if (!this.videoEl || !this.currentItem) return;
            if (!this.containerEl.isShown()) return;

            // Ignore if user is typing in an input (unlikely here but good practice)
            const targetEl = e.target as HTMLElement | null;
            if (targetEl?.closest?.('input, textarea, select, [contenteditable="true"], .cm-editor')) return;

            // Only react while the player pane is the active context: focus is
            // inside the player, or the player leaf is active and nothing else
            // has taken focus.
            const activeEl = keyDoc.activeElement as HTMLElement | null;
            const focusInPlayer = !!activeEl && this.containerEl.contains(activeEl);
            const playerLeafActive = this.app.workspace.activeLeaf === this.leaf;
            if (!focusInPlayer && !playerLeafActive) return;

            const { seekSecondsForward, seekSecondsBackward } = this.plugin.data.settings;

            switch (e.key) {
                case ' ':
                case 'Spacebar':
                    // Let the native controls toggle playback when the video
                    // element itself has focus, otherwise we would toggle twice.
                    if (activeEl === this.videoEl) return;
                    e.preventDefault();
                    if (this.videoEl.paused) {
                        void this.videoEl.play();
                    } else {
                        this.videoEl.pause();
                    }
                    break;
                case 'ArrowRight':
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    this.seek(seekSecondsForward);
                    break;
                case 'ArrowLeft':
                    e.preventDefault();
                    e.stopPropagation();
                    e.stopImmediatePropagation();
                    this.seek(-seekSecondsBackward);
                    break;
            }
        }, { capture: true });

        // Wrapper for video and overlay to manage events cleanly
        this.videoWrapperEl = container.createDiv({ cls: 'cross-player-video-wrapper' });

        this.videoEl = this.videoWrapperEl.createEl("video");
        this.videoEl.controls = !this.shouldUseTouchOverlay();
        this.videoEl.addClass('cross-player-media-element');

        this.registerDomEvent(activeDocument, 'fullscreenchange', () => {
            window.setTimeout(() => {
                this.refreshMobileOverlay();
                if (this.overlayProgressWrapEl) {
                    this.overlayProgressWrapEl.setCssProps({ bottom: this.getOverlayProgressBottomOffset() });
                }
            }, 50);
        });

        this.showIdlePlaceholder();
        this.refreshMobileOverlay();

        this.videoEl.onended = async () => {
            if (this.currentItem && this.isCurrentPlaybackSource()) {
                await this.persistCurrentPlaybackPosition(true);
                await this.syncCompletionStatusFromPlayback();

                // If onended fires, it's definitely completed
                if (this.currentItem.status !== 'completed') {
                    await this.plugin.updateStatus(this.currentItem.id, 'completed', this.currentItem.path);
                }

                // End-of-file sleep timers suppress the normal autoplay-next
                // behavior, so playback does not continue while the user sleeps.
                const stoppedBySleepTimer = this.plugin.handleSleepTimerFileEnded();

                // Check autoplay regardless of whether it was already marked completed
                if (!stoppedBySleepTimer && this.plugin.data.settings.autoplayNext) {
                    void this.plugin.playNextUnread();
                }
            }

            void this.plugin.flushDeferredMetadataHydration();
        };

        this.videoEl.ontimeupdate = async () => {
            if (this.currentItem && this.isCurrentPlaybackSource()) {
                // Check the wall-clock deadline on every media tick as a
                // fallback for backgrounded mobile WebViews that throttle
                // JS timers while audio keeps playing.
                this.plugin.checkSleepTimerDeadline();

                // Throttled ETC update in List View
                const now = Date.now();
                // Update every 5 seconds (5000ms) to reflect progress in ETC without spamming updates
                if (now - this.lastEtcUpdate > 5000) {
                    this.lastEtcUpdate = now;
                    if (this.plugin.listView) {
                        this.plugin.listView.updateStats();
                    }
                }

                if (now - this.lastPositionPersist > 5000) {
                    const saved = await this.persistCurrentPlaybackPosition();
                    // Only advance the throttle when a save actually happened.
                    // Previously the timer advanced even on no-op (<1s delta),
                    // stretching the Android kill loss window to ~10s.
                    if (saved) {
                        this.lastPositionPersist = now;
                    }
                }

                // Throttled Progress Bar update (every 1s)
                if (now - this.lastProgressUpdate > 1000) {
                    this.lastProgressUpdate = now;
                    if (this.plugin.listView && this.plugin.data.settings.showProgressColor && this.videoEl.duration > 0) {
                        const pct = (this.videoEl.currentTime / this.videoEl.duration) * 100;
                        this.plugin.listView.updateItemProgress(this.currentItem.id, pct);
                    }
                }

                this.updateOverlayProgress();

                // Mark as completed if > 95% watched
                await this.syncCompletionStatusFromPlayback();
            }
        };

        this.videoEl.onpause = async () => {
            if (this.currentItem && this.isCurrentPlaybackSource()) {
                await this.persistCurrentPlaybackPosition(true);
            }
            void this.plugin.flushDeferredMetadataHydration();
            this.updateOverlayProgress();
        };
    }

    async onClose() {
        if (this.videoEl) {
            this.videoEl.pause();
            await this.persistPlaybackSnapshotOnClose();
            this.videoEl.removeAttribute('src');
            this.videoEl.load();
        }

        this.activeMediaSrc = null;
        this.currentItem = null;
        this.lastPositionPersist = 0;
        if (this.plugin.mainView === this) {
            this.plugin.mainView = null;
        }
        this.contentEl.empty();
    }

    refreshMobileOverlay() {
        const container = this.videoWrapperEl || this.contentEl;
        const shouldShow = this.shouldUseTouchOverlay();

        if (!shouldShow) {
            if (this.overlayEl) {
                this.overlayEl.remove();
                this.overlayEl = null;
            }
            this.overlayProgressEl = null;
            this.overlayProgressWrapEl = null;
            if (this.videoEl) {
                this.videoEl.controls = true;
            }
            return;
        }

        if (this.videoEl) {
            this.videoEl.controls = false;
        }

        if (!this.overlayEl || !container.contains(this.overlayEl)) {
            if (this.overlayEl) {
                this.overlayEl.remove();
            }
            this.createMobileOverlay(container);
        }
    }

    createMobileOverlay(container: HTMLElement) {
        const overlay = container.createDiv({ cls: 'cross-player-overlay' });
        this.overlayEl = overlay;
        overlay.addClass('cross-player-mobile-overlay');

        let suppressControlTapUntil = 0;

        const setOverlayVisibility = (visible: boolean) => {
            if (visible) {
                overlay.addClass('is-visible');
            } else {
                overlay.removeClass('is-visible');
            }
        };

        const shouldSuppressControlAction = (event?: Event) => {
            if (Date.now() < suppressControlTapUntil) {
                event?.preventDefault();
                event?.stopPropagation();
                return true;
            }
            return false;
        };

        const showOverlay = () => {
            setOverlayVisibility(true);
            this.updateOverlayProgress();

            if (this.mobileOverlayHideTimeout !== null) {
                window.clearTimeout(this.mobileOverlayHideTimeout);
            }

            this.mobileOverlayHideTimeout = window.setTimeout(() => {
                setOverlayVisibility(false);
                this.mobileOverlayHideTimeout = null;
            }, 3000);
        };

        const hideOverlay = () => {
            setOverlayVisibility(false);
            if (this.mobileOverlayHideTimeout !== null) {
                window.clearTimeout(this.mobileOverlayHideTimeout);
                this.mobileOverlayHideTimeout = null;
            }
        };

        let pointerStartTime = 0;
        let pointerStartX = 0;
        let pointerStartY = 0;
        let pointerMoved = false;

        const isOverlayVisible = () => overlay.hasClass('is-visible');

        const isProgressWrapInteractive = () => {
            const progressWrapEl = this.overlayProgressWrapEl;
            return Boolean(
                progressWrapEl &&
                isOverlayVisible() &&
                overlay.hasClass('is-visible')
            );
        };

        const isOverlayControlTarget = (target: Element | null) => {
            if (!target || !isOverlayVisible()) return false;

            if (target.closest('.cross-player-big-btn')) {
                return true;
            }

            if (!isProgressWrapInteractive()) {
                return false;
            }

            return Boolean(
                target.closest('.cross-player-overlay-progress') ||
                target.closest('.cross-player-overlay-progress-wrap')
            );
        };

        const handlePlayerTap = (target: Element | null, event: Event) => {
            const tapTogglesPlayback = this.plugin.data.settings.pauseOnMobileTap;

            if (!isOverlayVisible()) {
                event.preventDefault();
                event.stopPropagation();
                suppressControlTapUntil = Date.now() + 400;
                if (tapTogglesPlayback) {
                    // Tap on the picture toggles playback, exactly like the
                    // play/pause button: pausing and resuming both work.
                    if (this.videoEl.paused) {
                        void this.videoEl.play();
                    } else {
                        this.videoEl.pause();
                    }
                }
                showOverlay();
                return;
            }

            if (isOverlayControlTarget(target)) {
                return;
            }

            event.preventDefault();
            event.stopPropagation();

            // Controls already showing: a tap on a paused video resumes it
            // instead of only hiding the controls. Keep them up briefly so the
            // new play state is visible.
            if (tapTogglesPlayback && this.videoEl.paused) {
                void this.videoEl.play();
                showOverlay();
                return;
            }

            hideOverlay();
        };

        const onPointerDown = (e: PointerEvent) => {
            if (!e.isPrimary) return;
            pointerStartTime = Date.now();
            pointerStartX = e.clientX;
            pointerStartY = e.clientY;
            pointerMoved = false;
        };

        const onPointerMove = (e: PointerEvent) => {
            if (!e.isPrimary) return;
            if (Math.abs(e.clientX - pointerStartX) > 10 || Math.abs(e.clientY - pointerStartY) > 10) {
                pointerMoved = true;
            }
        };

        const onPointerUp = (e: PointerEvent) => {
            if (!e.isPrimary || pointerMoved) return;
            if (Date.now() - pointerStartTime > 500) return;
            handlePlayerTap(e.target instanceof Element ? e.target : null, e);
        };

        const onPointerCancel = () => {
            pointerMoved = true;
        };

        container.addEventListener('pointerdown', onPointerDown);
        container.addEventListener('pointermove', onPointerMove);
        container.addEventListener('pointerup', onPointerUp);
        container.addEventListener('pointercancel', onPointerCancel);

        if (this.videoEl) {
            this.videoEl.onclick = null;
        }

        const progressWrap = overlay.createDiv({ cls: 'cross-player-overlay-progress-wrap' });
        this.overlayProgressWrapEl = progressWrap;
        progressWrap.setCssProps({ bottom: this.getOverlayProgressBottomOffset() });

        const currentTimeEl = progressWrap.createSpan({ text: "0:00", cls: 'cross-player-overlay-time cross-player-overlay-time-current' });
        this.overlayCurrentTimeEl = currentTimeEl;

        const progressBarShell = progressWrap.createDiv({ cls: 'cross-player-overlay-progress-shell' });

        const progressBar = progressBarShell.createEl('input', {
            type: 'range',
            cls: 'cross-player-overlay-progress'
        });
        progressBar.min = '0';
        progressBar.max = '1000';
        progressBar.step = '1';
        progressBar.value = '0';
        this.overlayProgressEl = progressBar;

        const durationEl = progressWrap.createSpan({ text: "0:00", cls: 'cross-player-overlay-time cross-player-overlay-time-duration' });
        this.overlayDurationEl = durationEl;

        const progressFullscreenBtn = progressWrap.createDiv({ cls: 'cross-player-big-btn' });
        progressFullscreenBtn.addClass('cross-player-overlay-mini-btn');
        setIcon(progressFullscreenBtn, activeDocument.fullscreenElement ? "minimize" : "maximize");
        this.styleBigButton(progressFullscreenBtn);
        this.overlayFullscreenBtn = progressFullscreenBtn;
        progressFullscreenBtn.onclick = (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            this.toggleFullscreen();
            window.setTimeout(() => {
                if (this.overlayFullscreenBtn) {
                    setIcon(this.overlayFullscreenBtn, activeDocument.fullscreenElement ? "minimize" : "maximize");
                }
                showOverlay();
            }, 80);
        };

        const seekFromValue = (value: number) => {
            if (!this.videoEl || !isFinite(this.videoEl.duration) || this.videoEl.duration <= 0) return;

            const pct = Math.min(1, Math.max(0, value / 1000));
            this.videoEl.currentTime = this.videoEl.duration * pct;
            this.updateOverlayProgress();
            showOverlay();
        };

        const seekFromClientX = (clientX: number) => {
            const rect = progressBarShell.getBoundingClientRect();
            if (rect.width <= 0) return;
            const pct = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
            const value = Math.round(pct * 1000);
            progressBar.value = String(value);
            seekFromValue(value);
        };

        const stopProgressGesture = (e: Event) => {
            e.preventDefault();
            e.stopPropagation();
        };

        const seekFromProgress = (e: Event) => {
            if (!isProgressWrapInteractive()) return;
            if (shouldSuppressControlAction(e)) return;
            stopProgressGesture(e);
            seekFromValue(Number(progressBar.value));
        };

        progressBar.addEventListener('input', seekFromProgress);
        progressBar.addEventListener('change', seekFromProgress);

        progressBarShell.addEventListener('click', (e: MouseEvent) => {
            if (!isProgressWrapInteractive()) return;
            if (shouldSuppressControlAction(e)) return;
            stopProgressGesture(e);
            seekFromClientX(e.clientX);
        });

        progressBarShell.addEventListener('touchstart', (e: TouchEvent) => {
            if (!isProgressWrapInteractive()) return;
            if (shouldSuppressControlAction(e)) return;
            if (e.touches.length === 0) return;
            stopProgressGesture(e);
            seekFromClientX(e.touches[0].clientX);
        }, { passive: false });

        progressBarShell.addEventListener('touchmove', (e: TouchEvent) => {
            if (!isProgressWrapInteractive()) return;
            if (shouldSuppressControlAction(e)) return;
            if (e.touches.length === 0) return;
            stopProgressGesture(e);
            seekFromClientX(e.touches[0].clientX);
        }, { passive: false });

        progressBarShell.addEventListener('touchend', (e: TouchEvent) => {
            if (!isProgressWrapInteractive()) return;
            if (shouldSuppressControlAction(e)) return;
            stopProgressGesture(e);
        }, { passive: false });

        const controlsRow = overlay.createDiv({ cls: 'cross-player-controls-row' });

        // Previous Button
        const prevBtn = controlsRow.createDiv({ cls: 'cross-player-big-btn' });
        setIcon(prevBtn, "skip-back");
        this.styleBigButton(prevBtn);
        prevBtn.onclick = async (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            await this.plugin.playPreviousItem();
            showOverlay();
        };

        // Seek Back
        const seekBackBtn = controlsRow.createDiv({ cls: 'cross-player-big-btn' });
        setIcon(seekBackBtn, "rewind");
        this.styleBigButton(seekBackBtn);
        seekBackBtn.onclick = (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            this.seek(-this.plugin.data.settings.seekSecondsBackward);
            showOverlay();
        };

        // Play/Pause
        const playPauseBtn = controlsRow.createDiv({ cls: 'cross-player-big-btn play-btn' });
        setIcon(playPauseBtn, "pause"); // Default to pause as we auto-play usually
        this.styleBigButton(playPauseBtn);

        playPauseBtn.onclick = (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            if (this.videoEl.paused) {
                void this.videoEl.play();
                setIcon(playPauseBtn, "pause");
            } else {
                this.videoEl.pause();
                setIcon(playPauseBtn, "play");
            }
            showOverlay();
        };

        // Update icon on state change without replacing playback listeners.
        this.videoEl.addEventListener('play', () => setIcon(playPauseBtn, "pause"));
        this.videoEl.addEventListener('pause', () => setIcon(playPauseBtn, "play"));

        // Seek Forward
        const seekFwdBtn = controlsRow.createDiv({ cls: 'cross-player-big-btn' });
        setIcon(seekFwdBtn, "fast-forward");
        this.styleBigButton(seekFwdBtn);
        seekFwdBtn.onclick = (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            this.seek(this.plugin.data.settings.seekSecondsForward);
            showOverlay();
        };

        // Next Button
        const nextBtn = controlsRow.createDiv({ cls: 'cross-player-big-btn' });
        setIcon(nextBtn, "skip-forward");
        this.styleBigButton(nextBtn);
        nextBtn.onclick = async (e) => {
            if (shouldSuppressControlAction(e)) return;
            e.stopPropagation();
            await this.plugin.playNextItem();
            showOverlay();
        };

        showOverlay();
    }

    updateOverlayProgress() {
        if (!this.overlayProgressEl || !this.videoEl || !isFinite(this.videoEl.duration) || this.videoEl.duration <= 0) {
            if (this.overlayProgressEl) {
                this.overlayProgressEl.value = '0';
                this.updateOverlayProgressTrack(0);
            }
            if (this.overlayCurrentTimeEl) {
                this.overlayCurrentTimeEl.setText("0:00");
            }
            if (this.overlayDurationEl) {
                this.overlayDurationEl.setText("0:00");
            }
            if (this.overlayFullscreenBtn) {
                setIcon(this.overlayFullscreenBtn, activeDocument.fullscreenElement ? "minimize" : "maximize");
            }
            return;
        }

        const pct = Math.min(1, Math.max(0, this.videoEl.currentTime / this.videoEl.duration));
        this.overlayProgressEl.value = String(Math.round(pct * 1000));
        this.updateOverlayProgressTrack(pct);
        if (this.overlayCurrentTimeEl) {
            this.overlayCurrentTimeEl.setText(this.formatPlaybackTime(this.videoEl.currentTime));
        }
        if (this.overlayDurationEl) {
            this.overlayDurationEl.setText(this.formatPlaybackTime(this.videoEl.duration));
        }
        if (this.overlayFullscreenBtn) {
            setIcon(this.overlayFullscreenBtn, activeDocument.fullscreenElement ? "minimize" : "maximize");
        }
    }

    updateOverlayProgressTrack(progress: number) {
        if (!this.overlayProgressEl) return;

        const normalized = Math.min(1, Math.max(0, progress));
        const percent = (normalized * 100).toFixed(2);
        const isDarkTheme = activeDocument.body.classList.contains('theme-dark');
        const fillColor = "var(--interactive-accent)";
        const trackColor = isDarkTheme ? "rgba(255, 255, 255, 0.22)" : "rgba(0, 0, 0, 0.10)";

        this.overlayProgressEl.setCssProps({
            '--cross-player-progress-background': `linear-gradient(to right, ${fillColor} 0%, ${fillColor} ${percent}%, ${trackColor} ${percent}%, ${trackColor} 100%)`,
            '--cross-player-progress-shadow': isDarkTheme ? "0 0 0 1px rgba(255, 255, 255, 0.05) inset" : "none"
        });
    }

    formatPlaybackTime(seconds: number): string {
        if (!isFinite(seconds) || seconds < 0) return "0:00";

        const totalSeconds = Math.floor(seconds);
        const hours = Math.floor(totalSeconds / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const secs = totalSeconds % 60;

        if (hours > 0) {
            return `${hours}:${this.padTimeUnit(minutes)}:${this.padTimeUnit(secs)}`;
        }

        return `${minutes}:${this.padTimeUnit(secs)}`;
    }

    private padTimeUnit(value: number): string {
        const text = `0${value}`;
        return text.slice(text.length - 2);
    }

    ensureAudioNodes() {
        if (!this.videoEl) return;
        if (!this.audioContext) {
            const runtimeWindow = window as AudioContextWindow;
            const AudioContextCtor = runtimeWindow.AudioContext ?? runtimeWindow.webkitAudioContext;
            if (!AudioContextCtor) return;
            this.audioContext = new AudioContextCtor();
        }

        if (!this.mediaSourceNode) {
            this.mediaSourceNode = this.audioContext.createMediaElementSource(this.videoEl);
            this.gainNode = this.audioContext.createGain();
            this.compressorNode = this.audioContext.createDynamicsCompressor();

            this.compressorNode.threshold.value = -24;
            this.compressorNode.knee.value = 30;
            this.compressorNode.ratio.value = 8;
            this.compressorNode.attack.value = 0.003;
            this.compressorNode.release.value = 0.25;

            this.mediaSourceNode.connect(this.gainNode);
            this.gainNode.connect(this.compressorNode);
            this.compressorNode.connect(this.audioContext.destination);
        }
    }

    applyAudioSettings() {
        try {
            this.ensureAudioNodes();
            if (!this.gainNode || !this.compressorNode) return;

            const boost = Math.max(100, this.plugin.data.settings.volumeBoostPercent || 100);
            this.gainNode.gain.value = boost / 100;

            if (this.plugin.data.settings.soundNormalization) {
                this.compressorNode.threshold.value = -24;
                this.compressorNode.ratio.value = 8;
            } else {
                this.compressorNode.threshold.value = 0;
                this.compressorNode.ratio.value = 1;
            }

            if (this.audioContext && this.audioContext.state === 'suspended') {
                this.audioContext.resume().catch(() => {});
            }
        } catch (error) {
            console.error('Failed to apply audio settings', error);
        }
    }

    styleBigButton(btn: HTMLElement) {
        btn.addClass("cross-player-overlay-btn");
    }

    shouldUseTouchOverlay() {
        return Platform.isMobile || Platform.isTablet;
    }

    ensurePlaceholderContainer() {
        if (!this.videoWrapperEl) return;

        const needsNewContainer = !this.audioPlaceholderEl || this.audioPlaceholderEl.parentElement !== this.videoWrapperEl;
        if (needsNewContainer) {
            if (this.audioPlaceholderEl) {
                this.audioPlaceholderEl.remove();
            }
            this.audioPlaceholderEl = this.videoWrapperEl.createDiv({ cls: 'cross-player-audio-placeholder' });
        } else {
            this.audioPlaceholderEl.removeClass('is-hidden');
            this.audioPlaceholderEl.empty();
        }
    }

    showIdlePlaceholder() {
        this.ensurePlaceholderContainer();
        if (!this.audioPlaceholderEl || !this.videoEl) return;
        this.contentEl.removeClass('is-media-active');
        this.videoWrapperEl?.removeClass('is-video-active');

        const badge = this.audioPlaceholderEl.createDiv({ cls: 'cross-player-idle-badge' });

        const iconEl = badge.createDiv({ cls: 'cross-player-idle-badge-icon' });
        setIcon(iconEl, "play-circle");

        this.audioPlaceholderEl.createDiv({ text: "Nothing is playing", cls: 'cross-player-placeholder-title' });

        this.audioPlaceholderEl.createDiv({ text: "Pick something from the queue to start playback.", cls: 'cross-player-placeholder-description' });

        this.videoEl.poster = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        this.videoEl.addClass('is-hidden');
        this.videoEl.removeClass('is-audio-controls');
    }

    showAudioPlaceholder() {
        this.ensurePlaceholderContainer();
        if (!this.audioPlaceholderEl || !this.videoEl) return;
        this.contentEl.addClass('is-media-active');
        this.videoWrapperEl?.removeClass('is-video-active');

        const musicIconEl = this.audioPlaceholderEl.createDiv({ cls: 'cross-player-music-icon' });
        setIcon(musicIconEl, "music");

        this.videoEl.poster = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";
        this.videoEl.removeClass('is-hidden');
        this.videoEl.addClass('is-audio-controls');
    }

    hidePlaceholder() {
        if (this.audioPlaceholderEl) {
            this.audioPlaceholderEl.addClass('is-hidden');
        }
        if (this.videoEl) {
            this.videoEl.removeClass('is-hidden');
            this.videoEl.removeClass('is-audio-controls');
        }
        this.contentEl.addClass('is-media-active');
    }

    clearCurrentMedia() {
        if (this.mobileOverlayHideTimeout !== null) {
            window.clearTimeout(this.mobileOverlayHideTimeout);
            this.mobileOverlayHideTimeout = null;
        }

        this.currentItem = null;
        this.activeMediaSrc = null;
        this.lastPositionPersist = 0;

        if (this.videoEl) {
            this.videoEl.pause();
            this.videoEl.removeAttribute('src');
            this.videoEl.load();
        }

        this.setViewTitle("Cross Player");
        this.showIdlePlaceholder();
        this.refreshMobileOverlay();
        this.updateOverlayProgress();
    }

    async stop() {
        if (this.videoEl) {
            // 1. Pause immediately to freeze currentTime
            this.videoEl.pause();

            // 2. Save current position if we have an active item
            if (this.currentItem) {
                await this.syncCurrentItemDuration();
                await this.persistCurrentPlaybackPosition(true);
                await this.syncCompletionStatusFromPlayback();
            }

            // 3. Clear sources and listeners
            this.videoEl.removeAttribute('src');
            this.videoEl.load();
        }
        this.clearCurrentMedia();
    }

    async play(item: MediaItem, autoPlay: boolean = false): Promise<boolean> {
        this.currentItem = item;

        // Update view title
        this.setViewTitle(item.name);

        if (!this.videoEl) {
            // Re-create if missing (unlikely if view is open)
            const container = this.contentEl;
            this.videoEl = container.createEl("video");
            this.videoEl.controls = !this.shouldUseTouchOverlay();
            this.videoEl.addClass('cross-player-media-element');
        }

        // --- Subtitle Support Preparation ---
        // Clear existing tracks
        while (this.videoEl.firstChild) {
            this.videoEl.removeChild(this.videoEl.firstChild);
        }

        const baseName = item.path.substring(0, item.path.lastIndexOf('.'));
        const subtitleExtensions = ['vtt', 'srt'];
        let sidecarFound = false;

        for (const subExt of subtitleExtensions) {
            const subPath = `${baseName}.${subExt}`;
            const subFile = this.plugin.app.vault.getAbstractFileByPath(subPath);
            if (subFile instanceof TFile) {
                this.videoEl.createEl("track", {
                    attr: {
                        kind: "subtitles",
                        label: subExt.toUpperCase(),
                        srclang: "en",
                        src: this.plugin.app.vault.getResourcePath(subFile),
                        default: "true"
                    }
                });
                sidecarFound = true;
                break; // Use the first one found
            }
        }

        // Setup listeners BEFORE setting src
        this.videoEl.onloadedmetadata = () => {
            void this.syncCurrentItemDuration();
            this.updateOverlayProgress();
            // Logic for embedded subtitles: 
            // If no sidecar was found, we try to enable the first available embedded track.
            if (!sidecarFound && this.videoEl && this.videoEl.textTracks && this.videoEl.textTracks.length > 0) {
                for (let i = 0; i < this.videoEl.textTracks.length; i++) {
                    const track = this.videoEl.textTracks[i];
                    if (track.kind === 'subtitles' || track.kind === 'captions') {
                        track.mode = 'showing';
                        break;
                    }
                }
            }
        };
        this.videoEl.ondurationchange = () => {
            void this.syncCurrentItemDuration();
            this.updateOverlayProgress();
        };

        this.videoEl.onerror = () => {
            if (!this.currentItem || !this.activeMediaSrc) {
                return;
            }
            console.error("Video playback error", this.videoEl?.error);
            new Notice("Error playing video file.");
        };

        const file = this.plugin.app.vault.getAbstractFileByPath(item.path);
        if (file instanceof TFile) {
            const resourcePath = this.plugin.app.vault.getResourcePath(file);
            this.activeMediaSrc = resourcePath;
            this.videoEl.src = resourcePath;
        } else {
            console.error("File not found for playback:", item.path);
            this.clearCurrentMedia();
            return false;
        }

        // Context Rewind: go back 2 seconds to provide context and counter any transition-related "advance"
        const resumePosition = item.position > 2 ? item.position - 2 : item.position;
        this.videoEl.currentTime = resumePosition || 0;
        this.videoEl.playbackRate = this.plugin.data.playbackSpeed || 1.0;
        this.lastPositionPersist = 0;
        this.applyAudioSettings();

        // Handle Audio vs Video UI
        const ext = item.path.split('.').pop()?.toLowerCase();
        const isAudio = AUDIO_EXTENSIONS.includes(ext || '');
        this.contentEl.toggleClass('is-media-active', true);

        if (isAudio) {
            this.showAudioPlaceholder();
            this.videoWrapperEl.removeClass('is-video-active');
            this.videoEl.addClass('is-audio-controls');

        } else {
            // Video
            this.hidePlaceholder();
            this.videoWrapperEl.addClass('is-video-active');
            // Reset video properties
            this.videoEl.poster = "";
            this.videoEl.removeClass('is-audio-controls');
        }

        if (autoPlay) {
            try {
                await this.videoEl.play();
            } catch (e) {
                console.error("Autoplay failed", e);
            }
        }

        // Update overlay visibility based on new item type
        this.refreshMobileOverlay();
        this.updateOverlayProgress();

        return true;
    }

    async changePlaybackSpeed(delta: number) {
        if (!this.videoEl) return;
        const newSpeed = Math.max(0.1, this.videoEl.playbackRate + delta);
        this.videoEl.playbackRate = newSpeed;

        // Update persistent data
        this.plugin.data.playbackSpeed = newSpeed;
        await this.plugin.saveData(false);

        // No Notice, update UI in list view
        if (this.plugin.listView) {
            this.plugin.listView.updateSpeedDisplay();
        }
    }

    async setPlaybackSpeed(speed: number) {
        const newSpeed = Math.min(10, Math.max(0.1, speed));
        if (this.videoEl) {
            this.videoEl.playbackRate = newSpeed;
        }

        // Update persistent data
        this.plugin.data.playbackSpeed = newSpeed;
        await this.plugin.saveData(false);

        // No Notice, update UI in list view
        if (this.plugin.listView) {
            this.plugin.listView.updateSpeedDisplay();
        }
    }

    seek(seconds: number) {
        if (!this.videoEl || !Number.isFinite(this.videoEl.duration)) return;
        const newTime = Math.max(0, Math.min(this.videoEl.duration, this.videoEl.currentTime + seconds));
        this.videoEl.currentTime = newTime;
    }

    toggleFullscreen() {
        if (!this.videoEl) return;

        if (!activeDocument.fullscreenElement) {
            this.contentEl.requestFullscreen().catch((error: unknown) => {
                const message = error instanceof Error
                    ? `${error.message} (${error.name})`
                    : 'Unknown fullscreen error';
                new Notice(`Error attempting to enable full-screen mode: ${message}`);
            });
        } else {
            void activeDocument.exitFullscreen();
        }

        window.setTimeout(() => this.refreshMobileOverlay(), 50);
    }

    toggleSubtitles() {
        if (!this.videoEl || !this.videoEl.textTracks) return;

        const tracks = this.videoEl.textTracks;
        let anyShowing = false;

        for (let i = 0; i < tracks.length; i++) {
            if (tracks[i].mode === 'showing') {
                anyShowing = true;
                break;
            }
        }

        if (anyShowing) {
            for (let i = 0; i < tracks.length; i++) {
                tracks[i].mode = 'disabled';
            }
            new Notice("Subtitles disabled");
        } else {
            // Enable the first available track
            for (let i = 0; i < tracks.length; i++) {
                if (tracks[i].kind === 'subtitles' || tracks[i].kind === 'captions') {
                    tracks[i].mode = 'showing';
                    new Notice(`Subtitles enabled: ${tracks[i].label || 'Track ' + (i + 1)}`);
                    break;
                }
            }
            if (!anyShowing && tracks.length === 0) {
                const ext = this.currentItem?.path.split('.').pop()?.toLowerCase();
                if (ext === 'mkv') {
                    new Notice("No subtitle tracks found. MKV embedded subtitles (like PGS/ASS) are often not supported natively by the browser. Try an external .vtt or .srt file.");
                } else {
                    new Notice("No subtitle tracks found.");
                }
            }
        }
    }

    switchSubtitleTrack() {
        if (!this.videoEl || !this.videoEl.textTracks || this.videoEl.textTracks.length === 0) {
            new Notice("No subtitle tracks available.");
            return;
        }

        const tracks = this.videoEl.textTracks;
        const subtitleTracks: TextTrack[] = [];
        for (let i = 0; i < tracks.length; i++) {
            if (tracks[i].kind === 'subtitles' || tracks[i].kind === 'captions') {
                subtitleTracks.push(tracks[i]);
            }
        }

        if (subtitleTracks.length === 0) {
            const ext = this.currentItem?.path.split('.').pop()?.toLowerCase();
            if (ext === 'mkv') {
                new Notice("No subtitle tracks available. MKV embedded subtitles (like PGS/ASS) are often not supported natively by the browser. Try an external .vtt or .srt file.");
            } else {
                new Notice("No subtitle tracks found.");
            }
            return;
        }

        // Find current active track index
        let activeIndex = -1;
        for (let i = 0; i < subtitleTracks.length; i++) {
            if (subtitleTracks[i].mode === 'showing') {
                activeIndex = i;
                break;
            }
        }

        // Disable all
        for (let i = 0; i < subtitleTracks.length; i++) {
            subtitleTracks[i].mode = 'disabled';
        }

        // Enable next track (or cycle to first)
        const nextIndex = (activeIndex + 1) % subtitleTracks.length;
        subtitleTracks[nextIndex].mode = 'showing';

        new Notice(`Subtitle track: ${subtitleTracks[nextIndex].label || 'Track ' + (nextIndex + 1)}`);
    }
}
