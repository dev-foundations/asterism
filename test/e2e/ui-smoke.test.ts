// UI smoke test: the real built UI in headless Microsoft Edge, against a real daemon.
// Creates a session from the New session dialog, types into the terminal, reloads the
// page, and checks that the same session and screen come back. Also covers the side
// panels (hide, resize, remembered), one resize per divider drag, the theme, and the
// New session dialog once a second machine is added (last: it changes the machine list).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodePairingCode, type HubState, type MachineView } from '../../src/shared/protocol.ts';
import { eventually, http, sleep, startTestDaemon, type TestDaemon } from '../helpers.ts';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

let ctx: TestDaemon;
/** A second machine, started by the last test. */
let remote: TestDaemon | undefined;
let browser: Browser;
let page: Page;
/** Resize requests the page sent to the service, with the terminal connection they went to. */
const resizeFrames: { url: string; payload: string }[] = [];

type TerminalProbe = { key: string; state: string; cols: number; rows: number; text: string };

async function terminals(p: Page = page): Promise<TerminalProbe[]> {
  return p.evaluate(() => (globalThis as unknown as { __asterismTerminals?: () => TerminalProbe[] }).__asterismTerminals?.() ?? []);
}

/** The size each program last reported ("SIZE 120x30" from the fixture). */
async function reportedSizes(): Promise<string[]> {
  return (await terminals()).map((t) => t.text.split('\n').filter((l) => l.startsWith('SIZE ') || l.includes('FIXTURE READY')).pop() ?? '');
}

/**
 * Resize requests the page sends while `action` runs. Counting what the page sends is exact;
 * counting the program's SIZE lines is not, because the console may repaint them.
 */
async function resizesDuring(action: () => Promise<void>): Promise<{ url: string; payload: string }[]> {
  await sleep(600);
  const mark = resizeFrames.length;
  await action();
  await sleep(900);
  return resizeFrames.slice(mark);
}

