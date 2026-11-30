// download-handler.js (ES module)
//
// Usage:
//   import { downloadFiles } from "/static/js/file-manager/download-handler.js";
//   downloadFiles(
//       [
//           { name: 'movie.mp4', size: 734003200, url: '/stream/object/bucket/path/movie.mp4' },
//           { name: 'file1.jpg', size: 52000, url: '/stream/object/...', path: 'dir/dir2/dir3' },
//       ],
//       { button: downloadButton }
//   );
//
// The caller decides which files to download and supplies their name, size, url and optional
// path: the folders between the download folder and the file, as 'dir/dir2/dir3' (leading and
// trailing slashes are ignored) or ['dir', 'dir2', 'dir3']. Missing or empty = top level.
//
// Where files are saved:
// - Browsers with the File System Access API (Chromium: Chrome, Edge, Opera, ...): into a download
//   folder the user picks once. The picker opens at Downloads, the choice is kept in IndexedDB and
//   reused by later downloads and visits, and folders in `path` are created inside it. No web API
//   gives a page write access to the default Downloads folder without this one pick. On a later
//   visit Chrome may ask once to allow editing that folder again (no picker).
// - Other browsers: through the browser's own download manager (default Downloads folder). It
//   cannot create folders, so the path is added to the file name: "dir - dir2 - dir3 - file1.jpg".
//
// The first batch starts one download at a time. While they run, total transfer speed is measured
// and one more parallel download is added at a time (up to MAX_CONCURRENCY) for as long as the
// total speed keeps rising. Later batches start at the last result and re-check it.
// See "parallelism" below. Set MAX_CONCURRENCY = 1 for strictly one at a time.
//
// Optional checkbox to pick a different download folder on the next download (it is then saved):
//   <label><input type="checkbox" id="askDestination"> Choose download folder</label>
// or call chooseDownloadFolder() from a click handler.

import { apiRequest } from '/static/js/common.js';
import {
    displayInfoMessage, displayErrorMessage, displayStatusMessage, clearStatusMessage,
} from '/static/js/file-manager/file-notification.js';

// The scope must sit below the worker script's own directory, otherwise the browser refuses the
// registration unless the server sends a Service-Worker-Allowed header.
const SW_URL = '/static/js/file-manager/download-sw.js';
const SW_SCOPE = '/static/js/file-manager/__download__/';

const MAX_CONCURRENCY = 4;            // most downloads running at once (1 = strictly one at a time)
const PROBE_WARMUP_MS = 1500;         // after adding a download, ignore speed for this long (connection ramp-up)
const PROBE_MEASURE_MS = 4000;        // then measure total speed for this long before deciding
const PROBE_MIN_GAIN = 0.15;          // keep the added download only if total speed rose by at least 15%
const SMALL_FILE_SECONDS = 1;         // a file that would finish faster than this at the measured speed is "small"
const PROFILE_MAX_AGE_MS = 10 * 60_000; // forget the last measurement after this long (start again from 1)
const DIRECT_LINK_DELAY_MS = 1000;    // gap between triggers in fallback mode
const STALL_TIMEOUT_MS = 60_000;      // folder mode: fail if the server sends nothing for this long
const START_TIMEOUT_MS = 15_000;      // service worker mode: max wait for the download to start
const HEARTBEAT_TIMEOUT_MS = 30_000;  // service worker mode: max silence from the worker
const KEEP_ALIVE_MS = 10_000;
const PROGRESS_INTERVAL_MS = 500;
// The status banner is updated in place, so this only limits how often its text is rewritten.
// Per-file errors close 30 s after the next notification, so failures are also repeated in one
// summary at the end of the batch.
const STATUS_INTERVAL_MS = 500;
const STATUS_KEY = 'download';
const SUMMARY_MAX_NAMES = 5;          // failed file names listed in the final summary
const IFRAME_REMOVE_DELAY_MS = 5000;
const FLAT_PATH_SEPARATOR = ' - ';    // fallback modes: "dir - dir2 - file1.jpg"

// Saved download folder (File System Access API)
const FOLDER_DB_NAME = 'file-manager-download';
const FOLDER_DB_STORE = 'handles';
const FOLDER_DB_KEY = 'downloadFolder';
const PICKER_ID = 'file-manager-download'; // the browser remembers the last picked folder per id
const READ_WRITE = { mode: 'readwrite' };

let isDownloading = false;
let registrationPromise = null;
let refreshPromise = null;

// Last measurement, reused by the next batch: { limit, rate, measuredAt }. Kept in memory for
// the life of the page and dropped when the network changes or it gets old.
let bandwidthProfile = null;

