/*
 * MoonlightWeb bridge service worker for the embedded guest player.
 *
 * Adapted from MoonlightWeb's bootstrap service worker (sw.js).
 * MoonlightWeb: Copyright (C) 2026 Bruno Martin <brunoocto@gmail.com>, GPLv3.
 * Changes: scope-prefix handling for a GitHub Pages subpath, requests are
 * forwarded to the embedded page at the rendezvous origin, and the shell-cache
 * part is removed (the client is served as static files by this site).
 *
 * The MoonlightWeb client keeps its own tunnel (WebRTC) inside the page. A
 * service worker cannot hold that tunnel, so every /api/ request (and
 * /version.json) is handed to the page that made it, exactly as MoonlightWeb's
 * own worker does, and the page answers over its tunnel.
 */

const SCOPE_PATH = new URL(self.registration.scope).pathname;
const RENDEZVOUS_ORIGIN = 'https://stream.moonlightweb.top';

/** How long a request may wait for the page to answer before it is given up. */
const CLIENT_TIMEOUT_MS = 30000;

self.addEventListener('install', () => {
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(self.clients.claim());
});

/** The page a request is to be carried by: the one it came from. */
async function pageFor(clientId) {
    const own = clientId ? await self.clients.get(clientId) : null;
    if (own) return own;
    const windows = await self.clients.matchAll({ type: 'window' });
    return windows.length === 1 ? windows[0] : null;
}

/** Ask the page that owns the tunnel to make this request for us. */
async function askThePage(request, clientId) {
    const client = await pageFor(clientId);
    if (!client) return new Response('no page holds the connection', { status: 503 });

    const url = new URL(request.url);
    const target = new URL('/' + url.pathname.slice(SCOPE_PATH.length) + url.search, RENDEZVOUS_ORIGIN);

    const body =
        request.method === 'GET' || request.method === 'HEAD'
            ? null
            : await request.clone().arrayBuffer();

    const headers = [];
    for (const [name, value] of request.headers) {
        const lower = name.toLowerCase();
        // The tunnel sets its own host, origin and cookie headers; the page
        // origin is not the origin the host expects to see.
        if (lower === 'origin' || lower === 'referer' || lower === 'cookie' || lower === 'host' || lower === 'content-length') {
            continue;
        }
        headers.push([name, value]);
    }

    return new Promise((resolve) => {
        const channel = new MessageChannel();
        const timer = setTimeout(
            () => resolve(new Response('the connection did not answer', { status: 504 })),
            CLIENT_TIMEOUT_MS,
        );

        channel.port1.onmessage = (event) => {
            clearTimeout(timer);
            const answer = event.data;
            if (!answer || answer.error) {
                resolve(new Response((answer && answer.error) || 'the connection failed', { status: 502 }));
                return;
            }
            resolve(
                new Response(answer.status === 204 || answer.status === 304 ? null : answer.body, {
                    status: answer.status,
                    headers: answer.headers,
                }),
            );
        };

        client.postMessage(
            {
                type: 'mw-tunnel-request',
                method: request.method,
                url: target.href,
                headers,
                body,
            },
            [channel.port2],
        );
    });
}

self.addEventListener('fetch', (event) => {
    const request = event.request;
    const url = new URL(request.url);
    if (url.origin !== self.location.origin) return;
    if (!url.pathname.startsWith(SCOPE_PATH)) return;

    const rel = url.pathname.slice(SCOPE_PATH.length);
    if (rel !== 'version.json' && !rel.startsWith('api/')) return;

    event.respondWith(askThePage(request, event.clientId));
});