/** A slow drag with pauses, like a person: a fast synthetic drag would resize once anyway. */
async function slowDrag(selector: string, dx: number, dy = 0): Promise<void> {
  const box = (await page.locator(selector).boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + Math.min(box.height / 2, 200);
  await page.mouse.move(x, y);
  await page.mouse.down();
  for (let i = 1; i <= 5; i++) {
    await page.mouse.move(x + (dx * i) / 5, y + (dy * i) / 5, { steps: 3 });
    await sleep(160);
  }
  await page.mouse.up();
}

describe.skipIf(!webBuilt || !edge)('UI smoke test (headless Edge)', () => {
  beforeAll(async () => {
    ctx = await startTestDaemon();
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
    page.on('websocket', (ws) => {
      ws.on('framesent', (f) => {
        const text = typeof f.payload === 'string' ? f.payload : '';
        if (text.includes('"type":"resize"')) resizeFrames.push({ url: ws.url(), payload: text });
      });
    });
  });

  afterAll(async () => {
    await browser?.close();
    await remote?.cleanup();
    await ctx?.cleanup();
  });

  test('sign in, create a session, type, reload, and find it still running', async () => {
    const errors: string[] = [];
    const workspaceCalls: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    page.on('request', (r) => {
      if (r.url().includes('/api/workspace')) workspaceCalls.push(`${r.method()} ${r.postData()?.slice(0, 160) ?? ''}`);
    });
    page.on('response', (r) => {
      if (r.url().includes('/api/workspace')) void r.text().then((t) => workspaceCalls.push(`  <- ${r.status()} ${t.slice(0, 160)}`), () => undefined);
    });

    // The app opens on the Sessions page.
    await page.goto(ctx.daemon.loginUrl('/'));
    await page.waitForSelector('.app[data-ready="true"]');
    await page.waitForSelector('[data-testid="panel-left"]');

    // New session dialog: the minimum first (agent, folder), then the name under Advanced options.
    await page.click('.tabbar button[aria-label="New session"]');
    await page.waitForSelector('.modal >> text=Fixture TUI');
    // The folder field has the keyboard, so Enter would start the session right away.
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('ns-folder');
    await page.click('.agent-chip:has-text("Fixture TUI")');
    await page.fill('.modal input.mono >> nth=0', ctx.workDir);
    await page.click('.modal button.disclosure');
    await page.fill('.modal input[placeholder^="Fixture TUI"]', 'ui-smoke');
    await page.fill('#ns-project', 'smoke-project');
    await page.click('[data-testid="start-session"]');

    // It opens in the workspace and the terminal goes live.
    await page.waitForSelector('.pane .pane-title >> text=ui-smoke');
    await eventually(async () => (await terminals()).some((t) => t.state === 'live' && t.text.includes('FIXTURE READY')), 20_000, 'terminal live');

    // No click: the session just created from the dialog must have the keyboard focus.
    await page.keyboard.type('echo typed-in-the-browser');
    await page.keyboard.press('Enter');
    await eventually(async () => (await terminals()).some((t) => t.text.includes('ECHO typed-in-the-browser')), 15_000, 'echo in the browser terminal');

    // A dialog opened from the keyboard takes the keys: none may reach the session behind it
    // (a stray "y" + Enter could answer an agent's permission prompt).
    await page.keyboard.press('Control+Shift+KeyN');
    await page.waitForSelector('.modal');
    await page.keyboard.type('zq');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal', { state: 'detached' });
    await page.keyboard.type('echo after-dialog');
    await page.keyboard.press('Enter');
    await eventually(async () => (await terminals()).some((t) => t.text.includes('ECHO after-dialog')), 15_000, 'terminal focused again after the dialog');
    expect((await terminals()).some((t) => t.text.includes('IN "z"') || t.text.includes('IN "q"'))).toBe(false);

    // The compact dialog keeps today's defaults (keeps running), and the Advanced fields arrive.
    const [created] = ctx.daemon.sessions.list().filter((s) => s.name === 'ui-smoke');
    expect(created?.status).toBe('running');
    expect(created?.persistent).toBe(true);
    expect(created?.group).toBe('smoke-project');
    const pid = created!.pid;

    // Reload: the workspace layout comes back and the terminal reattaches to the same process.
    await page.reload();
    try {
      await page.waitForSelector('.pane .pane-title >> text=ui-smoke', { timeout: 15_000 });
    } catch (err) {
      const shot = path.resolve(import.meta.dirname, '../../test-results/ui-smoke-after-reload.png');
      fs.mkdirSync(path.dirname(shot), { recursive: true });
      await page.screenshot({ path: shot });
      const saved = JSON.stringify(JSON.parse(fs.readFileSync(path.join(ctx.home, 'workspace.json'), 'utf8')));
      throw new Error(`${(err as Error).message}\nurl=${page.url()}\nworkspace.json=${saved.slice(0, 600)}\ncalls:\n${workspaceCalls.join('\n')}\nscreenshot=${shot}`);
    }
    await eventually(async () => (await terminals()).some((t) => t.state === 'live' && t.text.includes('ECHO typed-in-the-browser')), 20_000, 'restored screen after reload');
    expect(ctx.daemon.sessions.list().find((s) => s.name === 'ui-smoke')?.pid).toBe(pid);

    // The dashboard lists it, and its preview waits for a pick (attaching would resize the session).
    await page.click('[data-testid="nav-dashboard"]');
    await page.waitForSelector('.session-row >> text=ui-smoke');
    await page.waitForSelector('text=Pick a session to preview it');
    await page.click('[data-testid="nav-sessions"]');
    await page.waitForSelector('.pane .pane-title >> text=ui-smoke');
    expect(errors).toEqual([]);
  });

  test('side panels hide, resize once per drag, and are remembered', async () => {
    const left = '[data-testid="panel-left"]';
    await eventually(async () => (await terminals()).some((t) => t.state === 'live'), 15_000, 'terminal live');

    // Dragging the panel edge slowly resizes the session once, at the end, and the program sees it.
    const reported = await reportedSizes();
    const widthBefore = (await page.locator(left).boundingBox())!.width;
    const sent = await resizesDuring(() => slowDrag(`${left} .panel-resizer`, 90));
    expect(sent.length).toBe(1);
    await eventually(async () => (await reportedSizes()).join() !== reported.join(), 10_000, 'the program sees the new size');
    const widthAfter = (await page.locator(left).boundingBox())!.width;
    expect(Math.abs(widthAfter - (widthBefore + 90))).toBeLessThanOrEqual(2);

    // Ctrl+Shift+B hides it (the terminal keeps the keyboard), and both survive a reload.
    await page.keyboard.press('Control+Shift+KeyB');
    await page.waitForSelector(left, { state: 'detached' });
    await page.reload();
    await page.waitForSelector('.pane .pane-title >> text=ui-smoke');
    expect(await page.locator(left).count()).toBe(0);
    await page.click('.tabbar button[aria-label="Show the sessions panel"]');
    await page.waitForSelector(left);
    expect(Math.abs((await page.locator(left).boundingBox())!.width - widthAfter)).toBeLessThanOrEqual(2);

    // The right panel shows the focused session.
    await page.click('.tabbar button[aria-label="Details panel"]');
    await page.waitForSelector('[data-testid="panel-right"] .session-card >> text=ui-smoke');
  });

  test('dragging the divider between two panes resizes each session once', async () => {
    // A second session to the right of the first.
    await page.click('.pane .pane-actions button[aria-label="Split right"]');
    await page.waitForSelector('.pane-picker');
    await page.click('.pane-picker .btn.primary');
    await page.waitForSelector('.modal >> text=Fixture TUI');
    await page.click('.agent-chip:has-text("Fixture TUI")');
    await page.fill('.modal input.mono >> nth=0', ctx.workDir);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.modal', { state: 'detached' });
    await eventually(async () => (await terminals()).filter((t) => t.state === 'live').length === 2, 20_000, 'two live terminals');

    const sent = await resizesDuring(() => slowDrag('.split-row > .splitter', -120));
    expect(sent.length).toBe(2);
    expect(new Set(sent.map((f) => f.url)).size).toBe(2);
  });

  test('the theme is applied before the app runs (no flash), from a script that is never cached stale', async () => {
    // With the app bundle blocked, only public/theme.js can have set the theme.
    const p = await browser.newPage({ colorScheme: 'light', viewport: { width: 1200, height: 800 } });
    await p.route('**/assets/*.js', (route) => route.abort());
    await p.goto(ctx.daemon.loginUrl('/'));
    await p.waitForLoadState('load');
    expect(await p.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
    expect(await p.locator('.app').count()).toBe(0); // the app itself did not run
    await p.close();
    // It is the one script without a content hash in its name: browsers must revalidate it.
    const res = await fetch(`http://127.0.0.1:${ctx.daemon.port}/theme.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-cache');
  });

  test('the theme follows the system by default, and 0.3 settings switch to System once', async () => {
    for (const scheme of ['light', 'dark'] as const) {
      const p = await browser.newPage({ colorScheme: scheme, viewport: { width: 1200, height: 800 } });
      await p.goto(ctx.daemon.loginUrl('/'));
      await p.waitForSelector('.app[data-ready="true"]');
      expect(await p.evaluate(() => document.documentElement.dataset.theme)).toBe(scheme);
      await p.close();
    }

    // Settings saved by 0.3 (dark theme, font 16): the theme becomes System, the rest is kept.
    const p = await browser.newPage({ colorScheme: 'light', viewport: { width: 1200, height: 800 } });
    await p.addInitScript(() => {
      if (!localStorage.getItem('asterism.settings.v2')) localStorage.setItem('asterism.settings.v1', JSON.stringify({ theme: 'dark', fontSize: 16 }));
    });
    await p.goto(ctx.daemon.loginUrl('/#/settings'));
    await p.waitForSelector('.app[data-ready="true"]');
    expect(await p.evaluate(() => document.documentElement.dataset.theme)).toBe('light');
    expect(await p.textContent('[data-testid="font-size"]')).toBe('16');
    // A choice made now is kept.
    await p.click('.segmented[aria-label="Theme"] button:has-text("Dark")');
    await p.reload();
    await p.waitForSelector('.app[data-ready="true"]');
    expect(await p.evaluate(() => document.documentElement.dataset.theme)).toBe('dark');
    await p.close();
  });

  test('with two machines, New session asks which one and remembers the choice', async () => {
    // A second machine: another service on this computer, added with its pairing code.
    remote = await startTestDaemon({ remoteListener: true });
    const second = remote;
    const remoteId = second.daemon.config.machineId;
    const localId = ctx.daemon.config.machineId;
    const code = encodePairingCode({ name: 'second-pc', host: '127.0.0.1', port: second.daemon.port, token: second.daemon.config.hostToken });
    expect((await http<MachineView>(ctx.daemon, 'POST', '/api/machines', { body: { pairingCode: code } })).status).toBe(200);
    await eventually(
      async () => (await http<HubState>(ctx.daemon, 'GET', '/api/state')).body.machines.find((m) => m.id === remoteId)?.status === 'online',
      15_000,
      'second machine online',
    );

    // The dialog now asks for the machine. It starts on the one used last, in its last folder,
    // and the folder field still has the keyboard.
    await page.click('.tabbar button[aria-label="New session"]');
    await page.waitForSelector(`#ns-machine option[value="${remoteId}"]:not([disabled])`, { state: 'attached' });
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('ns-folder');
    expect(await page.inputValue('#ns-machine')).toBe(localId);
    expect(await page.inputValue('#ns-folder')).toBe(ctx.workDir);

    // Another machine brings its own folder (home: nothing was started there yet) and keeps an
    // agent it has.
    await page.selectOption('#ns-machine', remoteId);
    await eventually(async () => (await page.inputValue('#ns-folder')) === os.homedir(), 5_000, 'folder of the second machine');
    await page.waitForSelector('.agent-chip[data-agent="fixture"][aria-checked="true"]');
    await page.fill('#ns-folder', second.workDir);
    await page.keyboard.press('Enter');
    await page.waitForSelector('.modal', { state: 'detached' });

    // The session runs on that machine, opens here, and says where it runs.
    await eventually(async () => second.daemon.sessions.list().length === 1, 15_000, 'session on the second machine');
    expect(second.daemon.sessions.list()[0]!.cwd).toBe(second.workDir);
    await eventually(
      async () => (await terminals()).some((t) => t.key.startsWith(`${remoteId}/`) && t.state === 'live' && t.text.includes('FIXTURE READY')),
      20_000,
      'terminal of the second machine live',
    );
    await page.waitForSelector('.pane-header .pane-meta >> text=second-pc');
    await page.waitForSelector('.statusbar >> text=second-pc');

    // Next time the dialog starts on that machine, in that folder.
    await page.keyboard.press('Control+Shift+KeyN');
    await page.waitForSelector('#ns-machine');
    expect(await page.inputValue('#ns-machine')).toBe(remoteId);
    expect(await page.inputValue('#ns-folder')).toBe(second.workDir);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal', { state: 'detached' });
  });
});
