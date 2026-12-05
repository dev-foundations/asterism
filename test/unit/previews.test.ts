// File previews: finding file links in terminal output (as Claude Code and Codex really print
// them), turning them into paths, which folders a page may read, byte ranges, stable labels.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import xtermHeadless from '@xterm/headless';
import { describe, expect, test } from 'vitest';
import { parseRange, previewScope, toNativePath } from '../../src/daemon/files.ts';
import { PreviewGrants } from '../../src/daemon/previews.ts';
import { previewKind } from '../../src/shared/protocol.ts';
import { bufferRows, findFileLinks, type FoundLink } from '../../src/web/lib/fileLinks.ts';

const { Terminal } = xtermHeadless;

/** Writes `lines` as a program does (each ends with CR LF) and reads the rows back, optionally after a resize. */
async function rowsOf(lines: string[], cols: number, resizeTo?: number) {
  const term = new Terminal({ cols, rows: 30, allowProposedApi: true });
  await new Promise<void>((resolve) => term.write(lines.join('\r\n') + '\r\n', resolve));
  if (resizeTo) term.resize(resizeTo, 30);
  const buf = term.buffer.active;
  return bufferRows(buf as never, 0, buf.length - 1);
}

const linkWith = (links: FoundLink[], candidate: string) => links.filter((l) => l.candidates.includes(candidate));

// Captured at 78 columns (December 2026): Claude Code on Windows breaks at the edge, Codex on a
// Mac sometimes at a hyphen; both indent the rest by two spaces.
const URL_WIN = 'file:///D:/Development/ProjectsAndSamples/review/screens/an-intentionally-long-folder-name-for-the-wrapping-test/subfolder/index.html';
const PATH_WIN = 'D:\\Development\\ProjectsAndSamples\\review\\screens\\an-intentionally-long-folder-name-for-the-wrapping-test\\subfolder\\index.html';
const CLAUDE_78 = [
  '● file:///D:/Development/ProjectsAndSamples/review/screens/an-intentionally-lo',
  '  ng-folder-name-for-the-wrapping-test/subfolder/index.html',
  '  D:\\Development\\ProjectsAndSamples\\review\\screens\\an-intentionally-long-folde',
  '  r-name-for-the-wrapping-test\\subfolder\\index.html',
  '✻ Worked for 2s · done 11:41 AM',
];
const URL_MAC = 'file:///Users/me/Development/ProjectsAndSamples/review/screens/an-intentionally-long-folder-name-for-the-wrapping-test/subfolder/index.html';
const PATH_MAC = '/Users/me/Development/ProjectsAndSamples/review/screens/an-intentionally-long-folder-name-for-the-wrapping-test/subfolder/index.html';
const CODEX_MAC_78 = [
  '• file:///Users/me/Development/ProjectsAndSamples/review/screens/an-intentiona',
  '  lly-long-folder-name-for-the-wrapping-test/subfolder/index.html',
  '  /Users/me/Development/ProjectsAndSamples/review/screens/an-intentionally-',
  '  long-folder-name-for-the-wrapping-test/subfolder/index.html',
  '  Worked for 3s • 11:49',
];

describe('file links in a terminal', () => {
  test('Claude Code: a link and a path broken at the edge are joined, longest first', async () => {
    expect(CLAUDE_78[0]).toHaveLength(78);
    const links = findFileLinks(await rowsOf(CLAUDE_78, 78));
    const url = linkWith(links, URL_WIN);
    expect(url.length).toBe(2); // both pieces are clickable
    expect(url[0]!.candidates[0]).toBe(URL_WIN);
    expect(url.map((l) => [l.startRow, l.startCol])).toEqual([
      [0, 2],
      [1, 2],
    ]);
    const p = linkWith(links, PATH_WIN);
    expect(p.length).toBe(2);
    expect(p[0]!.candidates[0]).toBe(PATH_WIN);
    // The next path is not taken as the rest of the link before it.
    expect(url[0]!.candidates.some((c) => c.includes('index.htmlD:'))).toBe(false);
  });

  test('the same rows still join after the pane is halved and the terminal wraps them', async () => {
    const rows = await rowsOf(CLAUDE_78, 78, 39);
    expect(rows.some((r) => r.wrapped)).toBe(true);
    const links = findFileLinks(rows);
    expect(linkWith(links, URL_WIN)[0]?.candidates[0]).toBe(URL_WIN);
    expect(linkWith(links, PATH_WIN)[0]?.candidates[0]).toBe(PATH_WIN);
  });

  test('Codex on a Mac: a path broken at a hyphen is joined too', async () => {
    const links = findFileLinks(await rowsOf(CODEX_MAC_78, 78));
    expect(linkWith(links, URL_MAC)[0]?.candidates[0]).toBe(URL_MAC);
    // "Worked" may be appended as a further guess; the machine keeps the longest file that exists.
    expect(linkWith(links, PATH_MAC).length).toBeGreaterThan(0);
  });

  test('a long line the terminal wrapped is one link', async () => {
    const long = `C:\\Users\\me\\${'deep\\'.repeat(14)}report.html`;
    const links = findFileLinks(await rowsOf([`saved to ${long}`], 40));
    expect(links[0]?.candidates).toEqual([long]);
    expect(links[0]!.endRow).toBeGreaterThan(links[0]!.startRow);
  });

  test('plain cases and what is not a file link', async () => {
    const links = findFileLinks(
      await rowsOf(['ECHO C:\\work\\site\\index.html', '(see D:\\x\\y.html).', 'https://example.com/a/b and src/web/x.ts', 'open ~/Desktop/a.png now'], 100),
    );
    expect(links.map((l) => l.candidates)).toEqual([['C:\\work\\site\\index.html'], ['D:\\x\\y.html'], ['~/Desktop/a.png']]);
  });
});

