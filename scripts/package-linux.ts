// Builds the Linux releases, on any OS with Docker (Windows included):
//   release/Asterism-<version>-linux-x64.tar.gz and -linux-arm64.tar.gz
// containing the daemon + web UI, production node_modules, node-pty's terminal library
// compiled for Linux, the official Node.js runtime as nodejs.org ships it (SHA-256 checked
// here and again by install.sh, which unpacks it), install.sh and uninstall.sh. Unix
// permissions are set in the archive itself.
//
// node-pty ships no Linux binaries, so its one native file (pty.node) is compiled here, in
// a container: AlmaLinux 8 (glibc 2.28, the base of the official Node.js 24 builds) with a
// newer GCC from gcc-toolset, which links what the system libstdc++ lacks statically. The
// result loads on every glibc distribution Node.js 24 runs on; a binary that needs a newer
// glibc or libstdc++ is refused. arm64 compiles under Docker's emulation. Compiled files
// are cached in release/.cache (--rebuild-pty compiles again).
//
//   node scripts/package-linux.ts [--arch x64|arm64] [--no-build] [--rebuild-pty]
import { execFileSync, execSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createTarGz, listTar, type TarEntry } from './targz.ts';

const NODE_MAJOR = 24;
const ARCHES = ['x64', 'arm64'] as const;
type Arch = (typeof ARCHES)[number];
const DOCKER_PLATFORM: Record<Arch, string> = { x64: 'linux/amd64', arm64: 'linux/arm64' };
/** The newest symbol versions pty.node may need: glibc 2.28 and GCC 8's libstdc++ (RHEL 8). */
const FLOORS: Record<string, string> = { GLIBC: '2.28', GLIBCXX: '3.4.25', CXXABI: '1.3.11' };

const BUILDER_DOCKERFILE = `FROM almalinux:8
RUN dnf -y install gcc-toolset-13-gcc-c++ gcc-toolset-13-binutils make python3.11 tar gzip && dnf clean all
ENV PATH=/opt/rh/gcc-toolset-13/root/usr/bin:$PATH
`;

// Runs in the builder: /in holds the Node.js tarball and node-pty with node-addon-api.
const BUILD_SCRIPT = `set -eu
mkdir -p /opt/node /build
tar -xzf /in/node.tar.gz -C /opt/node --strip-components 1
export PATH=/opt/node/bin:$PATH
cp -R /in/node_modules /build/node_modules
cd /build/node_modules/node-pty
node /opt/node/lib/node_modules/npm/node_modules/node-gyp/bin/node-gyp.js rebuild --nodedir=/opt/node --python=/usr/bin/python3.11 >/out/build.log 2>&1 || { cat /out/build.log; exit 1; }
cp build/Release/pty.node /out/pty.node
objdump -T /out/pty.node | grep -o 'GLIBC_[0-9.]*\\|GLIBCXX_[0-9.]*\\|CXXABI_[0-9.]*' | sort -u >/out/versions.txt
objdump -p /out/pty.node | awk '/NEEDED/ {print $2}' >/out/needed.txt
`;

