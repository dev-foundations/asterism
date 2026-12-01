// Builds the macOS release, on any OS (Windows included):
//   release/Asterism-<version>-macos-<arch>.tar.gz
// containing the daemon + web UI, production node_modules (node-pty's prebuilt darwin
// binaries), the official Node.js runtime as nodejs.org ships it (SHA-256 checked here and
// again by install.sh, which unpacks it on the Mac so its permissions and signature stay
// intact), install.sh and uninstall.sh. Unix permissions are set in the archive itself.
//
//   node scripts/package-macos.ts [--x64] [--no-build]
import { execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTarGz, listTar, type TarEntry } from './targz.ts';

const NODE_MAJOR = 24;
const arch = process.argv.includes('--x64') ? 'x64' : 'arm64';
const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; dependencies: Record<string, string> };
const name = `Asterism-${pkg.version}-macos-${arch}`;
const releaseDir = path.join(root, 'release');
const stage = path.join(releaseDir, name);
const cache = path.join(releaseDir, '.cache');

function step(text: string): void {
  console.log(`\x1b[36m==> ${text}\x1b[0m`);
}
function fail(text: string): never {
  console.error(`package-macos: ${text}`);
  process.exit(1);
}
function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function copyTree(from: string, to: string, skip: (p: string) => boolean = () => false): void {
  fs.cpSync(from, to, { recursive: true, filter: (src) => !skip(src) });
}
function removeMatching(dir: string, test: (file: string) => boolean): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) removeMatching(p, test);
    else if (test(p)) fs.rmSync(p);
  }
}

if (!process.argv.includes('--no-build')) {
  step('Building daemon and web UI');
  // tsc never deletes outputs, so a removed source file would otherwise ship as a stale .js.
  for (const d of ['dist/daemon', 'dist/shared']) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  execSync('npm run build --silent', { cwd: root, stdio: 'inherit' });
}

step(`Staging ${name}`);
fs.rmSync(stage, { recursive: true, force: true });
fs.mkdirSync(path.join(stage, 'app', 'dist'), { recursive: true });
fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
fs.mkdirSync(cache, { recursive: true });
for (const d of ['daemon', 'shared', 'web']) copyTree(path.join(root, 'dist', d), path.join(stage, 'app', 'dist', d), (p) => p.endsWith('.map'));
fs.writeFileSync(
  path.join(stage, 'app', 'package.json'),
  JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', dependencies: pkg.dependencies }, null, 2) + '\n',
);
fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(stage, 'app', 'package-lock.json'));

step('Installing production dependencies');
// node-pty ships prebuilt macOS binaries; its install scripts are not needed.
execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent', { cwd: path.join(stage, 'app'), stdio: 'inherit' });
fs.rmSync(path.join(stage, 'app', 'package-lock.json'));
const pty = path.join(stage, 'app', 'node_modules', 'node-pty');
for (const d of fs.readdirSync(path.join(pty, 'prebuilds'))) if (d !== `darwin-${arch}`) fs.rmSync(path.join(pty, 'prebuilds', d), { recursive: true });
for (const d of ['src', 'deps', 'third_party', 'scripts', 'typings']) fs.rmSync(path.join(pty, d), { recursive: true, force: true });
removeMatching(pty, (f) => f.endsWith('.pdb') || f.endsWith('.test.js'));
// Source maps are never loaded at run time.
removeMatching(path.join(stage, 'app', 'node_modules'), (f) => f.endsWith('.map'));
for (const f of ['pty.node', 'spawn-helper']) {
  if (!fs.existsSync(path.join(pty, 'prebuilds', `darwin-${arch}`, f))) fail(`node-pty has no darwin-${arch}/${f}`);
}

step(`Fetching the official Node.js ${NODE_MAJOR} runtime for macOS ${arch}`);
const base = `https://nodejs.org/dist/latest-v${NODE_MAJOR}.x`;
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();
const line = sums.split('\n').find((l) => new RegExp(`node-v[\\d.]+-darwin-${arch}\\.tar\\.gz$`).test(l.trim()));
if (!line) fail(`no darwin-${arch} tarball listed in ${base}/SHASUMS256.txt`);
const [expected, tgzName] = line.trim().split(/\s+/) as [string, string];
const tgzCache = path.join(cache, tgzName);
if (!fs.existsSync(tgzCache) || sha256(tgzCache) !== expected) {
  const res = await fetch(`${base}/${tgzName}`);
  if (!res.ok) fail(`download of ${tgzName} failed: HTTP ${res.status}`);
  fs.writeFileSync(tgzCache, Buffer.from(await res.arrayBuffer()));
}
if (sha256(tgzCache) !== expected) {
  fs.rmSync(tgzCache);
  fail(`checksum mismatch for ${tgzName}`);
}
console.log(`    ${tgzName}  sha256 OK`);
fs.copyFileSync(tgzCache, path.join(stage, 'runtime', tgzName));
fs.writeFileSync(path.join(stage, 'runtime', 'SHA256SUMS'), `${expected}  ${tgzName}\n`);

step('Adding installer and docs');
for (const script of ['install.sh', 'uninstall.sh']) {
  const text = fs.readFileSync(path.join(root, 'scripts', script), 'utf8');
  if (text.includes('\r')) fail(`scripts/${script} has CRLF line endings; it would not run on macOS`);
  fs.writeFileSync(path.join(stage, script), text);
}
fs.writeFileSync(path.join(stage, 'PLATFORM'), `darwin-${arch}\n`);
fs.mkdirSync(path.join(stage, 'docs'));
for (const doc of ['INSTALL.md', 'SECURITY.md', 'ARCHITECTURE.md']) {
  const src = path.join(root, 'docs', doc);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, 'docs', doc));
}
fs.copyFileSync(path.join(root, 'README.md'), path.join(stage, 'README.md'));

step('Archiving');
const executables = new Set(['install.sh', 'uninstall.sh', `app/node_modules/node-pty/prebuilds/darwin-${arch}/spawn-helper`]);
const entries: TarEntry[] = [];
const walk = (dir: string, rel: string) => {
  entries.push({ path: rel, type: 'dir', mode: 0o755 });
  for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const childRel = `${rel}/${entry.name}`;
    const child = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(child, childRel);
    else if (entry.isFile()) {
      const inner = childRel.slice(name.length + 1);
      entries.push({ path: childRel, type: 'file', mode: executables.has(inner) ? 0o755 : 0o644, data: fs.readFileSync(child) });
    } else fail(`unexpected entry ${child} (links are not packaged)`);
  }
};
walk(stage, name);
const archive = createTarGz(entries);
// Read it back: every executable must be marked so.
const listed = new Map(listTar(archive).map((e) => [e.path, e]));
for (const x of executables) if (((listed.get(`${name}/${x}`)?.mode ?? 0) & 0o111) !== 0o111) fail(`${x} is not executable in the archive`);
const out = path.join(releaseDir, `${name}.tar.gz`);
fs.writeFileSync(out, archive);
const size = (archive.length / 1024 / 1024).toFixed(1);
console.log('');
console.log(`\x1b[32mRelease ready: ${out} (${size} MB, ${entries.length} entries)\x1b[0m`);
console.log(`sha256 ${sha256(out)}`);
console.log(`Install on a Mac: tar -xzf ${name}.tar.gz && bash ${name}/install.sh`);
