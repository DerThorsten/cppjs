// A service worker that makes the page cross-origin isolated on a host that
// cannot send the headers itself (GitHub Pages): it adds them to every
// response. The build with threads needs that (SharedArrayBuffer).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (event) => {
    const request = event.request;
    if (request.cache === 'only-if-cached' && request.mode !== 'same-origin') {
        return;
    }
    event.respondWith(
        fetch(request).then((response) => {
            if (response.status === 0) {
                return response;  // opaque: nothing to add
            }
            const headers = new Headers(response.headers);
            headers.set('Cross-Origin-Opener-Policy', 'same-origin');
            headers.set('Cross-Origin-Embedder-Policy', 'require-corp');
            headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
            return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
        })
    );
});