const root = path.resolve(import.meta.dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { name: string; version: string; dependencies: Record<string, string> };
const releaseDir = path.join(root, 'release');
const cache = path.join(releaseDir, '.cache');

function step(text: string): void {
  console.log(`\x1b[36m==> ${text}\x1b[0m`);
}
function fail(text: string): never {
  console.error(`package-linux: ${text}`);
  process.exit(1);
}
function sha256(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}
function removeMatching(dir: string, test: (file: string) => boolean): void {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, entry.name);
    if (entry.isDirectory()) removeMatching(p, test);
    else if (test(p)) fs.rmSync(p);
  }
}
/** -1, 0 or 1, comparing dotted versions numerically (2.28 < 2.3 is false). */
function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}
function docker(args: string[], opts: { input?: string; quiet?: boolean } = {}): string {
  return execFileSync('docker', args, {
    encoding: 'utf8',
    input: opts.input,
    stdio: [opts.input === undefined ? 'ignore' : 'pipe', opts.quiet ? 'pipe' : 'inherit', 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  }) as unknown as string;
}

const archArg = process.argv.indexOf('--arch');
const only = archArg >= 0 ? process.argv[archArg + 1] : undefined;
if (only !== undefined && !ARCHES.includes(only as Arch)) fail('--arch must be x64 or arm64');
const arches: Arch[] = only ? [only as Arch] : [...ARCHES];

let dockerChecked = false;
/** Docker is needed only to compile pty.node; a cached one packages without it. */
function requireDocker(): void {
  if (dockerChecked) return;
  try {
    execFileSync('docker', ['version', '--format', '{{.Server.Version}}'], { stdio: 'pipe' });
  } catch {
    fail('Docker is needed to compile the terminal library for Linux: start Docker (Docker Desktop on Windows or macOS) and try again');
  }
  dockerChecked = true;
}

if (!process.argv.includes('--no-build')) {
  step('Building daemon and web UI');
  // tsc never deletes outputs, so a removed source file would otherwise ship as a stale .js.
  for (const d of ['dist/daemon', 'dist/shared']) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  execSync('npm run build --silent', { cwd: root, stdio: 'inherit' });
}
fs.mkdirSync(cache, { recursive: true });

step(`Looking up the official Node.js ${NODE_MAJOR} runtime`);
const base = `https://nodejs.org/dist/latest-v${NODE_MAJOR}.x`;
const sums = await (await fetch(`${base}/SHASUMS256.txt`)).text();

/** The official Node.js tarball for this architecture, downloaded once and checked. */
async function nodeTarball(arch: Arch): Promise<{ file: string; name: string; sha: string }> {
  const line = sums.split('\n').find((l) => new RegExp(`node-v[\\d.]+-linux-${arch}\\.tar\\.gz$`).test(l.trim()));
  if (!line) fail(`no linux-${arch} tarball listed in ${base}/SHASUMS256.txt`);
  const [expected, name] = line.trim().split(/\s+/) as [string, string];
  const file = path.join(cache, name);
  if (!fs.existsSync(file) || sha256(file) !== expected) {
    const res = await fetch(`${base}/${name}`);
    if (!res.ok) fail(`download of ${name} failed: HTTP ${res.status}`);
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  }
  if (sha256(file) !== expected) {
    fs.rmSync(file);
    fail(`checksum mismatch for ${name}`);
  }
  console.log(`    ${name}  sha256 OK`);
  return { file, name, sha: expected };
}

/** pty.node for Linux on this architecture: from the cache, or compiled in the builder. */
function ptyBinary(arch: Arch, nodeModules: string, nodeTgz: string): string {
  const ptyVersion = (JSON.parse(fs.readFileSync(path.join(nodeModules, 'node-pty', 'package.json'), 'utf8')) as { version: string }).version;
  const apiVersion = (JSON.parse(fs.readFileSync(path.join(nodeModules, 'node-addon-api', 'package.json'), 'utf8')) as { version: string }).version;
  const key = crypto.createHash('sha256').update([BUILDER_DOCKERFILE, BUILD_SCRIPT, ptyVersion, apiVersion, NODE_MAJOR, arch].join('\n')).digest('hex').slice(0, 12);
  const out = path.join(cache, `node-pty-${ptyVersion}-linux-${arch}-${key}`);
  const binary = path.join(out, 'pty.node');
  if (fs.existsSync(binary) && !process.argv.includes('--rebuild-pty')) {
    console.log(`    node-pty ${ptyVersion} for linux-${arch}: cached (${path.relative(root, out)})`);
  } else {
    requireDocker();
    const platform = DOCKER_PLATFORM[arch];
    const image = `asterism-pty-builder:${arch}`;
    step(`Preparing the build container for linux-${arch} (AlmaLinux 8, glibc 2.28${arch === 'arm64' ? ', emulated' : ''})`);
    docker(['build', '--platform', platform, '--tag', image, '-'], { input: BUILDER_DOCKERFILE });
    step(`Compiling node-pty ${ptyVersion} for linux-${arch}`);
    const input = path.join(cache, `pty-in-${arch}`);
    fs.rmSync(input, { recursive: true, force: true });
    fs.mkdirSync(path.join(input, 'node_modules'), { recursive: true });
    for (const dep of ['node-pty', 'node-addon-api']) fs.cpSync(path.join(nodeModules, dep), path.join(input, 'node_modules', dep), { recursive: true });
    fs.rmSync(path.join(input, 'node_modules', 'node-pty', 'prebuilds'), { recursive: true, force: true });
    fs.copyFileSync(nodeTgz, path.join(input, 'node.tar.gz'));
    fs.writeFileSync(path.join(input, 'build.sh'), BUILD_SCRIPT);
    fs.rmSync(out, { recursive: true, force: true });
    fs.mkdirSync(out, { recursive: true });
    docker([
      'run',
      '--rm',
      '--platform',
      platform,
      '--mount',
      `type=bind,source=${input},target=/in,readonly`,
      '--mount',
      `type=bind,source=${out},target=/out`,
      image,
      'sh',
      '/in/build.sh',
    ]);
    fs.rmSync(input, { recursive: true, force: true });
    if (!fs.existsSync(binary)) fail(`the build container produced no pty.node for linux-${arch}`);
  }
  // The symbol versions it needs must exist on the oldest supported system.
  const versions = fs.readFileSync(path.join(out, 'versions.txt'), 'utf8').split(/\s+/).filter(Boolean);
  const newest: Record<string, string> = {};
  for (const v of versions) {
    const m = /^([A-Z]+)_([\d.]+)$/.exec(v);
    if (!m) continue;
    const [, lib, ver] = m as unknown as [string, string, string];
    if (!FLOORS[lib]) fail(`pty.node for linux-${arch} needs an unexpected symbol version ${v}`);
    if (!newest[lib] || compareVersions(ver, newest[lib]!) > 0) newest[lib] = ver;
  }
  for (const [lib, ver] of Object.entries(newest)) {
    if (compareVersions(ver, FLOORS[lib]!) > 0) fail(`pty.node for linux-${arch} needs ${lib}_${ver}, newer than the supported ${lib}_${FLOORS[lib]} (delete ${out} after fixing the build)`);
  }
  const needed = fs.readFileSync(path.join(out, 'needed.txt'), 'utf8').split(/\s+/).filter(Boolean);
  console.log(`    needs ${Object.entries(newest).map(([l, v]) => `${l}_${v}`).join(', ')}; links ${needed.join(', ')}`);
  return binary;
}

const built: string[] = [];
for (const arch of arches) {
  const name = `Asterism-${pkg.version}-linux-${arch}`;
  const stage = path.join(releaseDir, name);

  step(`Staging ${name}`);
  fs.rmSync(stage, { recursive: true, force: true });
  fs.mkdirSync(path.join(stage, 'app', 'dist'), { recursive: true });
  fs.mkdirSync(path.join(stage, 'runtime'), { recursive: true });
  for (const d of ['daemon', 'shared', 'web']) fs.cpSync(path.join(root, 'dist', d), path.join(stage, 'app', 'dist', d), { recursive: true, filter: (p) => !p.endsWith('.map') });
  fs.writeFileSync(
    path.join(stage, 'app', 'package.json'),
    JSON.stringify({ name: pkg.name, version: pkg.version, private: true, type: 'module', dependencies: pkg.dependencies }, null, 2) + '\n',
  );
  fs.copyFileSync(path.join(root, 'package-lock.json'), path.join(stage, 'app', 'package-lock.json'));

  step('Installing production dependencies');
  // No install scripts: node-pty's would try to compile for the OS running this script.
  execSync('npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent', { cwd: path.join(stage, 'app'), stdio: 'inherit' });
  fs.rmSync(path.join(stage, 'app', 'package-lock.json'));

  const node = await nodeTarball(arch);
  const nodeModules = path.join(stage, 'app', 'node_modules');
  const binary = ptyBinary(arch, nodeModules, node.file);

  const pty = path.join(nodeModules, 'node-pty');
  fs.rmSync(path.join(pty, 'prebuilds'), { recursive: true, force: true });
  fs.mkdirSync(path.join(pty, 'prebuilds', `linux-${arch}`), { recursive: true });
  fs.copyFileSync(binary, path.join(pty, 'prebuilds', `linux-${arch}`, 'pty.node'));
  for (const d of ['src', 'deps', 'third_party', 'scripts', 'typings', 'build']) fs.rmSync(path.join(pty, d), { recursive: true, force: true });
  removeMatching(pty, (f) => f.endsWith('.pdb') || f.endsWith('.test.js'));
  // Source maps are never loaded at run time.
  removeMatching(nodeModules, (f) => f.endsWith('.map'));

  fs.copyFileSync(node.file, path.join(stage, 'runtime', node.name));
  fs.writeFileSync(path.join(stage, 'runtime', 'SHA256SUMS'), `${node.sha}  ${node.name}\n`);

  step('Adding installer and docs');
  for (const [from, to] of [
    ['install-linux.sh', 'install.sh'],
    ['uninstall-linux.sh', 'uninstall.sh'],
  ] as const) {
    const text = fs.readFileSync(path.join(root, 'scripts', from), 'utf8');
    if (text.includes('\r')) fail(`scripts/${from} has CRLF line endings; it would not run on Linux`);
    fs.writeFileSync(path.join(stage, to), text);
  }
  fs.writeFileSync(path.join(stage, 'PLATFORM'), `linux-${arch}\n`);
  fs.mkdirSync(path.join(stage, 'docs'));
  for (const doc of ['INSTALL.md', 'SECURITY.md', 'ARCHITECTURE.md']) {
    const src = path.join(root, 'docs', doc);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(stage, 'docs', doc));
  }
  fs.copyFileSync(path.join(root, 'README.md'), path.join(stage, 'README.md'));

  step('Archiving');
  const executables = new Set(['install.sh', 'uninstall.sh']);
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
  // Read it back: the installers must be executable and the terminal library present.
  const listed = new Map(listTar(archive).map((e) => [e.path, e]));
  for (const x of executables) if (((listed.get(`${name}/${x}`)?.mode ?? 0) & 0o111) !== 0o111) fail(`${x} is not executable in the archive`);
  if (!listed.has(`${name}/app/node_modules/node-pty/prebuilds/linux-${arch}/pty.node`)) fail('pty.node is missing from the archive');
  const out = path.join(releaseDir, `${name}.tar.gz`);
  fs.writeFileSync(out, archive);
  fs.writeFileSync(`${out}.sha256`, `${sha256(out)}  ${name}.tar.gz\n`);
  const size = (archive.length / 1024 / 1024).toFixed(1);
  console.log(`\x1b[32mRelease ready: ${out} (${size} MB, ${entries.length} entries)\x1b[0m`);
  console.log(`sha256 ${sha256(out)}`);
  built.push(name);
}
console.log('');
for (const name of built) console.log(`Install on Linux: tar -xzf ${name}.tar.gz && bash ${name}/install.sh`);
