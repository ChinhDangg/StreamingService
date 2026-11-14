// download-sw.js
// Served at /static/js/file-manager/download-sw.js and registered by download-handler.js with a
// scope below its own directory, so no Service-Worker-Allowed header is needed and it does not
// conflict with any other service worker.

const PREFIX = new URL(self.registration.scope).pathname; // e.g. /static/js/file-manager/__download__/
const READ_AHEAD_BYTES = 2 * 1024 * 1024; // max RAM buffer per download; also how early 'done' can fire
const PROGRESS_INTERVAL_MS = 500;         // progress doubles as a heartbeat for the page
const UPSTREAM_STALL_MS = 60_000;         // fail if the server sends nothing for this long
const PENDING_TTL_MS = 60_000;            // drop a registered download whose iframe never arrived

const pending = new Map(); // id -> job waiting for its iframe request

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('message', (event) => {
    const msg = event.data;
    if (!msg || typeof msg !== 'object') return;

    // 'keep-alive' messages need no handling; receiving them extends the worker's lifetime
    if (msg.type !== 'register-download') return;

    const port = event.ports[0];
    if (!port) return;
    if (typeof msg.id !== 'string' || typeof msg.url !== 'string') {
        port.postMessage({ type: 'error', message: 'Invalid download request' });
        port.close();
        return;
    }

    const job = {
        id: msg.id,
        url: msg.url,
        name: typeof msg.name === 'string' && msg.name ? msg.name : 'download',
        size: Number(msg.size) || 0,
        port,
        abort: null, // set once streaming starts
        expiry: null,
    };

    const dropPending = () => {
        clearTimeout(job.expiry);
        if (pending.get(job.id) === job) pending.delete(job.id);
        port.close();
    };

    job.expiry = setTimeout(dropPending, PENDING_TTL_MS);
    port.onmessage = ({ data }) => {
        if (data?.type !== 'abort') return;
        if (job.abort) job.abort();
        else dropPending();
    };

    pending.set(job.id, job);
    port.postMessage({ type: 'registered' });
});

self.addEventListener('fetch', (event) => {
    const url = new URL(event.request.url);
    if (url.origin !== self.location.origin || !url.pathname.startsWith(PREFIX)) return;

    let id;
    try {
        id = decodeURIComponent(url.pathname.slice(PREFIX.length));
    } catch {
        event.respondWith(new Response('Malformed download id', { status: 400 }));
        return;
    }

    const job = pending.get(id);
    if (!job) {
        event.respondWith(new Response('Download expired or unknown', { status: 404 }));
        return;
    }
    pending.delete(id);
    clearTimeout(job.expiry);
    event.respondWith(streamDownload(job));
});

function contentDisposition(name) {
    const asciiFallback = name.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    // encodeURIComponent leaves ' ( ) * unescaped, which RFC 5987 does not allow in filename*
    const encoded = encodeURIComponent(name).replace(
        /['()*]/g,
        (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase()
    );
    return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

// Rejects if the upstream sends nothing for `ms`. This measures the network only, so a download
// that the user paused in the browser (no reads requested) is not treated as stalled.
function readWithTimeout(reader, ms) {
    let timer;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('No data received from server (stalled)')), ms);
    });
    return Promise.race([reader.read(), timeout]).finally(() => clearTimeout(timer));
}

async function streamDownload(job) {
    const { port, url, name, size } = job;
    const upstreamAbort = new AbortController();
    let streamController = null;
    let ticker = null;
    let finished = false;
    let abortReason = null;
    let loaded = 0;
    let total = size;

    const finish = (type, extra = {}) => {
        if (finished) return;
        finished = true;
        clearInterval(ticker);
        port.postMessage({ type, ...extra });
        port.close();
    };

    const abortUpstream = (reason) => {
        abortReason ??= reason;
        upstreamAbort.abort();
    };

    // Requested by the page (port 'abort' message)
    job.abort = () => {
        abortUpstream('Download aborted');
        try {
            streamController?.error(new Error('Download aborted'));
        } catch {
            // stream already closed or errored
        }
        finish('error', { message: 'Download aborted' });
    };

    // Sent on a timer, not per chunk, so the page can tell "worker alive but browser paused"
    // apart from "worker gone". The page answers these with keep-alive messages.
    port.postMessage({ type: 'started' });
    ticker = setInterval(
        () => port.postMessage({ type: 'progress', loaded, total }),
        PROGRESS_INTERVAL_MS
    );

    let upstream;
    const connectTimer = setTimeout(
        () => abortUpstream('Server did not respond (timed out)'),
        UPSTREAM_STALL_MS
    );
    try {
        upstream = await fetch(url, { credentials: 'include', signal: upstreamAbort.signal });
    } catch (err) {
        finish('error', { message: abortReason ?? `Network error: ${err.message ?? err}` });
        return new Response('Upstream fetch failed', { status: 502 });
    } finally {
        clearTimeout(connectTimer);
    }

    if (!upstream.ok || !upstream.body) {
        abortUpstream('Upstream error');
        // status lets the page tell an expired login (401) apart from other failures
        finish('error', { message: `HTTP ${upstream.status}`, status: upstream.status });
        return new Response('Upstream error', { status: upstream.status || 502 });
    }

    // Content-Length is the compressed size when Content-Encoding is set, so it is not usable then
    const contentLength = Number(upstream.headers.get('Content-Length')) || 0;
    const isEncoded = Boolean(upstream.headers.get('Content-Encoding'));
    const exactLength = isEncoded ? 0 : contentLength;
    total = exactLength || size;

    const reader = upstream.body.getReader();

    // Pull-based stream: only reads from network when the browser's download
    // consumer wants more data, so memory stays near READ_AHEAD_BYTES.
    const body = new ReadableStream(
        {
            start(controller) {
                streamController = controller;
            },
            async pull(controller) {
                try {
                    const { done, value } = await readWithTimeout(reader, UPSTREAM_STALL_MS);
                    if (done) {
                        controller.close();
                        finish('done', { loaded, total });
                        return;
                    }
                    loaded += value.byteLength;
                    controller.enqueue(value);
                } catch (err) {
                    abortUpstream(`Stream error: ${err.message ?? err}`);
                    try {
                        controller.error(err);
                    } catch {
                        // already errored by job.abort()
                    }
                    finish('error', { message: abortReason });
                }
            },
            cancel() {
                abortUpstream('Download cancelled in browser');
                finish('error', { message: 'Download cancelled in browser' });
            },
        },
        new ByteLengthQueuingStrategy({ highWaterMark: READ_AHEAD_BYTES })
    );

    const responseHeaders = new Headers({
        'Content-Type': 'application/octet-stream',
        'Content-Disposition': contentDisposition(name),
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'",
    });
    // Only forward a length the upstream actually reported; a wrong value would break the download
    if (exactLength) responseHeaders.set('Content-Length', String(exactLength));

    return new Response(body, { headers: responseHeaders });
}
