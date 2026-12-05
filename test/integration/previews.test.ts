// File previews over real HTTP: the host's file route, the hub's preview listener
// (p<label>.localhost, reached here on 127.0.0.1 with the name in the Host header), the link
// resolver, ranges, what is refused, a viewer leaving, and the address after a restart.
import crypto from 'node:crypto';
import fs from 'node:fs';
import nodeHttp from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HostInfo, HubState, PreviewInfo } from '../../src/shared/protocol.ts';
import { eventually, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

let ctx: TestDaemon;
let site: string;
let localId: string;
let data: Buffer;

interface Reply {
  status: number;
  headers: nodeHttp.IncomingHttpHeaders;
  body: Buffer;
}

/** A request to the preview listener as a browser makes it: to 127.0.0.1, naming the preview in Host. */
function previewGet(url: string, headers: Record<string, string> = {}, opts: { method?: string; abortAfter?: number; host?: string; rawPath?: string } = {}): Promise<Reply> {
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = nodeHttp.request(
      // rawPath: sent as written. The URL parser above folds ".." and "%2e%2e" segments away.
      { host: '127.0.0.1', port: Number(u.port), path: opts.rawPath ?? u.pathname + u.search, method: opts.method ?? 'GET', headers: { host: opts.host ?? u.host, ...headers } },
      (res) => {
        const chunks: Buffer[] = [];
        let n = 0;
        res.on('data', (c: Buffer) => {
          chunks.push(c);
          n += c.length;
          if (opts.abortAfter && n >= opts.abortAfter) {
            req.destroy();
            resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) });
          }
        });
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', () => undefined);
      },
    );
    req.on('error', (err) => (opts.abortAfter ? undefined : reject(err)));
    req.end();
  });
}

const mint = (candidates: string[], d: TestDaemon = ctx) =>
  http<PreviewInfo & { error?: string; code?: string }>(d.daemon, 'POST', `/api/machines/${localId}/previews`, { body: { candidates } });

const labelOf = (url: string) => /^http:\/\/p([0-9a-f]{48})\.localhost:\d+\//.exec(url)?.[1];

beforeAll(async () => {
  ctx = await startTestDaemon();
  localId = (await http<HubState>(ctx.daemon, 'GET', '/api/state')).body.localMachineId;
  site = path.join(ctx.workDir, 'site');
  fs.mkdirSync(path.join(site, '.git'), { recursive: true });
  fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><title>page</title><img src="pic.png">');
  fs.writeFileSync(path.join(site, 'pic.png'), Buffer.from('89504e470d0a1a0a', 'hex'));
  data = crypto.randomBytes(1 << 20);
  fs.writeFileSync(path.join(site, 'data.bin'), data);
  fs.writeFileSync(path.join(site, 'big.bin'), Buffer.alloc(48 << 20));
  fs.writeFileSync(path.join(site, '.env'), 'SECRET=1');
  fs.writeFileSync(path.join(site, '.git', 'config'), '[core]');
  fs.writeFileSync(path.join(ctx.workDir, 'outside.txt'), 'outside');
  // Links inside the folder: one to its hidden .git, one to the folder above.
  fs.symlinkSync(path.join(site, '.git'), path.join(site, 'gitlink'), 'junction');
  fs.symlinkSync(ctx.workDir, path.join(site, 'up'), 'junction');
});

afterAll(async () => {
  await ctx?.cleanup();
});

