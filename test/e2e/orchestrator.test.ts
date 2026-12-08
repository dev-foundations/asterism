// The orchestrator in the real UI (headless Edge, real daemon, the fake Claude Code): what a
// window shows of it (its level, what is hidden from it, what it did), hiding a session and a
// project from it, and show_session, which offers a session and never moves the keyboard.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import type { HubState, SessionInfo } from '../../src/shared/protocol.ts';
import { TermClient, createSession, eventually, fakeAgentProfiles, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

interface ToolAnswer {
  text?: string;
  error?: string;
  code?: string;
}

interface Listing {
  hidden_from_you?: string;
  sessions: { id: string; name: string; state: string; by_orchestrator?: string[] }[];
}

let ctx: TestDaemon;
let browser: Browser;
let page: Page;
let localName: string;
let alpha: SessionInfo;
let beta: SessionInfo;
let a: TermClient;
let b: TermClient;
const errors: string[] = [];

const left = '[data-testid="panel-left"]';
const settings = '[data-testid="orchestrator-settings"]';
const treeRow = (id: string) => `${left} .tree-row[data-session="${id}"]`;

/** One tool call, as `asterism mcp` makes it. */
const tool = (name: string, args: Record<string, unknown> = {}) => http<ToolAnswer>(ctx.daemon, 'POST', `/api/orchestrator/tools/${name}`, { body: { arguments: args, client: 'vitest' } });

async function answer(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const res = await tool(name, args);
  if (res.status !== 200 || typeof res.body.text !== 'string') throw new Error(`${name}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.text;
}

const listed = async (args: Record<string, unknown> = {}) => JSON.parse(await answer('list_sessions', args)) as Listing;
const sees = async (id: string) => (await listed()).sessions.some((s) => s.id === id);

/** The orchestrator's block of config.json, edited as the user would: while the service runs. */
function setOrchestrator(block: unknown): void {
  const file = path.join(ctx.home, 'config.json');
  const config = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
  config.orchestrator = block;
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
}

const texts = async (selector: string) => (await page.locator(selector).allTextContents()).map((t) => t.trim());

async function menuOf(id: string): Promise<string[]> {
  await page.click(`${treeRow(id)} .tree-session`, { button: 'right' });
  await page.waitForSelector('.menu');
  return texts('.menu .menu-item');
}

function folder(name: string): string {
  const p = path.join(ctx.workDir, name);
  fs.mkdirSync(p, { recursive: true });
  return p;
}

describe.skipIf(!webBuilt || !edge)('The orchestrator in the UI (headless Edge)', () => {
  beforeAll(async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-orch-ui-'));
    const agentHome = path.join(home, 'agent-home');
    fs.mkdirSync(agentHome, { recursive: true });
    // The list of what is hidden, cut short as a disk that filled up leaves a file (see the second test).
    fs.writeFileSync(path.join(home, 'orchestrator.json'), '{"hiddenSessions":["');
    ctx = await startTestDaemon({ home, agentHome, agents: fakeAgentProfiles(home, agentHome) });
    const state = await eventually(async () => {
      const s = (await http<HubState>(ctx.daemon, 'GET', '/api/state')).body;
      return s.machines.every((m) => m.status === 'online') ? s : undefined;
    }, 15_000, 'this computer is online');
    localName = state.machines.find((m) => m.id === state.localMachineId)!.name;

    alpha = await createSession(ctx.daemon, { agentId: 'fixture', cwd: folder('one'), name: 'alpha' });
    beta = await createSession(ctx.daemon, { agentId: 'fixture', cwd: folder('two'), name: 'beta' });
    a = await TermClient.direct(ctx.daemon, alpha.id);
    b = await TermClient.direct(ctx.daemon, beta.id);
    await a.waitFor('FIXTURE READY');
    await b.waitFor('FIXTURE READY');

    browser = await chromium.launch({ channel: 'msedge', headless: true });
    page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(ctx.daemon.loginUrl('/'));
    await page.waitForSelector('.app[data-ready="true"]');
    await page.waitForSelector(treeRow(beta.id));
  });

  afterAll(async () => {
    a?.close();
    b?.close();
    await browser?.close();
    await ctx?.cleanup();
  });

  test('off: Settings says so, and no menu offers to hide a session', async () => {
    expect(await menuOf(alpha.id)).not.toContain('Hide from the orchestrator');
    await page.keyboard.press('Escape');
    await page.click('[data-testid="nav-settings"]');
    expect((await page.textContent('[data-testid="orchestrator-level"]'))?.trim()).toBe('Off');
    expect(await page.textContent(settings)).toContain('No agent can see or change your sessions');
    expect((await tool('list_sessions')).status).toBe(403);
  });

  test('while orchestrator.json cannot be read it stays off whatever the level, and Settings says why', async () => {
    const file = path.join(ctx.home, 'orchestrator.json');
    setOrchestrator({ level: 'read' });
    expect((await tool('list_sessions')).body.code).toBe('orchestrator-unreadable');
    expect((await page.textContent('[data-testid="orchestrator-level"]'))?.trim()).toBe('Off');
    expect(await page.textContent('[data-testid="orchestrator-problem"]')).toContain(`${file} cannot be used (it is not valid JSON)`);
    expect(await page.textContent('[data-testid="orchestrator-problem"]')).toMatch(/repaired, or deleted to start again with nothing hidden/);
    // Deleted, as the text says: the next call finds that out, and the open window with it.
    fs.rmSync(file);
    expect((await tool('list_sessions')).status).toBe(200);
    await page.waitForSelector('[data-testid="orchestrator-level"] >> text=Read only', { timeout: 15_000 });
    expect(await page.locator('[data-testid="orchestrator-problem"]').count()).toBe(0);
    setOrchestrator({ level: 'off' });
    await page.waitForSelector('[data-testid="orchestrator-level"] >> text=Off', { timeout: 15_000 });
  });

  test('turned on in config.json, the open window shows the new level without a reload', async () => {
    setOrchestrator({ level: 'read' });
    await page.waitForSelector('[data-testid="orchestrator-level"] >> text=Read only', { timeout: 15_000 });
    setOrchestrator({ level: 'manage', createOn: [localName.toUpperCase()] });
    await page.waitForSelector('[data-testid="orchestrator-level"] >> text=Read and manage', { timeout: 15_000 });
    // The machine is named as the Machines page names it, whatever its case in the file.
    expect(await page.textContent(`${settings} .setting-row:has-text("Where it may start sessions")`)).toContain(`${localName}. Only agents`);
    expect(await sees(alpha.id)).toBe(true);
  });

  test('a session hidden from its menu is marked and out of the orchestrator’s sight; Settings shows it again', async () => {
    await page.click('[data-testid="nav-sessions"]');
    expect(await menuOf(alpha.id)).toContain('Hide from the orchestrator');
    await page.click('.menu .menu-item:has-text("Hide from the orchestrator")');
    await page.waitForSelector('.toasts >> text=alpha is hidden from the orchestrator');
    await page.waitForSelector(`${treeRow(alpha.id)} .orch-mark[aria-label="Hidden from the orchestrator"]`);
    expect(await page.locator(`${treeRow(beta.id)} .orch-mark`).count()).toBe(0);

    const listing = await listed();
    expect(listing.sessions.map((s) => s.name)).toEqual(['beta']);
    expect(listing.hidden_from_you).toBeDefined();
    const read = await tool('read_screen', { session: alpha.id });
    expect(read.status).toBe(403);
    expect(read.body.code).toBe('session-hidden');

    // Its menu now offers the way back; so does Settings, which lists what is hidden.
    const items = await menuOf(alpha.id);
    expect(items).toContain('Show to the orchestrator');
    expect(items).not.toContain('Hide from the orchestrator');
    await page.keyboard.press('Escape');
    await page.click('[data-testid="nav-settings"]');
    await page.click(`${settings} button[aria-label="Show alpha to the orchestrator"]`);
    await page.waitForSelector('.toasts >> text=The orchestrator can see alpha again');
    expect(await page.locator(`${settings} .hidden-item`).count()).toBe(0);
    expect(await sees(alpha.id)).toBe(true);
  });

  test('a project hidden on the Projects page takes its sessions out of the orchestrator’s sight', async () => {
    await page.click('[data-testid="nav-projects"]');
    const eye = '.panel[data-project="two"] button[aria-label="Hide two from the orchestrator"]';
    expect(await page.getAttribute(eye, 'aria-pressed')).toBe('false');
    await page.click(eye);
    await eventually(async () => (await page.getAttribute(eye, 'aria-pressed')) === 'true', 10_000, 'the project is hidden');
    expect(await sees(beta.id)).toBe(false);
    expect(await sees(alpha.id)).toBe(true);
    expect(await page.locator('.panel[data-project="two"] .session-row .orch-mark[aria-label="Hidden from the orchestrator"]').count()).toBe(1);

    // The session's own menu says why it is hidden, and sends to the project for the way back.
    await page.click('[data-testid="nav-sessions"]');
    await page.click(`${treeRow(beta.id)} .tree-session`, { button: 'right' });
    const item = page.locator('.menu .menu-item:has-text("Hidden from the orchestrator")');
    expect(await item.isDisabled()).toBe(true);
    expect(await item.getAttribute('title')).toContain('Its project, two, is hidden');
    await page.keyboard.press('Escape');

    await page.click('[data-testid="nav-projects"]');
    await page.click(eye);
    await eventually(async () => (await page.getAttribute(eye, 'aria-pressed')) === 'false', 10_000, 'the project is shown again');
    expect(await sees(beta.id)).toBe(true);
  });

  test('show_session offers the session in a notice and leaves the keyboard where it was', async () => {
    await page.click('[data-testid="nav-sessions"]');
    await page.click(`${treeRow(alpha.id)} .tree-session`);
    await page.waitForSelector('.pane .pane-title >> text=alpha');
    await page.keyboard.type('echo in-alpha');
    await page.keyboard.press('Enter');
    await a.waitFor('ECHO in-alpha');

    expect(await answer('show_session', { session: beta.id })).toBe('beta: the Asterism window offers to open it. The user clicks Open there.');
    const notice = page.locator('.toast:has-text("The orchestrator points you to beta")');
    await notice.waitFor();
    // Asked twice, it is offered once.
    await answer('show_session', { session: beta.id });

    // What the person types next still goes to the session they were in: beta, which may be
    // waiting for a yes or a no, gets none of it, and the window still shows alpha.
    await page.keyboard.type('echo still-alpha');
    await page.keyboard.press('Enter');
    await a.waitFor('ECHO still-alpha');
    expect(await texts('.tabs .tab.active .label')).toEqual(['alpha']);
    expect(await b.text()).not.toContain('still-alpha');
    expect(await b.text()).not.toContain('IN ');
    expect(await page.locator('.toast:has-text("The orchestrator points you to beta")').count()).toBe(1);

    // Open is the person's own click: only then does the window go there, with the keyboard.
    await notice.locator('button:has-text("Open")').click();
    await page.waitForSelector('.tabs .tab.active .label >> text=beta');
    await eventually(async () => {
      await page.keyboard.type('x');
      return (await b.text()).includes('IN "x"');
    }, 15_000, 'the keyboard is in beta');
    expect(await a.text()).not.toContain('IN "x"');
    expect(await notice.count()).toBe(0);
  });

  test('what the orchestrator started, stopped and archived is marked, and said in the feed', async () => {
    await page.click('button[aria-label="Details panel"]');
    await page.waitForSelector('[data-testid="panel-right"]');
    const started = JSON.parse(await answer('create_session', { machine: localName, agent: 'claude', folder: folder('three'), name: 'made by it', prompt: 'Say hello to the reviewer' })) as {
      session: { id: string; by_orchestrator?: string[] };
    };
    const id = started.session.id;
    expect(started.session.by_orchestrator).toEqual(['created']);
    await page.waitForSelector(`${treeRow(id)} .orch-mark[aria-label="Started by the orchestrator"]`, { timeout: 15_000 });
    await page.waitForSelector('[data-testid="panel-right"] .activity >> text=The orchestrator started made by it', { timeout: 15_000 });
    // The window did not go to the new session by itself.
    expect(await texts('.tabs .tab.active .label')).toEqual(['beta']);

    await eventually(async () => (await listed()).sessions.find((s) => s.id === id)?.state === 'idle', 20_000, 'the new session is quiet');
    await answer('stop_session', { session: id });
    await page.waitForSelector(`${treeRow(id)} .orch-mark[aria-label="Started by the orchestrator · stopped by the orchestrator"]`, { timeout: 15_000 });

    await answer('archive_session', { session: id });
    await page.click('[data-testid="nav-archive"]');
    await page.waitForSelector(`tr[data-session="${id}"] .orch-mark[aria-label="Started by the orchestrator · stopped by the orchestrator · archived by the orchestrator"]`, { timeout: 15_000 });
    // In the archive, show_session offers the archive: an archived session has no pane to open.
    await answer('show_session', { session: id });
    await page.waitForSelector('.toast:has-text("The orchestrator points you to made by it") button:has-text("Open the archive")');
    expect(errors).toEqual([]);
  });
});
