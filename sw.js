/**
 * Cine Party Service Worker
 * Intercepts requests to /__dav__/* and forwards them to the real WebDAV
 * server with Authorization headers.
 */

let credentials = null;
let credentialsResolvers = []; // Pending fetch handlers waiting for creds

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'set-credentials') {
    credentials = event.data.credentials;
    console.log('[SW] Credentials received');
    // Resolve any pending fetches
    const resolvers = credentialsResolvers;
    credentialsResolvers = [];
    for (const r of resolvers) r();
    if (event.source) {
      event.source.postMessage({ type: 'credentials-set' });
    }
  } else if (event.data && event.data.type === 'clear-credentials') {
    credentials = null;
  } else if (event.data && event.data.type === 'ping') {
    if (event.source) {
      event.source.postMessage({ type: 'pong' });
    }
  }
});

// Wait up to 5 seconds for credentials to arrive
function waitForCredentials() {
  if (credentials) return Promise.resolve();
  return new Promise((resolve) => {
    const timeout = setTimeout(() => {
      // Remove ourselves from resolvers list
      const idx = credentialsResolvers.indexOf(resolve);
      if (idx >= 0) credentialsResolvers.splice(idx, 1);
      resolve();
    }, 5000);
    credentialsResolvers.push(() => {
      clearTimeout(timeout);
      resolve();
    });
  });
}

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (!url.pathname.startsWith('/__dav__/')) return;
  event.respondWith(handleDavFetch(event.request, url));
});

// Debug breadcrumbs for the page's ?debug=1 overlay. Never include the
// target URL or credentials — only status, range and timing.
async function swLog(msg) {
  const cs = await self.clients.matchAll({ type: 'window' });
  for (const c of cs) c.postMessage({ type: 'sw-log', msg });
}

async function handleDavFetch(request, url) {
  // Credentials live only in memory. Mobile Chrome kills an idle SW after
  // ~30s and restarts it on the next fetch (the video's next range request),
  // so a restarted SW has none. Ask the open page(s) to resend instead of
  // failing every request from here on.
  if (!credentials) {
    swLog('no credentials (SW restarted?) — asking page');
    const cs = await self.clients.matchAll({ type: 'window' });
    for (const c of cs) c.postMessage({ type: 'need-credentials' });
    await waitForCredentials();
  }
  if (!credentials) {
    swLog('credentials timeout → 503');
    return new Response('SW: credentials timeout', { status: 503 });
  }
  const t0 = Date.now();
  const range = request.headers.get('range') || 'none';

  // Strip prefix and decode each segment, then re-encode safely for outgoing URL
  const rawPath = url.pathname.replace(/^\/__dav__/, '');
  const decodedSegments = rawPath.split('/').map(seg => {
    try { return decodeURIComponent(seg); } catch { return seg; }
  });
  const safeOutgoingPath = decodedSegments
    .map(seg => seg ? encodeURIComponent(seg) : '')
    .join('/');

  const targetUrl = credentials.origin + safeOutgoingPath + url.search;
  // Don't log the target URL on every range request — DevTools console is
  // visible to anyone on the device, and a movie generates thousands of
  // chunks. SETUP.md §7 promises a low-trace UX; honour it.

  const headers = new Headers();
  for (const [key, value] of request.headers.entries()) {
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'authorization' || lowerKey === 'host' || lowerKey === 'origin') continue;
    headers.set(key, value);
  }
  headers.set('Authorization', 'Basic ' + btoa(credentials.user + ':' + credentials.pass));

  try {
    const response = await fetch(targetUrl, {
      method: request.method,
      headers,
      body: ['GET', 'HEAD'].includes(request.method) ? undefined : request.body,
      mode: 'cors',
      credentials: 'omit',
      redirect: 'follow',
    });

    swLog(`${request.method} range=${range} → ${response.status} in ${Date.now() - t0}ms`);
    const newHeaders = new Headers(response.headers);

    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: newHeaders,
    });
  } catch (err) {
    console.warn('[SW] fetch error:', err.message);
    swLog(`range=${range} → fetch error after ${Date.now() - t0}ms: ${err.name}`);
    // Don't echo err.message into the response body — upstream errors can
    // contain URLs or other detail readable by the page.
    return new Response('SW: upstream error', { status: 502 });
  }
}