describe('file previews', () => {
  test('the host says it can serve files', async () => {
    const info = await http<HostInfo>(ctx.daemon, 'GET', '/host/v1/info');
    expect(info.body.features).toContain('files');
  });

  test('a page gets its own site, framed only by the UI, and loads the files next to it', async () => {
    const res = await mint([path.join(site, 'index.html')]);
    expect(res.status).toBe(200);
    expect(res.body.kind).toBe('html');
    expect(res.body.scope).toBe('folder');
    expect(ctx.daemon.previewPort).toBeGreaterThan(0);
    expect(res.body.url).toMatch(new RegExp(`^http://p[0-9a-f]{48}\\.localhost:${ctx.daemon.previewPort}/index\\.html$`));
    const page = await previewGet(res.body.url);
    expect(page.status).toBe(200);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expect(page.headers['content-security-policy']).toBe(`frame-ancestors http://127.0.0.1:${ctx.daemon.port} http://localhost:${ctx.daemon.port}`);
    expect(page.headers['x-content-type-options']).toBe('nosniff');
    expect(page.headers['referrer-policy']).toBe('no-referrer');
    expect(page.headers['set-cookie']).toBeUndefined();
    expect(page.body.toString()).toContain('<title>page</title>');
    const pic = await previewGet(res.body.url.replace('index.html', 'pic.png'));
    expect(pic.status).toBe(200);
    expect(pic.headers['content-type']).toBe('image/png');
  });

  test('the link resolver keeps the longest candidate that is a file, and reads file URLs', async () => {
    const index = path.join(site, 'index.html');
    const joined = await mint([`${index}Worked`, index, index.slice(0, -4)]);
    expect(joined.status).toBe(200);
    expect(joined.body.path).toBe(fs.realpathSync.native(index));
    const fromUrl = await mint([pathToFileURL(index).href]);
    expect(fromUrl.body.path).toBe(joined.body.path);
    // Same folder, same address.
    expect(fromUrl.body.url).toBe(joined.body.url);
    const missing = await mint([path.join(site, 'nope.html')]);
    expect(missing.status).toBe(404);
    expect(missing.body.code).toBe('file-not-found');
    expect((await mint([])).status).toBe(400);
  });

  test('byte ranges, revalidation and HEAD, as video needs', async () => {
    const url = (await mint([path.join(site, 'data.bin')])).body.url;
    const part = await previewGet(url, { range: 'bytes=100-199' });
    expect(part.status).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 100-199/${data.length}`);
    expect(part.body.equals(data.subarray(100, 200))).toBe(true);
    const tail = await previewGet(url, { range: 'bytes=-10' });
    expect(tail.body.equals(data.subarray(data.length - 10))).toBe(true);
    expect((await previewGet(url, { range: `bytes=${data.length}-` })).status).toBe(416);
    const several = await previewGet(url, { range: 'bytes=0-1,5-6' });
    expect(several.status).toBe(200);
    expect(several.body.length).toBe(data.length);
    const etag = several.headers.etag as string;
    expect((await previewGet(url, { 'if-none-match': etag })).status).toBe(304);
    const head = await previewGet(url, {}, { method: 'HEAD' });
    expect(head.status).toBe(200);
    expect(Number(head.headers['content-length'])).toBe(data.length);
    expect(head.body.length).toBe(0);
    // An unknown kind downloads instead of being shown.
    expect(head.headers['content-disposition']).toMatch(/^attachment/);
  });

  test('hidden files, links out of the folder, odd names and foreign hosts are refused', async () => {
    const url = (await mint([path.join(site, 'index.html')])).body.url;
    const base = url.replace(/index\.html$/, '');
    for (const rel of ['.env', '.git/config', 'gitlink/config', 'up/outside.txt', '..%2Foutside.txt', '..%5Coutside.txt', 'index.html:stream', 'nope.html']) {
      expect((await previewGet(base + rel)).status, rel).toBe(404);
    }
    // Dot segments have to be sent as written to reach the listener at all.
    for (const rawPath of ['/%2e%2e/outside.txt', '/../outside.txt', '/x/%2E%2E/%2e%2e/outside.txt', '/..%2f..%2foutside.txt']) {
      expect((await previewGet(url, {}, { rawPath })).status, rawPath).toBe(404);
    }
    expect((await previewGet(url, {}, { rawPath: '/index.html' })).status).toBe(200);
    expect((await previewGet(url, {}, { host: `127.0.0.1:${ctx.daemon.previewPort}` })).status).toBe(421);
    expect((await previewGet(url, {}, { host: `p${'0'.repeat(48)}.localhost:${ctx.daemon.previewPort}` })).status).toBe(404);
    expect((await previewGet(url, {}, { method: 'POST' })).status).toBe(405);
    // The host enforces a single-file grant too.
    const only = await http(ctx.daemon, 'GET', `/host/v1/files?root=${encodeURIComponent(site)}&path=pic.png&only=index.html`);
    expect(only.status).toBe(404);
  });

  test('a viewer that leaves stops the transfer', async () => {
    const url = (await mint([path.join(site, 'big.bin')])).body.url;
    const r = await previewGet(url, {}, { abortAfter: 64 * 1024 });
    // The transfer had started (an error answer is short as well), and it was cut short.
    expect(r.status).toBe(200);
    expect(r.body.length).toBeGreaterThanOrEqual(64 * 1024);
    expect(r.body.length).toBeLessThan(48 << 20);
    await eventually(() => ctx.daemon.previewStreams() === 0, 5_000, 'no transfer left open');
  });

  test('a busy preview port does not stop the service; previews say they are unavailable', async () => {
    const blocker = nodeHttp.createServer();
    await new Promise<void>((resolve) => blocker.listen(0, '127.0.0.1', () => resolve()));
    const busy = (blocker.address() as { port: number }).port;
    const home = fs.mkdtempSync(path.join(path.dirname(ctx.home), 'asterism-busy-'));
    fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ bindTailscale: false, previewPort: busy }));
    const other = await startTestDaemon({ home });
    try {
      expect((await http(other.daemon, 'GET', '/healthz')).status).toBe(200);
      expect(other.daemon.previewPort).toBe(0);
      const id = (await http<HubState>(other.daemon, 'GET', '/api/state')).body.localMachineId;
      const res = await http<{ code?: string }>(other.daemon, 'POST', `/api/machines/${id}/previews`, { body: { candidates: [path.join(site, 'index.html')] } });
      expect(res.status).toBe(503);
      expect(res.body.code).toBe('previews-unavailable');
    } finally {
      await other.cleanup();
      blocker.close();
    }
  });

  test('the address stays the same after a restart, and answers once opened again', async () => {
    const first = (await mint([path.join(site, 'index.html')])).body.url;
    await ctx.close();
    ctx = await startTestDaemon({ home: ctx.home });
    const port = ctx.daemon.previewPort;
    const stale = first.replace(/:\d+\//, `:${port}/`);
    expect((await previewGet(stale)).status).toBe(404);
    const again = (await mint([path.join(site, 'index.html')])).body.url;
    expect(labelOf(again)).toBe(labelOf(first));
    expect((await previewGet(again)).status).toBe(200);
  });
});
