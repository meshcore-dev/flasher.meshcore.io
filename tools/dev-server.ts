// Serves every site from domains.json locally, as http://<first part of the domain>.meshcore.local:8080
// e.g. zephcore-hu.meshcore.dev -> http://zephcore-hu.meshcore.local:8080
//
//   deno run -A tools/dev-server.ts           start
//   deno run -A tools/dev-server.ts hosts     print the lines for /etc/hosts
//
// Behaves like the production nginx (flasher-common.conf).
// The backend is started from ../MeshCoreGithubHelper (or $BACKEND_DIR), unless one already runs on port 8800.
import { serveFile } from 'jsr:@std/http@1/file-server';
import { fromFileUrl, join, normalize } from 'jsr:@std/path@1';

const root = fromFileUrl(new URL('..', import.meta.url));
const backendDir = Deno.env.get('BACKEND_DIR') ?? join(root, '../MeshCoreGithubHelper');
const backend = 'http://127.0.0.1:8800';
const port = 8080;

const toLocal = (domain: string) => `${domain.split('.')[0]}.meshcore.local`;
const readDomains = async (): Promise<Record<string, string>> => JSON.parse(await Deno.readTextFile(join(root, 'domains.json')));
const localDomains = async () => Object.keys(await readDomains()).filter(name => name !== 'default').map(toLocal);

async function startBackend() {
  try {
    (await Deno.connect({ hostname: '127.0.0.1', port: 8800 })).close();
    console.log(`using the backend already running on ${backend}`);
    return;
  }
  catch { /* not running */ }

  const child = new Deno.Command('deno', { args: ['task', 'start'], cwd: backendDir }).spawn();
  child.status.then(({ code }) => console.error(`backend stopped (${code})`));
  for(const signal of ['SIGINT', 'SIGTERM'] as const) {
    Deno.addSignalListener(signal, () => {
      try { child.kill('SIGTERM') } catch { /* already gone */ }
      Deno.exit();
    });
  }
}

const staticFile = /\.(?:js|css|json|svg|png|jpg|ico|woff2?|pdf|zip|bin|uf2|hex)$/i;

async function handle(req: Request) {
  const url = new URL(req.url);
  if(/^\/releases(\/|$)/.test(url.pathname)) {
    return await fetch(`${backend}${url.pathname}${url.search}`, { method: req.method })
      .catch(() => new Response('502: backend is not running', { status: 502 }));
  }

  // the local names are added to the real ones
  if(url.pathname === '/domains.json') {
    const domains = await readDomains();
    const local = Object.entries(domains).filter(([name]) => name !== 'default').map(([name, config]) => [toLocal(name), config]);
    return Response.json({ ...domains, ...Object.fromEntries(local) });
  }

  let path: string;
  try {
    path = normalize(decodeURIComponent(url.pathname));
  }
  catch {
    return new Response('400: Bad request', { status: 400 });
  }
  if(path.includes('/.')) return new Response('403: Forbidden', { status: 403 });

  // paths of the app (/<device>/<role>/<version>, /console) get index.html, missing files a 404
  const res = await serveFile(req, join(root, staticFile.test(path) ? path : 'index.html'));
  res.headers.set('Cache-Control', 'no-cache');
  return res;
}

if(Deno.args[0] === 'hosts') {
  // both address families: without ::1 macOS may look for .local names on the network first, which takes seconds
  const names = (await localDomains()).join(' ');
  console.log(`127.0.0.1 ${names}\n::1 ${names}`);
}
else {
  await startBackend();
  for(const hostname of ['127.0.0.1', '::1']) Deno.serve({ hostname, port, onListen() {} }, handle);
  for(const name of await localDomains()) console.log(`http://${name}:${port}`);
}
