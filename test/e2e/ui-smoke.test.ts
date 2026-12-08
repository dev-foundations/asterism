// UI smoke test: the real built UI in headless Microsoft Edge, against a real daemon.
// Creates a session from the New session dialog, types into the terminal, reloads the
// page, and checks that the same session and screen come back. Also covers the side
// panels (hide, resize, remembered), one resize per divider drag, the theme, archiving and
// deleting sessions, projects, and the New session dialog once a second machine is added
// (last: it changes the machine list).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { encodePairingCode, type HubEvent, type HubState, type MachineView, type SessionInfo } from '../../src/shared/protocol.ts';
import { TermClient, createSession, eventually, http, sleep, startTestDaemon, type TestDaemon } from '../helpers.ts';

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

  test('a session behind a maximized pane comes into view when it is opened, and Maximize keeps the keyboard', async () => {
    const first = ctx.daemon.sessions.list().find((s) => s.name === 'ui-smoke')!;
    const second = ctx.daemon.sessions.list().find((s) => s.id !== first.id)!;
    const screenOf = async (id: string) => (await terminals()).find((t) => t.key.endsWith(id))?.text ?? '';
    const paneCount = () => page.locator('.pane').count();
    /** Waits until the terminal of the pane with this title has the keyboard. */
    const keyboardIn = (title: string) =>
      page.waitForFunction(
        (t) => {
          const el = document.activeElement;
          return el?.classList.contains('xterm-helper-textarea') === true && el.closest('.pane')?.querySelector('.pane-title')?.textContent?.includes(t) === true;
        },
        title,
        { timeout: 5_000 },
      );
    const firstPane = '.pane:has(.pane-title:has-text("ui-smoke"))';
    expect(second.name).not.toContain('ui-smoke');

    // Maximized, the first session is alone on screen and keeps the keyboard: the pane moves
    // on the page, and the button that was clicked is gone.
    await page.click(`${firstPane} button[aria-label="Maximize pane"]`);
    await page.waitForSelector(`${firstPane} button[aria-label="Restore layout"]`);
    expect(await paneCount()).toBe(1);
    await keyboardIn('ui-smoke');

    // The other one is opened from the sessions panel: it must come into view, with the keyboard.
    await page.click(`[data-testid="panel-left"] .tree-row[data-session="${second.id}"] .tree-session`);
    await eventually(async () => (await paneCount()) === 2, 5_000, 'the opened session is on screen');
    await keyboardIn(second.name);
    await page.keyboard.type('echo opened-behind-a-maximized-pane');
    await page.keyboard.press('Enter');
    await eventually(async () => (await screenOf(second.id)).includes('ECHO opened-behind-a-maximized-pane'), 15_000, 'what is typed reaches the opened session');

    // The same after Restore.
    await page.click('.pane.focused button[aria-label="Maximize pane"]');
    await page.waitForSelector('.pane.focused button[aria-label="Restore layout"]');
    await keyboardIn(second.name);
    await page.click('.pane.focused button[aria-label="Restore layout"]');
    await page.waitForSelector('.pane.focused button[aria-label="Maximize pane"]');
    await keyboardIn(second.name);
    await page.keyboard.type('echo after-restore');
    await page.keyboard.press('Enter');
    await eventually(async () => (await screenOf(second.id)).includes('ECHO after-restore'), 15_000, 'what is typed after Restore reaches the session');
    expect(await paneCount()).toBe(2);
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

  test('archive asks only for a working session, delete always asks, and the Archive page restores and cleans up', async () => {
    const left = '[data-testid="panel-left"]';
    const rowOf = (id: string) => `${left} .tree-row[data-session="${id}"]`;
    const info = (id: string) => ctx.daemon.sessions.find(id)?.info;
    const busyOne = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: 'busy-one' });
    const idleOne = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: 'idle-one' });
    const viewer = await TermClient.direct(ctx.daemon, busyOne.id);
    await viewer.waitFor('FIXTURE READY');
    viewer.type('count\r');
    // The states as the panel shows them: Working, and Idle once its start-up output is old.
    await page.waitForSelector(`${rowOf(busyOne.id)} .dot.busy`);
    await page.waitForSelector(`${rowOf(idleOne.id)} .dot.idle`, { timeout: 15_000 });

    // Working: Archive asks first, and Cancel leaves the session as it was.
    const clickRowButton = async (id: string, label: string) => {
      await page.hover(`${rowOf(id)} .tree-session`);
      await page.click(`${rowOf(id)} button[aria-label="${label}"]`);
    };
    await clickRowButton(busyOne.id, 'Archive busy-one');
    await page.waitForSelector('.modal h2 >> text=Archive busy-one?');
    await page.waitForSelector('.modal >> text=Fixture TUI is working');
    await page.click('.modal-footer button:has-text("Cancel")');
    await page.waitForSelector('.modal', { state: 'detached' });
    expect(info(busyOne.id)?.archivedAt).toBeUndefined();

    // Confirmed: archived, out of the list, and its program stopped.
    await clickRowButton(busyOne.id, 'Archive busy-one');
    await page.click('.modal-footer button:has-text("Stop and archive")');
    await page.waitForSelector(rowOf(busyOne.id), { state: 'detached' });
    await eventually(() => info(busyOne.id)?.status === 'exited', 15_000, 'archived session stopped');
    expect(info(busyOne.id)?.archivedAt).toBeGreaterThan(0);
    viewer.close();

    // Not working: archived at once, no question; its pane empties, and Undo puts it back there.
    await page.click(`${rowOf(idleOne.id)} .tree-session`);
    await page.waitForSelector('.pane .pane-title >> text=idle-one');
    // Opening it resizes it, and the program's redraw counts as work for 2.5 s. (Clicking Archive
    // then would ask: the machine checks again, whatever the panel showed.)
    await sleep(1_000);
    await eventually(() => info(idleOne.id)?.activity === 'idle', 15_000, 'idle again after the resize');
    await page.waitForSelector(`${rowOf(idleOne.id)} .dot.idle`);
    await clickRowButton(idleOne.id, 'Archive idle-one');
    await page.waitForSelector('.toast >> text=idle-one archived');
    expect(await page.locator('.modal').count()).toBe(0);
    await page.waitForSelector('.pane .pane-title >> text=idle-one', { state: 'detached' });
    await eventually(() => info(idleOne.id)?.archivedAt, 10_000, 'idle session archived');
    await page.click('.toast:has-text("idle-one archived") button:has-text("Undo")');
    await eventually(() => info(idleOne.id)?.archivedAt === undefined, 10_000, 'archive undone');
    await page.waitForSelector(`${rowOf(idleOne.id)} .dot.exited`);
    await page.waitForSelector('.pane .pane-title >> text=idle-one');

    // Delete always asks, since it cannot be undone.
    await clickRowButton(idleOne.id, 'Delete idle-one');
    await page.waitForSelector(".modal >> text=This can't be undone");
    await page.click('.modal-footer button.danger');
    await eventually(() => !info(idleOne.id), 10_000, 'session deleted');

    // A working session: the question says that deleting stops it.
    const busyTwo = await createSession(ctx.daemon, { agentId: 'fixture', cwd: ctx.workDir, name: 'busy-two' });
    const viewer2 = await TermClient.direct(ctx.daemon, busyTwo.id);
    await viewer2.waitFor('FIXTURE READY');
    viewer2.type('count\r');
    await page.waitForSelector(`${rowOf(busyTwo.id)} .dot.busy`);
    await page.click(`${rowOf(busyTwo.id)} .tree-session`, { button: 'right' });
    await page.click('.menu button:has-text("Delete…")');
    await page.waitForSelector('.modal >> text=Deleting stops it now');
    await page.click('.modal-footer button:has-text("Stop and delete")');
    await eventually(() => !info(busyTwo.id), 15_000, 'working session deleted');
    viewer2.close();

    // Archived sessions have a page of their own, right after Projects in the icon bar; the
    // sessions panel shows none of them, grouped by machine or by project.
    const rail = await page.$$eval('nav.rail [data-testid^="nav-"]', (els) => els.map((e) => e.getAttribute('data-testid')));
    expect(rail).toEqual(['nav-sessions', 'nav-dashboard', 'nav-machines', 'nav-projects', 'nav-archive', 'nav-settings']);
    expect(await page.getAttribute('[data-testid="nav-archive"]', 'title')).toBe('Archive (1)');
    for (const grouping of ['Projects', 'Machines']) {
      await page.click(`${left} .tree-grouping button:has-text("${grouping}")`);
      await page.waitForSelector(`${left} .tree-grouping button[aria-checked="true"]:has-text("${grouping}")`);
      expect(await page.locator(rowOf(busyOne.id)).count()).toBe(0);
      expect(await page.locator(`${left} .tree-group-header .name >> text="Archived"`).count()).toBe(0);
    }

    // The Archive page: Restore brings the session back to the panel, stopped.
    const archiveRow = (id: string) => `.page tr[data-session="${id}"]`;
    await page.click('[data-testid="nav-archive"]');
    await page.waitForSelector('.page-title >> text=Archive');
    await page.click(`${archiveRow(busyOne.id)} button[aria-label="Restore busy-one"]`);
    await eventually(() => info(busyOne.id)?.archivedAt === undefined, 10_000, 'restored');
    await page.waitForSelector('.page >> text=Nothing archived');
    expect(await page.getAttribute('[data-testid="nav-archive"]', 'title')).toBe('Archive');
    // From another page, the Sessions icon goes back to the workspace (on Sessions it hides the panel).
    await page.click('[data-testid="nav-sessions"]');
    await page.waitForSelector(`${rowOf(busyOne.id)} .dot.exited`);

    // Clean-up in two clicks: archive every stopped session, then delete all archived ones.
    await page.click(`${left} button[aria-label="Panel options"]`);
    await page.click('.menu button:has-text("Archive stopped sessions (1)")');
    await eventually(() => info(busyOne.id)?.archivedAt, 10_000, 'stopped sessions archived');
    await page.waitForSelector(rowOf(busyOne.id), { state: 'detached' });
    await page.click('[data-testid="nav-archive"]');
    await page.click('.page-header button:has-text("Delete all")');
    await page.waitForSelector('.modal h2 >> text=Delete 1 archived session?');
    await page.click('.modal-footer button.danger');
    await eventually(() => !info(busyOne.id), 10_000, 'archived sessions deleted');
    await page.waitForSelector('.page >> text=Nothing archived');
    // Back on Sessions, with the panel open and grouped by machine, as the next tests expect.
    await page.click('[data-testid="nav-sessions"]');
    await page.waitForSelector(`${left} .tree-grouping button[aria-checked="true"]:has-text("Machines")`);
  });

  test('projects: the panel groups by project, a project starts sessions in it, and New session and Move offer existing projects', async () => {
    const left = '[data-testid="panel-left"]';
    const otherDir = path.join(ctx.home, 'other');
    fs.mkdirSync(otherDir, { recursive: true });
    const other = await createSession(ctx.daemon, { agentId: 'fixture', cwd: otherDir, name: 'other-one', group: 'other-project' });

    // One click on the switch at the top of the panel.
    await page.click(`${left} .tree-grouping button:has-text("Projects")`);
    await page.waitForSelector(`${left} .tree-group-header >> text=smoke-project`);
    await page.waitForSelector(`${left} .tree-group-header >> text=other-project`);

    // A project's + is always visible and opens New session in that project and its folder.
    const plus = page.locator(`${left} button[aria-label="New session in smoke-project"]`);
    expect(await plus.evaluate((el) => getComputedStyle(el).opacity)).toBe('1');
    await plus.click();
    await page.waitForSelector('#ns-project');
    expect(await page.inputValue('#ns-project')).toBe('smoke-project');
    expect(await page.inputValue('#ns-folder')).toBe(ctx.workDir);

    // Choosing another existing project brings its folder along.
    await page.selectOption('#ns-project', 'other-project');
    expect(await page.inputValue('#ns-folder')).toBe(otherDir);
    // A new project with its own name. Typing it leaves the folder alone, even while the name
    // passes through an existing project's ("other-project" on the way to "other-project-2").
    await page.selectOption('#ns-project', { label: 'New project with another name…' });
    await page.fill('#ns-folder', ctx.workDir);
    await page.locator('.modal input[aria-label="New project name"]').pressSequentially('other-project-2');
    expect(await page.inputValue('#ns-folder')).toBe(ctx.workDir);
    await page.click('[data-testid="start-session"]');
    await page.waitForSelector('.modal', { state: 'detached' });
    const created = await eventually(() => ctx.daemon.sessions.list().find((s) => s.group === 'other-project-2'), 15_000, 'session in the new project');
    expect(created.cwd).toBe(ctx.workDir);
    await page.waitForSelector(`${left} .tree-group-header .name >> text="other-project-2"`);

    // Move to project, from the session's menu, offers the same list.
    await page.click(`${left} .tree-row[data-session="${other.id}"] .tree-session`, { button: 'right' });
    await page.click('.menu button:has-text("Move to project…")');
    await page.waitForSelector('.modal h2 >> text=Move to project');
    expect(await page.evaluate(() => document.activeElement?.id)).toBe('rn-project');
    await page.selectOption('#rn-project', 'smoke-project');
    await page.click('.modal-footer button:has-text("Move")');
    await eventually(() => ctx.daemon.sessions.find(other.id)?.info.group === 'smoke-project', 10_000, 'session moved');
    await page.waitForSelector(`${left} .tree-group-header .name >> text="other-project"`, { state: 'detached' });

    // Back to machines, and remove what this test started.
    await page.click(`${left} .tree-grouping button:has-text("Machines")`);
    for (const s of [other, created]) await http(ctx.daemon, 'DELETE', `/host/v1/sessions/${s.id}`);
  });

  test('with two machines, New session asks which one and remembers the choice', async () => {
    // A second machine: another service on this computer, added with its pairing code. It lacks
    // the test shell, as a Mac lacks PowerShell.
    remote = await startTestDaemon({ remoteListener: true, shell: { id: 'ps', name: 'Missing shell', kind: 'shell', command: 'asterism-test-no-such-shell' } });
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

    // An agent picked on one machine that the other lacks: switching machines picks one it
    // has (the one used last) instead of offering a session that cannot start.
    await page.selectOption('#ns-machine', localId);
    await page.click('.agent-chip[data-agent="ps"]');
    await page.waitForSelector('.agent-chip[data-agent="ps"][aria-checked="true"]');
    await page.selectOption('#ns-machine', remoteId);
    await page.waitForSelector('.agent-chip[data-agent="ps"][disabled]');
    await page.waitForSelector('.agent-chip[data-agent="fixture"][aria-checked="true"]');
    await page.keyboard.press('Escape');
    await page.waitForSelector('.modal', { state: 'detached' });
  });

  test('a session started here stays in its pane when news of another machine comes before its own', async () => {
    const second = remote!;
    const localId = ctx.daemon.config.machineId;
    // The service tells a window of a machine's changes a moment after they happen. Here what it
    // says about this computer waits from the moment the session is asked for, while news of the
    // other machine goes through: the order a busy second machine gives now and then.
    let holding = false;
    const held: string[] = [];
    let deliver = (_text: string): void => undefined;
    await page.routeWebSocket(/\/api\/events/, (ws) => {
      const server = ws.connectToServer();
      ws.onMessage((m) => server.send(m));
      deliver = (text) => ws.send(text);
      server.onMessage((m) => {
        const text = m.toString();
        const event = JSON.parse(text) as HubEvent;
        const aboutThisComputer = event.type === 'state' || (event.type === 'machine' && event.machine.id === localId);
        if (holding && aboutThisComputer) held.push(text);
        else ws.send(text);
      });
    });
    await page.reload();
    await page.waitForSelector('.app[data-ready="true"]');

    await page.click('.tabbar button[aria-label="New session"]');
    await page.waitForSelector('#ns-machine');
    await page.selectOption('#ns-machine', localId);
    await page.click('.agent-chip[data-agent="fixture"]');
    const name = page.locator('.modal input[placeholder^="Fixture TUI"]');
    if (!(await name.isVisible())) await page.click('.modal button.disclosure');
    await name.fill('started-here');
    await page.fill('#ns-folder', ctx.workDir);
    holding = true;
    const [answer] = await Promise.all([
      page.waitForResponse((r) => r.request().method() === 'POST' && new URL(r.url()).pathname === `/api/machines/${localId}/sessions`),
      page.click('[data-testid="start-session"]'),
    ]);
    const made = (await answer.json()) as SessionInfo;
    expect(made.name).toBe('started-here');

    // News of the other machine: someone started a session there. The window shows it...
    await createSession(second.daemon, { agentId: 'fixture', cwd: second.workDir, name: 'started-elsewhere' });
    await page.waitForSelector('[data-testid="panel-left"] >> text=started-elsewhere');
    // ...and the session started here is still in its pane, by its name.
    expect(await page.locator('.pane-header .pane-title', { hasText: 'started-here' }).count()).toBe(1);

    // This computer's news arrives: nothing changes for the pane, and its terminal is live.
    holding = false;
    for (const text of held.splice(0)) deliver(text);
    await eventually(
      async () => (await terminals()).some((t) => t.key === `${localId}/${made.id}` && t.state === 'live' && t.text.includes('FIXTURE READY')),
      20_000,
      'terminal of the session started here live',
    );
    expect(await page.locator('.pane-header .pane-title', { hasText: 'started-here' }).count()).toBe(1);
  });

  test('whatever the browser kept as recent folders, New session opens', async () => {
    const localId = ctx.daemon.config.machineId;
    const remoteId = remote!.daemon.config.machineId;
    const errors: string[] = [];
    const onError = (e: Error): void => void errors.push(e.message);
    page.on('pageerror', onError);
    // [what is kept for a machine, the folder the dialog starts with, the recent folders it offers]
    const cases: [unknown, string, string[]][] = [
      ['C:\\not-a-list', os.homedir(), []],
      [[7, null, ctx.workDir, { folder: 'x' }], ctx.workDir, [ctx.workDir]],
      [{ 0: ctx.workDir }, os.homedir(), []],
    ];
    const open = async (kept: string): Promise<void> => {
      await page.evaluate((value) => localStorage.setItem('asterism.recentFolders.v1', value), kept);
      await page.click('.tabbar button[aria-label="New session"]');
      // A page that ended shows nothing: no need to wait long for it.
      await page.waitForSelector('#ns-machine', { timeout: 10_000 });
      await page.selectOption('#ns-machine', remoteId);
      await page.selectOption('#ns-machine', localId);
    };
    const close = async (): Promise<void> => {
      await page.keyboard.press('Escape');
      await page.waitForSelector('.modal', { state: 'detached' });
    };
    for (const [kept, folder, offered] of cases) {
      await open(JSON.stringify({ [localId]: kept, [remoteId]: kept }));
      await eventually(async () => (await page.inputValue('#ns-folder')) === folder, 5_000, `folder with ${JSON.stringify(kept)} kept`);
      expect(await page.locator('.modal .chips.recent .chip').count()).toBe(offered.length);
      await close();
    }
    // Not even a list of machines.
    for (const kept of ['[1, 2]', '"text"', 'null', '{ not json']) {
      await open(kept);
      await eventually(async () => (await page.inputValue('#ns-folder')) === os.homedir(), 5_000, `folder with ${kept} kept`);
      await close();
    }
    expect(errors).toEqual([]);
    page.off('pageerror', onError);
  });
});