describe('paths from links', () => {
  test('Windows', () => {
    expect(toNativePath('file:///D:/a%20b/c.html', 'win32')).toBe('D:\\a b\\c.html');
    expect(toNativePath('D:/a/b.html', 'win32')).toBe('D:\\a\\b.html');
    expect(toNativePath('/a/b', 'win32')).toBeNull();
    expect(toNativePath('relative\\x', 'win32')).toBeNull();
    expect(toNativePath('~\\x.html', 'win32', 'C:\\Users\\me')).toBe('C:\\Users\\me\\x.html');
  });

  test('macOS and Linux', () => {
    expect(toNativePath('file:///Users/me/x%23y.html', 'darwin')).toBe('/Users/me/x#y.html');
    expect(toNativePath('file://localhost/tmp/a', 'linux')).toBe('/tmp/a');
    expect(toNativePath('file://other-host/tmp/a', 'linux')).toBeNull();
    expect(toNativePath('~/x.html', 'darwin', '/Users/me')).toBe('/Users/me/x.html');
    expect(toNativePath('D:\\x', 'darwin')).toBeNull();
  });
});

describe('which folders a page may read', () => {
  test('Windows', () => {
    const home = 'C:\\Users\\me';
    expect(previewScope('C:\\Users\\me\\dev\\site\\review', home, 'win32')).toBe('folder');
    expect(previewScope('C:\\Users\\me\\Desktop\\project', home, 'win32')).toBe('folder');
    for (const broad of ['C:\\Users\\me', 'c:\\users\\ME', 'C:\\', 'C:\\Users', 'C:\\Users\\me\\Desktop', 'C:\\Users\\me\\Downloads', 'C:\\Users\\me\\.claude\\x']) {
      expect(previewScope(broad, home, 'win32'), broad).toBe('file');
    }
  });

  test('macOS', () => {
    const home = '/Users/me';
    expect(previewScope('/Users/me/dev/site', home, 'darwin')).toBe('folder');
    for (const broad of ['/Users/me', '/', '/Users', '/Users/me/Documents', '/Users/me/.ssh']) expect(previewScope(broad, home, 'darwin'), broad).toBe('file');
  });
});

test('byte ranges', () => {
  expect(parseRange(undefined, 100)).toBeNull();
  expect(parseRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
  expect(parseRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
  expect(parseRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
  expect(parseRange('bytes=50-500', 100)).toEqual({ start: 50, end: 99 });
  expect(parseRange('bytes=100-', 100)).toBe('unsatisfiable');
  expect(parseRange('bytes=0-1,5-6', 100)).toBeNull();
});

test('kinds of file', () => {
  expect(previewKind('index.HTML')).toBe('html');
  expect(previewKind('clip.mp4')).toBe('video');
  expect(previewKind('a.svg')).toBe('image');
  expect(previewKind('notes.md')).toBe('text');
  expect(previewKind('doc.pdf')).toBe('pdf');
  expect(previewKind('archive.zip')).toBe('other');
  expect(previewKind('Makefile')).toBe('other');
  // An extension that is also the name of something every object has.
  for (const name of ['notes.constructor', 'a.toString', 'b.valueOf', 'c.hasOwnProperty']) expect(previewKind(name), name).toBe('other');
});

test('preview labels: stable per machine and folder, kept across restarts, active only when opened', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-labels-'));
  try {
    const a = new PreviewGrants(dir);
    const file = { folder: 'C:\\site', name: 'index.html', scope: 'folder' as const };
    const label = a.label('m1', 'C:\\site');
    expect(label).toMatch(/^[0-9a-f]{48}$/);
    expect(a.label('m2', 'C:\\site')).not.toBe(label);
    expect(a.label('m1', 'C:\\other')).not.toBe(label);
    expect(a.label('m1', 'C:\\site', 'index.html')).not.toBe(label);
    expect(a.get(label)).toBeUndefined();
    expect(a.activate('m1', file, 1_000)).toBe(label);
    expect(a.get(label, 2_000)?.folder).toBe('C:\\site');
    expect(a.get(label, 1_000 + 13 * 3_600_000)).toBeUndefined();
    // Another run of the service, same data folder: same address.
    expect(new PreviewGrants(dir).label('m1', 'C:\\site')).toBe(label);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