function getBandwidthProfile() {
    if (bandwidthProfile && performance.now() - bandwidthProfile.measuredAt > PROFILE_MAX_AGE_MS) {
        bandwidthProfile = null;
    }
    return bandwidthProfile;
}

function forgetBandwidthProfile() {
    bandwidthProfile = null;
}

// A different network (Wi-Fi to cable, VPN on/off, offline and back) invalidates the measurement.
// navigator.connection exists in Chromium-based browsers only.
window.addEventListener('online', forgetBandwidthProfile);
navigator.connection?.addEventListener?.('change', forgetBandwidthProfile);

// ---------- helpers ----------

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Chromium browsers can write files and create folders through the File System Access API.
// Feature detection instead of a user agent check: Brave is Chromium but turns this API off, and
// other browsers may add it later.
const canWriteFolders = () => 'showDirectoryPicker' in window;

const destinationCheckbox = () => document.getElementById('askDestination');
const wantsToChooseDestination = () => destinationCheckbox()?.checked ?? false;

const INVALID_FILE_NAME_CHARS = /[\\/:*?"<>|\u0000-\u001F]/g;

// One file or folder name that is valid on Windows, macOS and Linux. Trailing dots and spaces
// are removed (Windows drops them), which also turns '.' and '..' into '' so a path can never
// leave the download folder. Returns '' if nothing usable is left.
function sanitizeName(raw) {
    return String(raw).replace(INVALID_FILE_NAME_CHARS, '_').trim().replace(/[. ]+$/, '');
}

// 'dir/dir2/dir3', '/dir/dir2/dir3/' or ['dir', 'dir2', 'dir3'] -> ['dir', 'dir2', 'dir3']
function toPathSegments(path) {
    let parts = [];
    if (Array.isArray(path)) parts = path;
    else if (typeof path === 'string') parts = path.split(/[\\/]/);
    return parts.map(sanitizeName).filter(Boolean);
}

function formatBytes(bytes) {
    if (!bytes || bytes < 1) return '0 B'; // below 1 the unit index would go negative
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
}

function progressText(name, loaded, total) {
    return total
        ? `${name}: ${formatBytes(loaded)} / ${formatBytes(total)} (${Math.min(100, Math.floor((loaded / total) * 100))}%)`
        : `${name}: ${formatBytes(loaded)}`;
}

function shortName(name, max = 28) {
    return name.length > max ? `${name.slice(0, max - 1)}…` : name;
}

// "a.mp4, b.mp4 and 3 more"
function listNames(names, max = SUMMARY_MAX_NAMES) {
    const shown = names.slice(0, max).join(', ');
    return names.length > max ? `${shown} and ${names.length - max} more` : shown;
}

// One notification line covering every running download.
// active: [{ name, loaded, total }], bytesPerSecond: current total speed (0 = unknown)
function statusText(finished, totalCount, active, bytesPerSecond) {
    const head = [`${finished}/${totalCount} done`];
    if (active.length > 1) head.push(`${active.length} at once`);
    if (bytesPerSecond) head.push(`${formatBytes(bytesPerSecond)}/s`);

    let files = 'Starting next file';
    if (active.length === 1) {
        files = progressText(active[0].name, active[0].loaded, active[0].total);
    } else if (active.length > 1) {
        files = active
            .map(({ name, loaded, total }) =>
                total
                    ? `${shortName(name)} ${Math.min(100, Math.floor((loaded / total) * 100))}%`
                    : `${shortName(name)} ${formatBytes(loaded)}`)
            .join(', ');
    }
    return `(${head.join(' · ')}) ${files}`;
}

// Total transfer speed over the last few seconds (display only)
function createSpeedMeter(windowMs = 3000) {
    const samples = []; // [timestamp, bytes]
    return {
        add(bytes) {
            const now = performance.now();
            samples.push([now, bytes]);
            while (samples.length > 1 && samples[0][0] < now - windowMs) samples.shift();
        },
        get rate() {
            if (samples.length < 2) return 0;
            const seconds = (samples.at(-1)[0] - samples[0][0]) / 1000;
            if (seconds <= 0) return 0;
            // the first sample's bytes arrived before the window started
            const bytes = samples.slice(1).reduce((sum, [, b]) => sum + b, 0);
            return bytes / seconds;
        },
    };
}

// Validates one caller-supplied entry. Returns { name, size, url, path, label } with an absolute
// url, or null. label ('dir/dir2/file1.jpg') is used in messages.
// Only same-origin URLs are accepted: downloads rely on the page's cookies, and this also rejects
// javascript:, data: and blob: URLs (their origin is never the page's origin).
function toDownloadItem(file) {
    if (!file || typeof file.url !== 'string' || !file.url.trim()) return null;

    let url;
    try {
        url = new URL(file.url, location.href);
    } catch {
        return null;
    }
    if (url.origin !== location.origin) return null;

    let name = typeof file.name === 'string' ? file.name.trim() : '';
    if (!name) {
        try {
            name = decodeURIComponent(url.pathname.split('/').pop() || '');
        } catch {
            name = '';
        }
    }

    const size = Number(file.size);
    const path = toPathSegments(file.path);
    name = name || 'download';
    return {
        name,
        size: Number.isFinite(size) && size > 0 ? size : 0, // 0 = unknown
        url: url.href,
        path,
        label: [...path, name].join('/'),
    };
}

function warnBeforeUnload(event) {
    event.preventDefault();
    event.returnValue = ''; // required by some browsers to show the confirmation
}

// Rejects if the server sends nothing for `ms`
function readWithTimeout(reader, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No data received from server (stalled)')), ms);
    });
    return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
}

