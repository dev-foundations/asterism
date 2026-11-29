// UI smoke test: the real built UI in headless Microsoft Edge, against a real daemon.
// Creates a session from the New session dialog, types into the terminal, reloads the
// page, and checks that the same session and screen come back.
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { eventually, startTestDaemon, type TestDaemon } from '../helpers.ts';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

let ctx: TestDaemon;
let browser: Browser;
let page: Page;

type TerminalProbe = { key: string; state: string; text: string };

async function terminals(): Promise<TerminalProbe[]> {
  return page.evaluate(() => (globalThis as unknown as { __asterismTerminals?: () => TerminalProbe[] }).__asterismTerminals?.() ?? []);
}

describe.skipIf(!webBuilt || !edge)('UI smoke test (headless Edge)', () => {
  beforeAll(async () => {
    ctx = await startTestDaemon();
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  });

  afterAll(async () => {
    await browser?.close();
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

    await page.goto(ctx.daemon.loginUrl('/'));
    await page.waitForSelector('.topbar');
    await page.waitForSelector('.statusbar >> text=Online');

    // New session dialog: pick the fixture agent and a folder, create.
    await page.click('button.nav-item:has-text("New session")');
    await page.waitForSelector('.modal >> text=Fixture TUI');
    await page.click('.agent-card:has-text("Fixture TUI")');
    await page.fill('.modal input.mono >> nth=0', ctx.workDir);
    await page.fill('.modal input[placeholder^="Fixture TUI"]', 'ui-smoke');
    await page.click('.modal button:has-text("Create session")');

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

    const [created] = ctx.daemon.sessions.list().filter((s) => s.name === 'ui-smoke');
    expect(created?.status).toBe('running');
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

    // The dashboard lists it.
    await page.click('button.nav-item:has-text("Dashboard")');
    await page.waitForSelector('.session-row >> text=ui-smoke');
    expect(errors).toEqual([]);
  });
});
