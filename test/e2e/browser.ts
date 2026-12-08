// What the tests of the real page share. They run the built page (`npm run build`) in headless
// Microsoft Edge; where one of the two is missing they are skipped, not failed.
import fs from 'node:fs';
import path from 'node:path';
import { chromium, type Browser } from 'playwright-core';

const webBuilt = fs.existsSync(path.resolve(import.meta.dirname, '../../dist/web/index.html'));
const edge = ['C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'].some((p) => fs.existsSync(p));

export const browserTestsCanRun = webBuilt && edge;

export const launchBrowser = (): Promise<Browser> => chromium.launch({ channel: 'msedge', headless: true });
