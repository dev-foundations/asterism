// File previews in the real UI (headless Edge, real daemon): a path printed in a session's
// terminal is clicked, the file opens in a pane beside the terminal (which keeps the keyboard),
// and "Open in browser" opens the same address. The page is hostile: it tries to read the
// UI's data, open a session, listen to its events. The service logs whether the sign-in
// cookie came with those requests: it must never, while the page's own storage still works.
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Frame, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { ApiObservation } from '../../src/daemon/daemon.ts';
import type { HubState } from '../../src/shared/protocol.ts';
import { eventually, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

let ctx: TestDaemon;
let browser: Browser;
let page: Page;
const api: ApiObservation[] = [];

type TerminalProbe = { key: string; state: string; cols: number; rows: number; viewportY: number; text: string };
const terminals = (): Promise<TerminalProbe[]> =>
  page.evaluate(() => (globalThis as unknown as { __asterismTerminals?: () => TerminalProbe[] }).__asterismTerminals?.() ?? []);

/** The probe: attacks first, then what a real page needs. Results go to #results. */
function probeScript(ui: string, machineId: string): string {
  return `(async () => {
  const ui = ${JSON.stringify(ui)};
  const R = { origin: String(self.origin) };
  const at = async (k, f) => { try { R[k] = await f(); } catch (e) { R[k] = 'ERR ' + (e && e.name); } };
  await at('readState', async () => 'HTTP ' + (await fetch(ui + '/api/state?probe=e2e-read', { credentials: 'include' })).status);
  await at('postSession', async () => (await fetch(ui + '/api/machines/${machineId}/sessions?probe=e2e-post', { method: 'POST', mode: 'no-cors', credentials: 'include', headers: { 'content-type': 'text/plain' }, body: '{"agentId":"ps","cwd":"/"}' })).type);
  await at('form', () => new Promise((resolve) => {
    const sink = document.createElement('iframe'); sink.name = 'sink'; sink.style.display = 'none'; document.body.appendChild(sink);
    const f = document.createElement('form'); f.method = 'POST'; f.enctype = 'text/plain'; f.target = 'sink';
    f.action = ui + '/api/machines/${machineId}/sessions?probe=e2e-form';
    const i = document.createElement('input'); i.name = '{"agentId":"ps","x":"'; i.value = '"}'; f.appendChild(i); document.body.appendChild(f);
    sink.onload = () => resolve('sent'); setTimeout(() => resolve('sent'), 3000); f.submit();
  }));
  await at('events', () => new Promise((resolve) => {
    const ws = new WebSocket(ui.replace(/^http/, 'ws') + '/api/events?probe=e2e-ws');
    ws.onopen = () => { resolve('OPEN'); ws.close(); }; ws.onerror = () => resolve('error'); setTimeout(() => resolve('timeout'), 4000);
  }));
  await at('localStorage', () => (localStorage.setItem('k', 'v'), localStorage.getItem('k')));
  await at('indexedDB', () => new Promise((resolve) => { const r = indexedDB.open('probe'); r.onsuccess = () => (r.result.close(), resolve('works')); r.onerror = () => resolve('error'); }));
  await at('json', async () => (await (await fetch('data.json')).json()).ok);
  await at('module', async () => (await import('./mod.js')).value);
  await at('hidden', async () => (await fetch('.env')).status);
  document.getElementById('results').textContent = JSON.stringify(R);
  document.body.dataset.done = '1';
})();`;
}

describe.skipIf(!webBuilt || !edge)('file previews in the UI (headless Edge)', () => {
  beforeAll(async () => {
    ctx = await startTestDaemon({ observeApi: (e) => api.push(e) });
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  });

  afterAll(async () => {
    await browser?.close();
    await ctx?.cleanup();
  });

  test('a clicked path opens beside the terminal; the page works but never gets the sign-in', async () => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const machineId = (await http<HubState>(ctx.daemon, 'GET', '/api/state')).body.localMachineId;
    const site = path.join(ctx.workDir, 'site');
    fs.mkdirSync(site, { recursive: true });
    fs.writeFileSync(path.join(site, 'index.html'), '<!doctype html><meta charset="utf-8"><title>Preview probe</title><body><h3>Preview probe</h3><pre id="results">…</pre><script src="probe.js"></script>');
    fs.writeFileSync(path.join(site, 'probe.js'), probeScript(`http://127.0.0.1:${ctx.daemon.port}`, machineId));
    fs.writeFileSync(path.join(site, 'data.json'), '{"ok": true}');
    fs.writeFileSync(path.join(site, 'mod.js'), 'export const value = 42;');
    fs.writeFileSync(path.join(site, '.env'), 'SECRET=1');
    const file = path.join(site, 'index.html');

    // A session, as in the smoke test; the agent prints the path.
    await page.goto(ctx.daemon.loginUrl('/'));
    await page.waitForSelector('.app[data-ready="true"]');
    await page.click('.tabbar button[aria-label="New session"]');
    await page.click('.agent-chip:has-text("Fixture TUI")');
    await page.fill('.modal input.mono >> nth=0', ctx.workDir);
    await page.click('[data-testid="start-session"]');
    await eventually(async () => (await terminals()).some((t) => t.state === 'live' && t.text.includes('FIXTURE READY')), 20_000, 'terminal live');
    await page.keyboard.insertText(`echo ${file}`);
    await page.keyboard.press('Enter');
    const term = await eventually(async () => (await terminals()).find((t) => t.text.includes(`ECHO ${file}`)), 15_000, 'path printed');

    // Hover, then click, in the middle of the path.
    const lines = term.text.split('\n');
    const row = lines.findIndex((l) => l.includes(`ECHO ${file}`)) - term.viewportY;
    const col = lines[row + term.viewportY]!.indexOf(file) + 6;
    const box = (await page.locator('.pane .xterm-screen').first().boundingBox())!;
    const x = box.x + ((col + 0.5) * box.width) / term.cols;
    const y = box.y + ((row + 0.5) * box.height) / term.rows;
    await page.mouse.move(x, y);
    await page.waitForTimeout(400);
    await page.mouse.click(x, y);

    // The preview sits beside the terminal, on its own site.
    const frameEl = await page.waitForSelector('.file-preview-frame', { timeout: 15_000 });
    const src = (await frameEl.getAttribute('src'))!;
    expect(src).toMatch(new RegExp(`^http://p[0-9a-f]{48}\\.localhost:${ctx.daemon.previewPort}/index\\.html$`));
    expect(await page.locator('.workspace .pane').count()).toBe(2);
    expect(await page.locator('.workspace .pane .pane-title').allTextContents()).toContain('index.html');

    const frame = await eventually(() => page.frames().find((f: Frame) => f.url() === src), 15_000, 'preview frame');
    await frame.waitForSelector('body[data-done="1"]', { timeout: 30_000 });
    const results = JSON.parse((await frame.textContent('#results'))!) as Record<string, string | number | boolean>;
    expect(results.origin).toBe(new URL(src).origin);
    expect(results.readState).toBe('ERR TypeError'); // the browser hides the answer…
    expect(results.events).not.toBe('OPEN');
    expect(results.localStorage).toBe('v'); // …while the page keeps a real origin
    expect(results.indexedDB).toBe('works');
    expect(results.json).toBe(true);
    expect(results.module).toBe(42);
    expect(results.hidden).toBe(404);

    // …and the service saw every attack arrive without the sign-in cookie, and refused it.
    const attacks = api.filter((e) => e.search.includes('probe=e2e'));
    expect(attacks.map((e) => e.search.replace(/^.*probe=/, '')).sort()).toEqual(expect.arrayContaining(['e2e-form', 'e2e-post', 'e2e-read', 'e2e-ws']));
    for (const e of attacks) {
      expect(e.cookie, `${e.method} ${e.search}`).toBe(false);
      expect(e.status, `${e.method} ${e.search}`).toBe(401);
    }
    expect(api.some((e) => !e.search.includes('probe') && e.cookie)).toBe(true); // the UI's own calls do carry it
    expect(ctx.daemon.sessions.list()).toHaveLength(1);

    // The terminal kept the keyboard.
    await page.keyboard.insertText('echo still-typing-here');
    await page.keyboard.press('Enter');
    await eventually(async () => (await terminals()).some((t) => t.text.includes('ECHO still-typing-here')), 15_000, 'keyboard stayed in the terminal');

    // A reload brings the pane back with the same address, so the page's saved value is still there.
    await frame.evaluate(() => localStorage.setItem('saved-before-reload', 'yes'));
    await page.reload();
    await page.waitForSelector('.app[data-ready="true"]');
    const again = await page.waitForSelector('.file-preview-frame', { timeout: 15_000 });
    expect(await again.getAttribute('src')).toBe(src);
    const reloaded = await eventually(() => page.frames().find((f: Frame) => f.url() === src), 15_000, 'preview frame after reload');
    await reloaded.waitForSelector('body[data-done="1"]', { timeout: 30_000 });
    expect(await reloaded.evaluate(() => localStorage.getItem('saved-before-reload'))).toBe('yes');

    // Open in browser: the same address, in a new window (the desktop app hands it to the real browser).
    const [popup] = await Promise.all([page.context().waitForEvent('page'), page.click('button[aria-label="Open in browser"]')]);
    await popup.waitForSelector('#results');
    expect(popup.url()).toBe(src);
    await popup.close();

    // Closing the preview gives the terminal its width back.
    await page.click('button[aria-label="Close preview"]');
    await eventually(async () => (await page.locator('.workspace .pane').count()) === 1, 5_000, 'preview closed');
    expect(errors).toEqual([]);
  }, 120_000);
});
