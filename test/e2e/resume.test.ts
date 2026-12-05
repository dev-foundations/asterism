// Resume in the real UI (headless Edge, real daemon, the fake Claude Code): a stopped agent
// session offers Resume (its own conversation) and New conversation; a stopped shell, Restart.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { TermClient, createSession, eventually, fakeAgentProfiles, http, startTestDaemon, type TestDaemon } from '../helpers.ts';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

let ctx: TestDaemon;
let browser: Browser;
let page: Page;

describe.skipIf(!webBuilt || !edge)('Resume in the UI (headless Edge)', () => {
  beforeAll(async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-resume-ui-'));
    const agentHome = path.join(home, 'agent-home');
    fs.mkdirSync(agentHome, { recursive: true });
    ctx = await startTestDaemon({ home, agentHome, agents: fakeAgentProfiles(home, agentHome) });
    browser = await chromium.launch({ channel: 'msedge', headless: true });
    page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  });

  afterAll(async () => {
    await browser?.close();
    await ctx?.cleanup();
  });

  test('a stopped agent offers Resume and New conversation, a stopped shell Restart; Resume continues the conversation', async () => {
    const errors: string[] = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const left = '[data-testid="panel-left"]';
    const stopAndWait = async (id: string) => {
      await http(ctx.daemon, 'POST', `/host/v1/sessions/${id}/terminate`);
      await eventually(() => ctx.daemon.sessions.find(id)?.info.status === 'exited', 15_000, 'stopped');
    };

    const agent = await createSession(ctx.daemon, { agentId: 'claude', cwd: ctx.workDir, name: 'resume-agent', cols: 200 });
    const viewer = await TermClient.direct(ctx.daemon, agent.id);
    const id = (await viewer.waitFor(/READY run=\w+ conversation=(\S+)/)).match(/READY run=\w+ conversation=(\S+)/)![1]!;
    viewer.type('a first message\r');
    await viewer.waitFor(`MESSAGE in ${id}`);
    viewer.close();
    await stopAndWait(agent.id);
    const shell = await createSession(ctx.daemon, { agentId: 'ps', cwd: ctx.workDir, name: 'resume-shell' });
    await stopAndWait(shell.id);

    await page.goto(ctx.daemon.loginUrl('/'));
    await page.waitForSelector('.app[data-ready="true"]');

    // The shell: Restart, as before.
    await page.click(`${left} .tree-row[data-session="${shell.id}"] .tree-session`);
    await page.waitForSelector('.pane .pane-banner button:has-text("Restart")');
    expect(await page.locator('.pane .pane-banner button:has-text("Resume")').count()).toBe(0);

    // The agent: Resume first, New conversation beside it; both in its menu too.
    await page.click(`${left} .tree-row[data-session="${agent.id}"] .tree-session`);
    const resume = page.locator('.pane .pane-banner button:has-text("Resume")');
    await resume.waitFor();
    expect(await resume.getAttribute('title')).toContain("Continue this session's conversation");
    const texts = async (selector: string) => (await page.locator(selector).allTextContents()).map((t) => t.trim());
    expect(await texts('.pane .pane-banner button')).toEqual(['Resume', 'New conversation', 'Archive', 'Delete']);
    await page.click(`${left} .tree-row[data-session="${agent.id}"] .tree-session`, { button: 'right' });
    const items = await texts('.menu .menu-item');
    expect(items).toContain('Resume');
    expect(items).toContain('New conversation');
    expect(items).not.toContain('Restart');
    await page.keyboard.press('Escape');

    // Resume continues that conversation.
    await resume.click();
    await eventually(() => ctx.daemon.sessions.find(agent.id)?.info.status === 'running', 15_000, 'resumed');
    const again = await TermClient.direct(ctx.daemon, agent.id);
    await again.waitFor(`conversation=${id} args=["--resume","${id}"]`);
    again.close();

    // A conversation that is gone: the agent's list opens, and a notice says why.
    await stopAndWait(agent.id);
    fs.rmSync(path.join(ctx.home, 'agent-home', '.claude', 'projects'), { recursive: true, force: true });
    await page.waitForSelector('.pane .pane-banner button:has-text("Resume")');
    await page.click('.pane .pane-banner button:has-text("Resume")');
    await page.waitForSelector('.toasts >> text=resume-agent: conversation not found', { timeout: 15_000 });
    // Forgotten once the list has stayed up for 15 s (seen within 3 s more).
    await eventually(() => ctx.daemon.sessions.find(agent.id)?.info.resume === 'list', 25_000, 'conversation forgotten');
    expect(errors).toEqual([]);
  });
});
