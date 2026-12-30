import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type RequestListener, type ServerResponse } from 'node:http';
import { onTestFinished } from 'vitest';

/**
 * Answers every navigation from its cache, so no request reaches Chrome's network
 * rules. While the page opens, it starts navigations that bring no page, which
 * cancels any other navigation of the tab.
 */
const OFFLINE_WORKER = `
  const elsewhere = new URL('/nothing', location.href.replace('cached.', 'safe.'));
  const page = \`<title>opened offline</title><script>
    for (let ms = 0; ms < 150; ms += 5) setTimeout(() => { location.href = '\${elsewhere}'; }, ms);
  </script>\`;
  addEventListener('install', (event) => event.waitUntil(skipWaiting()));
  addEventListener('activate', (event) => event.waitUntil(clients.claim()));
  addEventListener('fetch', (event) => event.respondWith(
    new Response(page, { headers: { 'content-type': 'text/html' } }),
  ));
`;

const REGISTER_WORKER = `<script>
  navigator.serviceWorker.register('/worker.js')
    .then(() => navigator.serviceWorker.ready)
    .then(() => { document.title = 'installed'; });
</script>`;

/** Pages that go on loading until someone asks for /break. */
const unfinished = new Set<ServerResponse>();

const respond: RequestListener = (request, response) => {
  const { pathname, searchParams } = new URL(request.url ?? '/', 'http://localhost');
  const to = searchParams.get('to') ?? '';
  if (pathname === '/redirect') return response.writeHead(302, { location: to }).end();
  if (pathname === '/nothing') return response.writeHead(204).end();
  if (pathname === '/unfinished') {
    unfinished.add(response);
    return response
      .writeHead(200, { 'content-type': 'text/html' })
      .write('<title>unfinished</title>');
  }
  if (pathname === '/break') {
    for (const page of unfinished) page.destroy();
    unfinished.clear();
  }
  if (pathname === '/worker.js') {
    return response.writeHead(200, { 'content-type': 'text/javascript' }).end(OFFLINE_WORKER);
  }
  const pages: Record<string, string> = {
    '/install': REGISTER_WORKER,
    '/link': `<a href="${to}">open</a> <a target="_blank" href="${to}">open in a new tab</a>`,
    '/frame': `<iframe src="${to}"></iframe>`,
  };
  return response
    .writeHead(200, { 'content-type': 'text/html' })
    .end(pages[pathname] ?? '<title>opened</title>');
};

/** Starts one server that plays every site for the running test and returns how to address them. */
export async function startSites(): Promise<
  (host: string, path?: string, to?: string) => string
> {
  const server = createServer(respond).listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(() => {
    server.close();
    server.closeAllConnections();
  });

  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return (host, path = '/', to) => {
    const url = new URL(path, `http://${host}:${address.port}`);
    if (to) url.searchParams.set('to', to);
    return url.href;
  };
}
