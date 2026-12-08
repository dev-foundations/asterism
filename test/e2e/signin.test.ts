// Signing in to the page, in a real browser (headless Edge, real service). The browser must
// hand the UI token to no other program on this computer. A cookie for 127.0.0.1 goes to every
// port of 127.0.0.1 the browser visits: cookies are not kept apart by port, so a sign-in kept in
// one reaches a dev server, or another account's program, as soon as the browser opens it. A
// page's own storage is kept apart by port. And the sign-in link leads to this site only.
import type { Browser } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { startImpostor, startTestDaemon, type TestDaemon } from '../helpers.ts';
import { browserTestsCanRun, launchBrowser } from './browser.ts';

let ctx: TestDaemon;
let browser: Browser;

describe.skipIf(!browserTestsCanRun)('signing in to the page (headless Edge)', () => {
  beforeAll(async () => {
    ctx = await startTestDaemon();
    browser = await launchBrowser();
  });

  afterAll(async () => {
    await browser?.close();
    await ctx?.cleanup();
  });

  test('another program on this computer that the browser opens is sent nothing of the sign-in', async () => {
    const other = await startImpostor('not-asterism');
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      await page.goto(ctx.daemon.loginUrl('/'));
      await page.waitForSelector('.app[data-ready="true"]');
      // A local web server of something else: a dev server, another account's program.
      await page.goto(`http://127.0.0.1:${other.port}/`);
      expect(await page.evaluate(async () => (await fetch('/again')).status)).toBe(200);
      expect(other.received.length).toBeGreaterThanOrEqual(2);
      expect(other.saw([ctx.daemon.config.uiToken])).toEqual([]);
      // Back on Asterism the page is still signed in, without a new sign-in link.
      await page.goto(`http://127.0.0.1:${ctx.daemon.port}/`);
      await page.waitForSelector('.app[data-ready="true"]');
    } finally {
      await context.close();
      await other.close();
    }
  });

  test('the cookie older versions signed in with is deleted, and no longer signs in', async () => {
    const other = await startImpostor('not-asterism');
    const context = await browser.newContext();
    const name = `asterism_ui_${ctx.daemon.port}`;
    try {
      // What a sign-in of 0.8 or earlier left in the browser.
      await context.addCookies([{ name, value: ctx.daemon.config.uiToken, domain: '127.0.0.1', path: '/', httpOnly: true, sameSite: 'Strict' }]);
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${ctx.daemon.port}/`);
      await page.waitForSelector('.signed-out');
      expect((await context.cookies()).map((c) => c.name)).not.toContain(name);
      await page.goto(`http://127.0.0.1:${other.port}/`);
      expect(other.saw([ctx.daemon.config.uiToken])).toEqual([]);
    } finally {
      await context.close();
      await other.close();
    }
  });

  test('the sign-in link shows a page of this site, and its token leaves the address', async () => {
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      const site = `http://127.0.0.1:${ctx.daemon.port}`;
      // Browsers drop tabs and newlines from addresses and read "\" as "/": each would be "//evil.example".
      for (const next of ['//evil.example', '/\t/evil.example', '/\n/evil.example', '/\\evil.example', 'https://evil.example/', 'javascript:alert(1)']) {
        await page.goto(ctx.daemon.loginUrl(next));
        await page.waitForSelector('.app[data-ready="true"]');
        expect(page.url(), JSON.stringify(next)).toBe(`${site}/`);
      }
      await page.goto(ctx.daemon.loginUrl('/#/settings'));
      await page.waitForSelector('[data-testid="font-size"]');
      expect(page.url()).toBe(`${site}/#/settings`);
    } finally {
      await context.close();
    }
  });
});