async function runWithConcurrency(items, limit, worker) {
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            const index = next++;
            await worker(items[index], index);
        }
    });
    await Promise.all(runners);
}

// ---------- parallelism ----------
//
// The available bandwidth cannot be read from one download: its speed is the lower of "what the
// connection can carry" and "what a single stream gets" (server, latency, small files). So the
// controller measures the total speed of everything running, then tries one more download:
//
//   1 download  -> measure total speed (this is the sequential start)
//   +1 download -> wait PROBE_WARMUP_MS, measure PROBE_MEASURE_MS
//                  total rose by PROBE_MIN_GAIN or more -> keep it and try one more
//                  otherwise -> the connection is saturated: go back one step and stop probing
//
// The total speed at the last useful step is the measured bandwidth (controller.rate).
//
// Across batches: the next batch starts at the previous result (`startLimit`) instead of 1 and
// runs the same steps from there. Its first window re-measures the speed at that limit, so the
// saved speed is refreshed every batch, and it still tries one more download in case the
// connection got faster. It never tries fewer: extra downloads on a saturated connection only
// share the same bandwidth, so that costs little.

function createConcurrencyController(max, onChange, startLimit = 1) {
    let limit = Math.min(Math.max(1, startLimit), max);
    let settled = max <= 1;
    let best = null; // { limit, rate } of the last step that was worth keeping
    let windowStart = 0;
    let windowBytes = 0;
    let measureAfter = 0;

    const settle = (finalLimit) => {
        limit = finalLimit;
        settled = true;
        onChange();
    };

    const evaluate = (rate) => {
        if (best && rate < best.rate * (1 + PROBE_MIN_GAIN)) {
            settle(best.limit); // no real gain; the extra download just finishes on its own
            return;
        }
        best = { limit, rate };
        if (limit >= max) {
            settle(limit);
            return;
        }
        limit++;
        windowStart = 0;
        windowBytes = 0;
        measureAfter = performance.now() + PROBE_WARMUP_MS;
        onChange();
    };

    return {
        get limit() { return limit; },             // downloads allowed at once right now
        get settled() { return settled; },         // true once probing is finished
        get rate() { return best?.rate ?? 0; },    // measured bandwidth in bytes per second
        get result() { return best ? { ...best } : null; }, // last useful { limit, rate }, if any

        // bytes: newly transferred bytes (all downloads feed this)
        // enoughWork: whether enough files are left to keep `limit` downloads busy
        record(bytes, enoughWork) {
            if (settled || !enoughWork) return;
            const now = performance.now();
            if (now < measureAfter) return;
            if (!windowStart) {
                windowStart = now; // bytes reported now were transferred before the window opened
                return;
            }
            windowBytes += bytes;
            const elapsed = now - windowStart;
            if (elapsed >= PROBE_MEASURE_MS) evaluate(windowBytes / (elapsed / 1000));
        },
    };
}

// Admits downloads in list order. A normal file takes one of `controller.limit` slots.
// Once the bandwidth is known, a small file (finishes in under SMALL_FILE_SECONDS at that speed)
// is limited by per-file latency rather than bandwidth, so up to `max` of them may run together
// even when the limit for normal files is lower. A file with unknown size (0) counts as normal.
function createGate(controller, max) {
    const waiting = []; // { size, resolve }
    let normal = 0;
    let small = 0;

    const isSmall = (size) =>
        controller.settled && size > 0 && size < controller.rate * SMALL_FILE_SECONDS;

    const drain = () => {
        while (waiting.length) {
            const head = waiting[0];
            const asSmall = isSmall(head.size);
            const load = normal / controller.limit + small / max; // 1 = full
            const cost = asSmall ? 1 / max : 1 / controller.limit;
            if (load + cost > 1 + 1e-9) return;

            waiting.shift();
            if (asSmall) small++; else normal++;
            let released = false;
            head.resolve(() => {
                if (released) return;
                released = true;
                if (asSmall) small--; else normal--;
                drain();
            });
        }
    };

    return {
        drain, // call when controller.limit changes
        // Resolves with a release() function once the download may start
        acquire(size) {
            return new Promise((resolve) => {
                waiting.push({ size, resolve });
                drain();
            });
        },
    };
}

// ---------- saved download folder (File System Access API) ----------
//
// The picked folder handle is stored in IndexedDB (handles can be stored there, not in
// localStorage). On a later visit the handle is still valid but write permission is usually back
// to 'prompt': requestPermission() then shows a small "allow editing" prompt, not the picker.
// Both the prompt and the picker need the click's user activation, so getDownloadFolder() runs
// before anything slow in downloadFiles().

let savedFolder;        // undefined = not loaded yet, null = none saved
let savedFolderLoading = null;

function openFolderDb() {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(FOLDER_DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(FOLDER_DB_STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

// run(store) returns an IDBRequest; resolves with its result once the transaction is committed
async function folderDb(mode, run) {
    const db = await openFolderDb();
    try {
        return await new Promise((resolve, reject) => {
            const tx = db.transaction(FOLDER_DB_STORE, mode);
            const request = run(tx.objectStore(FOLDER_DB_STORE));
            tx.oncomplete = () => resolve(request.result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
        });
    } finally {
        db.close();
    }
}

// IndexedDB can be unavailable (private windows, blocked storage). The folder then simply is not
// remembered and the picker opens on every new page load.
async function loadSavedFolder() {
    if (savedFolder !== undefined) return savedFolder;
    savedFolderLoading ??= folderDb('readonly', (store) => store.get(FOLDER_DB_KEY))
        .then((handle) => handle ?? null)
        .catch((err) => {
            console.warn('Could not read the saved download folder:', err);
            return null;
        })
        .then((handle) => {
            savedFolder = handle;
            savedFolderLoading = null;
            return handle;
        });
    return savedFolderLoading;
}

async function storeSavedFolder(handle) {
    savedFolder = handle;
    try {
        await folderDb('readwrite', (store) =>
            handle ? store.put(handle, FOLDER_DB_KEY) : store.delete(FOLDER_DB_KEY));
    } catch (err) {
        console.warn('Could not save the download folder:', err);
    }
}

// The user may have deleted, moved or renamed the folder since it was picked
async function folderExists(handle) {
    try {
        // eslint-disable-next-line no-unused-vars
        for await (const _ of handle.keys()) break;
        return true;
    } catch (err) {
        if (err.name === 'NotFoundError') return false;
        throw err;
    }
}

async function hasWritePermission(handle) {
    if ((await handle.queryPermission(READ_WRITE)) === 'granted') return true;
    try {
        return (await handle.requestPermission(READ_WRITE)) === 'granted';
    } catch (err) {
        // No user activation left (e.g. called after a long await): treat as not granted
        console.warn('Could not ask for download folder permission:', err);
        return false;
    }
}

// Returns the picked folder, or null if the user cancelled. Needs the click's user activation.
async function pickDownloadFolder() {
    let handle;
    try {
        handle = await window.showDirectoryPicker({ id: PICKER_ID, mode: 'readwrite', startIn: 'downloads' });
    } catch (err) {
        if (err.name === 'AbortError') {
            displayInfoMessage('Download cancelled', true, 3000);
            return null;
        }
        if (err.name === 'SecurityError' || err.name === 'NotAllowedError') {
            throw new Error('The browser needs a fresh click to choose the download folder. Click Download again.');
        }
        throw err;
    }
    await storeSavedFolder(handle);
    const checkbox = destinationCheckbox();
    if (checkbox) checkbox.checked = false; // asked once; later downloads reuse the saved folder
    displayInfoMessage(`Downloads will be saved to the folder "${handle.name}"`, true, 5000);
    return handle;
}

// Saved folder if it still exists and may be written, otherwise asks the user to pick one.
// Returns null if the user cancelled.
async function getDownloadFolder(forcePick) {
    if (!forcePick) {
        const saved = await loadSavedFolder();
        if (saved) {
            if (await hasWritePermission(saved)) {
                if (await folderExists(saved)) return saved;
                displayInfoMessage(`The download folder "${saved.name}" no longer exists. Choose another one.`, true, 5000);
            } else {
                displayInfoMessage(`No permission to save into "${saved.name}". Choose a download folder.`, true, 5000);
            }
            await storeSavedFolder(null);
        }
    }
    return pickDownloadFolder();
}

/**
 * Lets the user pick a new download folder and saves it. Call it from a click handler.
 * @returns {Promise<FileSystemDirectoryHandle | null>} null if cancelled or not supported
 */
export async function chooseDownloadFolder() {
    if (!canWriteFolders()) {
        displayInfoMessage('This browser always saves to its default Downloads folder', true, 5000);
        return null;
    }
    try {
        return await pickDownloadFolder();
    } catch (err) {
        displayErrorMessage(err.message ?? String(err));
        return null;
    }
}

// ---------- Mode 1: download folder with sub-folders (File System Access API) ----------

// Returns root/seg1/seg2/..., creating folders as needed. The promises are cached per batch, so
// parallel downloads into the same folder share one getDirectoryHandle() call.
// cache: Map<lower-case path, Promise<FileSystemDirectoryHandle>>
function getSubdirectory(root, segments, cache) {
    let key = '';
    let current = Promise.resolve(root);
    for (const segment of segments) {
        key += `/${segment.toLowerCase()}`; // macOS and Windows names ignore case
        let next = cache.get(key);
        if (!next) {
            next = current.then((parent) =>
                parent.getDirectoryHandle(segment, { create: true }).catch((err) => {
                    if (err.name === 'TypeMismatchError') {
                        throw new Error(`"${segment}" already exists as a file, not a folder`);
                    }
                    throw err;
                }));
            cache.set(key, next);
        }
        current = next;
    }
    return current;
}

// Like a browser download: never overwrite, use "name (1).ext", "name (2).ext", ...
// reserved: "<folder>/<name>" already claimed in this batch (lower case). A name is claimed before
// any await, so two parallel downloads with the same name can never pick the same file.
// scope: the folder's path in lower case, so the same name can be used in different folders.
async function createUniqueFileHandle(dirHandle, rawName, reserved, scope = '') {
    const safeName = sanitizeName(rawName) || 'download';
    const dot = safeName.lastIndexOf('.');
    const base = dot > 0 ? safeName.slice(0, dot) : safeName;
    const ext = dot > 0 ? safeName.slice(dot) : '';

    for (let n = 0; n < 1000; n++) {
        const candidate = n === 0 ? safeName : `${base} (${n})${ext}`;
        const key = `${scope}/${candidate.toLowerCase()}`; // macOS and Windows file names ignore case
        if (reserved.has(key)) continue;
        reserved.add(key);
        try {
            await dirHandle.getFileHandle(candidate); // throws NotFoundError if the name is free
            // the name exists on disk: it stays claimed, try the next one
        } catch (err) {
            if (err.name === 'NotFoundError') {
                return dirHandle.getFileHandle(candidate, { create: true });
            }
            reserved.delete(key);
            throw err; // e.g. a folder with that name, or permission revoked
        }
    }
    throw new Error(`Too many files named ${safeName}`);
}

// rootHandle: the download folder; data.path folders are created inside it
async function saveToDirectory(rootHandle, dirCache, reserved, data, onProgress) {
    const abortController = new AbortController();
    const response = await apiRequest(data.url, { signal: abortController.signal });
    if (!response) {
        displayErrorMessage('Session expired');
        throw new Error('Session expired');
    }
    if (!response.ok || !response.body) {
        abortController.abort();
        displayErrorMessage(`HTTP ${response.status}`);
        throw new Error(`HTTP ${response.status}`);
    }

    // Content-Length is the compressed size when Content-Encoding is set, so it is not usable then
    const contentLength = Number(response.headers.get('Content-Length')) || 0;
    const isEncoded = Boolean(response.headers.get('Content-Encoding'));
    const total = (isEncoded ? 0 : contentLength) || data.size;

    let dirHandle = null;
    let fileHandle = null;
    let writable = null;
    let loaded = 0;
    let lastReport = 0;

    try {
        dirHandle = await getSubdirectory(rootHandle, data.path, dirCache);
        fileHandle = await createUniqueFileHandle(
            dirHandle, data.name, reserved, data.path.join('/').toLowerCase());
        writable = await fileHandle.createWritable();
        const reader = response.body.getReader();

        for (;;) {
            const { done, value } = await readWithTimeout(reader, STALL_TIMEOUT_MS);
            if (done) break;
            await writable.write(value); // streamed to disk, waits for the write (backpressure)
            loaded += value.byteLength;

            const now = Date.now();
            if (now - lastReport >= PROGRESS_INTERVAL_MS) {
                lastReport = now;
                onProgress(loaded, total);
            }
        }
        await writable.close(); // the file only gets its content on close
        onProgress(loaded, total); // final count, so files quicker than one progress tick are measured too
    } catch (err) {
        abortController.abort();
        if (writable) await writable.abort().catch(() => {});
        // getFileHandle({ create: true }) already made an empty file; do not leave it behind
        if (fileHandle && dirHandle) await dirHandle.removeEntry(fileHandle.name).catch(() => {});
        throw err;
    }
}

// ---------- Mode 2: service worker stream through the browser's download manager ----------

function waitForActivation(registration) {
    if (registration.active) return Promise.resolve(registration.active);
    const worker = registration.installing || registration.waiting;
    if (!worker) return Promise.reject(new Error('Service worker registration has no worker'));
    if (worker.state === 'activated') return Promise.resolve(worker);

    return new Promise((resolve, reject) => {
        worker.addEventListener('statechange', () => {
            if (worker.state === 'activated') resolve(registration.active ?? worker);
            else if (worker.state === 'redundant') reject(new Error('Service worker became redundant'));
        });
    });
}

// Returns the currently active worker, or null if service workers cannot be used here.
// Only the registration is cached: the worker object is looked up on every call because it is
// replaced whenever the script is updated, and a failed attempt is retried on the next call.
async function getDownloadServiceWorker() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return null;

    try {
        registrationPromise ??= navigator.serviceWorker.register(SW_URL, { scope: SW_SCOPE });
        const registration = await registrationPromise;
        return await waitForActivation(registration);
    } catch (err) {
        registrationPromise = null;
        console.warn('Download service worker unavailable:', err);
        return null;
    }
}

// Resolves when the worker has handed the whole file to the browser's download manager.
// Timeouts here only cover "never started" and "worker stopped answering". A slow or paused
// download is not a failure: the worker keeps sending heartbeats while it is alive, and it
// detects a stalled server connection itself.
function saveViaServiceWorker(sw, data, onProgress) {
    return new Promise((resolve, reject) => {
        const id = crypto.randomUUID();
        const channel = new MessageChannel();
        let iframe = null;
        let watchdog = null;
        let lastKeepAlive = Date.now();
        let settled = false;

        const settle = (callback, value) => {
            if (settled) return;
            settled = true;
            clearTimeout(watchdog);
            channel.port1.onmessage = null;
            channel.port1.close();
            if (iframe) {
                const frame = iframe;
                setTimeout(() => frame.remove(), IFRAME_REMOVE_DELAY_MS);
            }
            callback(value);
        };

        // Tell the worker to stop streaming before giving up, so the next file never overlaps
        const abortAndFail = (message) => {
            try {
                channel.port1.postMessage({ type: 'abort' });
            } catch {
                // port already closed
            }
            settle(reject, new Error(message));
        };

        const armWatchdog = (ms, message) => {
            clearTimeout(watchdog);
            watchdog = setTimeout(() => abortAndFail(message), ms);
        };

        channel.port1.onmessage = ({ data: msg }) => {
            switch (msg?.type) {
                case 'registered':
                    iframe = document.createElement('iframe');
                    iframe.hidden = true;
                    iframe.src = SW_SCOPE + encodeURIComponent(id);
                    document.body.appendChild(iframe);
                    armWatchdog(START_TIMEOUT_MS, 'Download did not start');
                    break;
                case 'started':
                case 'progress':
                    armWatchdog(HEARTBEAT_TIMEOUT_MS, 'Download service worker stopped responding');
                    // Answering heartbeats keeps the worker alive without relying on page timers,
                    // which browsers throttle in background tabs
                    if (Date.now() - lastKeepAlive >= KEEP_ALIVE_MS) {
                        lastKeepAlive = Date.now();
                        sw.postMessage({ type: 'keep-alive' });
                    }
                    if (msg.type === 'progress') onProgress(msg.loaded, msg.total);
                    break;
                case 'done':
                    // final count, so files quicker than one progress tick are measured too
                    if (Number.isFinite(msg.loaded)) onProgress(msg.loaded, msg.total);
                    settle(resolve);
                    break;
                case 'error':
                    settle(reject, Object.assign(
                        new Error(msg.message || 'Download failed'),
                        { status: msg.status } // HTTP status of the upstream response, if any
                    ));
                    break;
            }
        };

        try {
            sw.postMessage(
                { type: 'register-download', id, url: data.url, name: data.name, size: data.size },
                [channel.port2]
            );
            armWatchdog(START_TIMEOUT_MS, 'Download service worker did not respond');
        } catch (err) {
            settle(reject, err);
        }
    });
}

// The service worker fetches without apiRequest, so it cannot refresh an expired login itself.
// A HEAD request through apiRequest does it: on 401, apiRequest calls /auth/refresh and retries.
// Parallel downloads that hit 401 together share one refresh.
// Resolves with the response, or undefined if the refresh failed (apiRequest then goes to login).
function refreshSession(url) {
    refreshPromise ??= apiRequest(url, { method: 'HEAD' }).finally(() => {
        refreshPromise = null;
    });
    return refreshPromise;
}

async function saveViaServiceWorkerWithRefresh(data, onProgress) {
    const sw = await getDownloadServiceWorker();
    if (!sw) throw new Error('Download service worker is no longer available');
    try {
        await saveViaServiceWorker(sw, data, onProgress);
    } catch (err) {
        if (err.status !== 401) throw err;
        if (!(await refreshSession(data.url))) throw new Error('Session expired');
        const retrySw = await getDownloadServiceWorker();
        if (!retrySw) throw new Error('Download service worker is no longer available');
        await saveViaServiceWorker(retrySw, data, onProgress); // retried once only
    }
}

// ---------- Mode 3: direct link fallback (no completion tracking, so not sequential) ----------
// Used only when service workers are unavailable (plain http on a non-localhost host, or an
// unsupported browser). The browser streams to disk itself. The file name comes from the
// `download` attribute for same-origin URLs; a cross-origin URL needs the server to send
// "Content-Disposition: attachment".

function saveViaDirectLink(data) {
    const link = document.createElement('a');
    link.href = data.url;
    link.download = data.name;
    link.rel = 'noopener';
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
}

// ---------- strategy ----------

// Returns { mode, ... } or null if the user cancelled. Must be called before any other await in
// the click handler: the folder picker and the permission prompt need the click's user activation.
async function resolveStrategy(fileCount) {
    if (canWriteFolders()) {
        const dirHandle = await getDownloadFolder(wantsToChooseDestination());
        return dirHandle ? { mode: 'folder', dirHandle } : null;
    }

    if (await getDownloadServiceWorker()) return { mode: 'sw' };

    if (fileCount > 1) {
        displayInfoMessage(
            'One-at-a-time download is unavailable here (it needs HTTPS or localhost). Files will start without waiting for each other.',
            true,
            5000
        );
    }
    return { mode: 'direct' };
}

// ---------- runners ----------

// Direct mode: no completion tracking, so just trigger the files with a gap
async function runDirect(items) {
    let completed = 0;
    const failedNames = [];
    for (const [index, item] of items.entries()) {
        const prefix = `(${index + 1}/${items.length})`;
        try {
            saveViaDirectLink(item);
            completed++;
            displayInfoMessage(`${prefix} Download started: ${item.label}`);
            await sleep(DIRECT_LINK_DELAY_MS);
        } catch (err) {
            failedNames.push(item.label);
            displayErrorMessage(`${prefix} Error downloading ${item.label}: ${err.message ?? err}`);
        }
    }
    return { completed, failedNames };
}

// Folder and service worker modes: completion and bytes are tracked, so parallelism can adapt.
// items: [{ name, size, url }]
// save(item, onProgress) downloads one file and resolves when it is finished.
async function runTracked(items, save) {
    const max = Math.max(1, MAX_CONCURRENCY);
    const saved = getBandwidthProfile();
    let gate = null;
    const controller = createConcurrencyController(max, () => {
        console.debug(
            `[download] parallel limit ${controller.limit}${controller.settled ? ' (final)' : ''}, ` +
            `measured ${formatBytes(controller.rate)}/s`
        );
        gate.drain();
    }, saved?.limit ?? 1);
    gate = createGate(controller, max);
    console.debug(
        saved
            ? `[download] starting at parallel limit ${controller.limit} (last measured ${formatBytes(saved.rate)}/s)`
            : '[download] starting at parallel limit 1 (no previous measurement)'
    );

    const meter = createSpeedMeter();
    const active = new Map(); // index -> { name, loaded, total }
    const failedNames = [];
    let completed = 0;
    let failed = 0;
    let lastStatusAt = -Infinity;

    // Throttled: see STATUS_INTERVAL_MS
    const showStatus = () => {
        const now = performance.now();
        if (now - lastStatusAt < STATUS_INTERVAL_MS) return;
        lastStatusAt = now;
        displayStatusMessage(STATUS_KEY, statusText(completed + failed, items.length, [...active.values()], meter.rate));
    };

    const worker = async (item, index) => {
        // Runners call this in list order and nothing is awaited before acquire(), so files are
        // queued at the gate in list order
        const release = await gate.acquire(item.size);
        const entry = { name: item.name, loaded: 0, total: item.size };
        active.set(index, entry);
        showStatus();

        try {
            await save(item, (loaded, total) => {
                const delta = Math.max(0, loaded - entry.loaded);
                entry.loaded = loaded;
                entry.total = total || item.size;
                meter.add(delta);
                controller.record(delta, items.length - completed - failed >= controller.limit);
                showStatus();
            });
            completed++;
        } catch (err) {
            failed++;
            failedNames.push(item.label);
            displayErrorMessage(`(${index + 1}/${items.length}) Error downloading ${item.label}: ${err.message ?? err}`);
        } finally {
            active.delete(index);
            release();
        }
    };

    // `max` runners are enough: the gate never admits more than `max` downloads at once
    try {
        await runWithConcurrency(items, max, worker);
    } finally {
        clearStatusMessage(STATUS_KEY);
    }

    // Save what this batch measured. A batch too short to finish one measuring window leaves the
    // previous measurement as it was.
    const result = controller.result;
    if (result) bandwidthProfile = { ...result, measuredAt: performance.now() };

    return { completed, failedNames };
}

// ---------- entry point ----------

/**
 * Downloads the given files, one at a time at first and then as many in parallel as the
 * measured bandwidth can use (at most MAX_CONCURRENCY).
 * @param {Iterable<{name: string, size: number, url: string, path?: string | string[]}>} files
 *   name: saved file name (falls back to the last part of the url)
 *   size: bytes, used for progress and to decide how many run at once (0 or missing = unknown)
 *   url:  download URL, absolute or relative to the page; same-origin, authenticated by cookies
 *   path: folders between the download folder and the file: 'dir/dir2' or ['dir', 'dir2']
 *         (missing = top level). Created as real folders where the browser allows it.
 * @param {{button?: HTMLButtonElement | HTMLElement | Element | null}} [options] button to disable while downloading
 */
export async function downloadFiles(files, { button = null } = {}) {
    if (isDownloading) return;

    // Copied and validated up front, so later changes by the caller do not affect this batch
    const items = [];
    let invalid = 0;
    for (const file of files ?? []) {
        const item = toDownloadItem(file);
        if (item) items.push(item);
        else invalid++;
    }
    if (invalid) displayErrorMessage(`Skipped ${invalid} file(s) without a valid same-origin download URL`);
    if (items.length === 0) return;

    // Set before the first await so a second click cannot start a second batch
    isDownloading = true;
    if (button) button.disabled = true;
    let guardsUnload = false;

    try {
        const strategy = await resolveStrategy(items.length);
        if (!strategy) return;

        if (strategy.mode !== 'folder' && items.some((item) => item.path.length)) {
            // The browser's download manager takes one file name and cannot create folders
            for (const item of items) {
                item.name = [...item.path, item.name].join(FLAT_PATH_SEPARATOR);
                item.path = [];
            }
            displayInfoMessage(
                'This browser cannot create folders, so the folder names are added to each file name.',
                true,
                5000
            );
        }

        // In direct mode the browser owns the downloads, so leaving the page is harmless
        if (strategy.mode !== 'direct') {
            window.addEventListener('beforeunload', warnBeforeUnload);
            guardsUnload = true;
        }

        let result;
        if (strategy.mode === 'folder') {
            const reserved = new Set(); // "<folder>/<name>" claimed in this batch
            const dirCache = new Map(); // "<folder>" -> Promise<FileSystemDirectoryHandle>
            result = await runTracked(items, (data, onProgress) =>
                saveToDirectory(strategy.dirHandle, dirCache, reserved, data, onProgress));
        } else if (strategy.mode === 'sw') {
            result = await runTracked(items, saveViaServiceWorkerWithRefresh);
        } else {
            result = await runDirect(items);
        }
        const { completed, failedNames } = result;

        if (failedNames.length === 0) {
            const where = strategy.mode === 'folder' ? ` in "${strategy.dirHandle.name}"` : '';
            displayInfoMessage(`All downloads ${strategy.mode === 'direct' ? 'started' : 'completed'} (${completed})${where}`);
        } else {
            // Shown last and without a timeout, so it stays even if the per-file errors were closed
            displayErrorMessage(
                `Downloads finished: ${completed} succeeded, ${failedNames.length} failed: ${listNames(failedNames)}`
            );
        }
    } catch (err) {
        displayErrorMessage(`Download failed: ${err.message ?? err}`);
    } finally {
        if (guardsUnload) window.removeEventListener('beforeunload', warnBeforeUnload);
        isDownloading = false;
        if (button) button.disabled = false;
    }
}
