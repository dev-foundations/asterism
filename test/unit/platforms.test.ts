// What differs between Windows and macOS (and Linux): where data lives, which environment
// sessions get, which shells are built in, how the Tailscale CLI is found, and paths in
// the UI. Platform-dependent logic takes the platform as a parameter, so all of it runs
// everywhere; the few tests that need a real Mac say so.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, test } from 'vitest';
import { builtinAgents } from '../../src/daemon/agents.ts';
import { defaultDataDir } from '../../src/daemon/config.ts';
import { composeEnv, fallbackUserPaths, linuxDefaultLang, parseShellEnvOutput, readShellEnv, shellProbePath } from '../../src/daemon/env.ts';
import { windowsBuild } from '../../src/daemon/hostApi.ts';
import { linuxOsName, parseOsRelease, startWithSystemd, systemdUnitPath, userBusEnv } from '../../src/daemon/linux.ts';
import { SleepGuard } from '../../src/daemon/macos.ts';
import { Logger } from '../../src/daemon/logger.ts';
import { ensurePtyHelperExecutable } from '../../src/daemon/session.ts';
import { cliFinder, parseStatus, tailscaleCliCandidates, tailscaleCliEnv } from '../../src/daemon/tailscale.ts';
import { pathCrumbs, shortPath } from '../../src/web/lib/format.ts';
import { PTY_FLOORS, compareVersions, newestSymbolVersions } from '../../scripts/symbolVersions.ts';
import { createTarGz, listTar } from '../../scripts/targz.ts';

const isMac = process.platform === 'darwin';
const quietLog = new Logger({ console: false, level: 'error' });

describe('data folder', () => {
  test('per platform, and ASTERISM_HOME wins everywhere', () => {
    expect(defaultDataDir('win32', { LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local' }, 'C:\\Users\\me')).toBe('C:\\Users\\me\\AppData\\Local\\Asterism');
    expect(defaultDataDir('darwin', {}, '/Users/me')).toBe('/Users/me/Library/Application Support/Asterism');
    expect(defaultDataDir('linux', {}, '/home/me')).toBe('/home/me/.local/share/asterism');
    expect(defaultDataDir('linux', { XDG_DATA_HOME: '/data' }, '/home/me')).toBe('/data/asterism');
    expect(defaultDataDir('darwin', { ASTERISM_HOME: path.resolve('/tmp/x') }, '/Users/me')).toBe(path.resolve('/tmp/x'));
  });
});

describe('session environment on macOS', () => {
  const service = { HOME: '/Users/me', USER: 'me', LOGNAME: 'me', SHELL: '/bin/zsh', TMPDIR: '/var/folders/x/', PATH: '/usr/bin:/bin:/usr/sbin:/sbin', XPC_SERVICE_NAME: 'asterism' };

  test("the login shell's exports, without the shell's own state or nested-session markers", () => {
    const shell = {
      vars: {
        HOME: '/Users/me',
        PATH: '/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin',
        LANG: 'es_ES.UTF-8',
        HOMEBREW_PREFIX: '/opt/homebrew',
        PWD: '/Users/me',
        OLDPWD: '/Users/me',
        SHLVL: '1',
        _: '/usr/bin/env',
        CLAUDECODE: '1',
        TERM: 'dumb',
      },
    };
    const env = composeEnv(service, null, 'darwin', shell);
    expect(env.PATH).toBe('/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin');
    expect(env.HOMEBREW_PREFIX).toBe('/opt/homebrew');
    expect(env.LANG).toBe('es_ES.UTF-8');
    for (const gone of ['PWD', 'OLDPWD', 'SHLVL', '_', 'CLAUDECODE', 'XPC_SERVICE_NAME']) expect(env[gone]).toBeUndefined();
    // Who the user is comes from the service when the shell did not export it.
    expect(env.USER).toBe('me');
    expect(env.TMPDIR).toBe('/var/folders/x/');
    expect(env.TERM).toBe('xterm-256color');
    expect(env.COLORTERM).toBe('truecolor');
  });

  test('what the start-up files export reaches sessions, on a Mac and on Linux, but a nested agent never', () => {
    // Set on purpose in ~/.zshrc or ~/.profile: a project .npmrc reads ${NPM_TOKEN}, for one.
    const own = {
      NPM_TOKEN: 'test-token',
      NPM_CONFIG_PREFIX: '/opt/npm-global',
      npm_config_cache: '/opt/npm-cache',
      GIT_EDITOR: 'nano',
      GIT_ASKPASS: '/usr/local/bin/askpass',
      GIT_TERMINAL_PROMPT: '0',
      VSCODE_PORTABLE: '/opt/vscode-data',
      TERM_PROGRAM: 'tmux',
      CLAUDE_CODE_USE_BEDROCK: '1',
    };
    const markers = {
      CLAUDECODE: '1',
      CLAUDE_PID: '4242',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_CODE_SSE_PORT: '40000',
      CODEX_SANDBOX: 'seatbelt',
      CODEX_SANDBOX_NETWORK_DISABLED: '1',
      CODEX_THREAD_ID: 'thread',
    };
    for (const platform of ['darwin', 'linux'] as const) {
      const env = composeEnv(service, null, platform, { vars: { PATH: '/usr/bin:/bin', ...own, ...markers, ASTERISM_HOME: '/elsewhere' } });
      for (const [name, value] of Object.entries(own)) expect(env[name], `${platform}: ${name}`).toBe(value);
      // Asterism's own variables do not reach a session on any system.
      for (const name of [...Object.keys(markers), 'ASTERISM_HOME']) expect(env[name], `${platform}: ${name}`).toBeUndefined();
    }
    // Without the login shell, what the service itself inherited is still left out.
    const fallback = composeEnv({ ...service, GIT_EDITOR: 'true', npm_lifecycle_event: 'dev', CLAUDECODE: '1' }, null, 'linux', null, () => false);
    for (const name of ['GIT_EDITOR', 'npm_lifecycle_event', 'CLAUDECODE']) expect(fallback[name], `fallback: ${name}`).toBeUndefined();
  });

  test('a UTF-8 locale when the shell sets none: the system language, else en_US', () => {
    expect(composeEnv(service, null, 'darwin', { vars: { PATH: '/usr/bin' }, defaultLang: 'es_ES.UTF-8' }).LANG).toBe('es_ES.UTF-8');
    expect(composeEnv(service, null, 'darwin', { vars: { PATH: '/usr/bin' } }).LANG).toBe('en_US.UTF-8');
    expect(composeEnv(service, null, 'darwin', { vars: { PATH: '/usr/bin', LC_ALL: 'C' } }).LANG).toBeUndefined();
    expect(composeEnv(service, null, 'linux', { vars: { PATH: '/usr/bin' } }).LANG).toBe('C.UTF-8');
  });

  test('without the login shell: the usual user folders that exist go first on PATH', () => {
    const existing = new Set(['/Users/me/.local/bin', '/opt/homebrew/bin']);
    const env = composeEnv(service, null, 'darwin', null, (d) => existing.has(d));
    expect(env.PATH).toBe('/Users/me/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin');
    expect(fallbackUserPaths('/home/me', 'linux')).not.toContain('/opt/homebrew/bin');
  });

  test('the probe output is read between its markers, whatever the start-up files print', () => {
    const out = 'Last login: today\n\x1b[1mwelcome\x1b[0m\n__ASTERISM_ENV__PATH=/a:/b\0MULTI=line1\nline2\0EQ=a=b\0__ASTERISM_ENV__trailing noise';
    expect(parseShellEnvOutput(out)).toEqual({ PATH: '/a:/b', MULTI: 'line1\nline2', EQ: 'a=b' });
    expect(parseShellEnvOutput('no markers at all')).toBeNull();
    expect(parseShellEnvOutput('__ASTERISM_ENV____ASTERISM_ENV__')).toBeNull();
  });

  test.runIf(process.platform !== 'win32')('the real login shell is read from a clean environment', async () => {
    const vars = await readShellEnv('/bin/sh', { HOME: os.homedir(), LEAKED_FROM_SERVICE: 'yes' });
    expect(vars.HOME).toBe(os.homedir());
    expect(vars.PATH).toContain('/usr/bin');
    expect(vars.LEAKED_FROM_SERVICE).toBeUndefined();
  });

  test.runIf(process.platform !== 'win32')('a shell that hangs is given up on', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-hang-'));
    const hang = path.join(dir, 'hang.sh');
    fs.writeFileSync(hang, '#!/bin/sh\nsleep 30\n', { mode: 0o755 });
    await expect(readShellEnv(hang, { HOME: dir }, 500)).rejects.toThrow(/did not finish/);
    fs.rmSync(dir, { recursive: true, force: true });
  });
});

describe('session environment on Linux', () => {
  // What a systemd user service gets: the manager's runtime folder, bus and system locale.
  const service = {
    HOME: '/home/me',
    USER: 'me',
    LOGNAME: 'me',
    SHELL: '/bin/bash',
    PATH: '/usr/local/bin:/usr/bin:/bin',
    LANG: 'de_DE.UTF-8',
    XDG_RUNTIME_DIR: '/run/user/1000',
    DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
    INVOCATION_ID: 'abc',
    ASTERISM_HOME: '/home/me/.local/share/asterism',
  };

  test("the login shell's exports plus the runtime folder and bus a new SSH login gets", () => {
    const env = composeEnv(service, null, 'linux', { vars: { HOME: '/home/me', PATH: '/home/me/.local/bin:/usr/bin:/bin', SHLVL: '1' }, defaultLang: linuxDefaultLang(service) });
    expect(env.PATH).toBe('/home/me/.local/bin:/usr/bin:/bin');
    expect(env.XDG_RUNTIME_DIR).toBe('/run/user/1000');
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBe('unix:path=/run/user/1000/bus');
    expect(env.USER).toBe('me');
    // The system locale when the shell sets none; never the service's own bookkeeping.
    expect(env.LANG).toBe('de_DE.UTF-8');
    for (const gone of ['SHLVL', 'INVOCATION_ID', 'ASTERISM_HOME']) expect(env[gone]).toBeUndefined();
    // The shell's own values win.
    expect(composeEnv(service, null, 'linux', { vars: { PATH: '/usr/bin', XDG_RUNTIME_DIR: '/tmp/rt' } }).XDG_RUNTIME_DIR).toBe('/tmp/rt');
  });

  test('a Mac never takes them from the service', () => {
    const env = composeEnv(service, null, 'darwin', { vars: { PATH: '/usr/bin' } });
    expect(env.XDG_RUNTIME_DIR).toBeUndefined();
    expect(env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
  });

  test('the system locale counts only when it is UTF-8; otherwise C.UTF-8', () => {
    expect(linuxDefaultLang({ LANG: 'en_US.UTF-8' })).toBe('en_US.UTF-8');
    expect(linuxDefaultLang({ LANG: 'C.utf8' })).toBe('C.utf8');
    expect(linuxDefaultLang({ LANG: 'C' })).toBeUndefined();
    expect(linuxDefaultLang({})).toBeUndefined();
    expect(composeEnv({ ...service, LANG: 'POSIX' }, null, 'linux', { vars: { PATH: '/usr/bin' }, defaultLang: linuxDefaultLang({ LANG: 'POSIX' }) }).LANG).toBe('C.UTF-8');
  });

  test('the login shell starts from the PATH a login starts from, so /usr/local/bin is kept', () => {
    // Ubuntu's /etc/profile sets no PATH: a login has it from PAM before any shell file runs.
    expect(shellProbePath('linux').split(':')).toEqual(['/usr/local/sbin', '/usr/local/bin', '/usr/sbin', '/usr/bin', '/sbin', '/bin']);
    // macOS: path_helper in /etc/zprofile adds the rest to the bare system PATH.
    expect(shellProbePath('darwin')).toBe('/usr/bin:/bin:/usr/sbin:/sbin');
  });

  test('names that differ only in case stay two variables; on Windows they are one', () => {
    const vars = { PATH: '/usr/bin', HTTP_PROXY: 'http://upper:3128', http_proxy: 'http://lower:3128' };
    for (const platform of ['linux', 'darwin'] as const) {
      const fromShell = composeEnv(service, null, platform, { vars });
      expect([fromShell.HTTP_PROXY, fromShell.http_proxy]).toEqual(['http://upper:3128', 'http://lower:3128']);
      // The same without the login shell (the service's own environment).
      const inherited = composeEnv({ ...service, ...vars }, null, platform, null, () => false);
      expect([inherited.HTTP_PROXY, inherited.http_proxy]).toEqual(['http://upper:3128', 'http://lower:3128']);
    }
    const windows = composeEnv({}, { machine: { TEMP: 'C:\\machine' }, user: { Temp: 'C:\\user' } }, 'win32');
    expect(Object.entries(windows).filter(([name]) => name.toUpperCase() === 'TEMP')).toEqual([['TEMP', 'C:\\user']]);
  });
});

describe('the Windows build number', () => {
  test('is read on Windows only: a Linux kernel or macOS version is not a build', () => {
    expect(windowsBuild('win32', '10.0.26100')).toBe(26100);
    // WSL 2, Fedora and Debian 13 kernels have a third number; it used to be sent to viewers
    // as a Windows build, which turned off re-wrapping in their terminals.
    expect(windowsBuild('linux', '5.15.167.4-microsoft-standard-WSL2')).toBe(0);
    expect(windowsBuild('linux', '6.12.48+deb13-amd64')).toBe(0);
    expect(windowsBuild('darwin', '25.6.1')).toBe(0);
  });
});

describe('Linux service and system', () => {
  test('the systemd unit lives in the user configuration folder', () => {
    expect(systemdUnitPath('/home/me', {})).toBe('/home/me/.config/systemd/user/asterism.service');
    expect(systemdUnitPath('/home/me', { XDG_CONFIG_HOME: '/cfg' })).toBe('/cfg/systemd/user/asterism.service');
    expect(systemdUnitPath('/home/me', { XDG_CONFIG_HOME: 'relative' })).toBe('/home/me/.config/systemd/user/asterism.service');
  });

  test('without XDG_RUNTIME_DIR (su -), systemctl --user is pointed at the running manager', () => {
    const bus = (p: string) => p === '/run/user/1000/bus';
    expect(userBusEnv({ PATH: '/usr/bin' }, 1000, bus)).toEqual({ PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000' });
    expect(userBusEnv({ PATH: '/usr/bin' }, 1001, bus)).toEqual({ PATH: '/usr/bin' });
    expect(userBusEnv({ XDG_RUNTIME_DIR: '/run/user/7' }, 1000, bus)).toEqual({ XDG_RUNTIME_DIR: '/run/user/7' });
  });

  test('asterism start goes through systemd also after failed starts tripped its start limit', () => {
    // systemd refuses every start of a unit that hit its start limit until its failed state is cleared
    const systemd = () => {
      let limitHit = true;
      const asked: string[] = [];
      const systemctl = (verb: string) => {
        asked.push(verb);
        if (verb === 'reset-failed') limitHit = false;
        return verb === 'start' && limitHit ? 1 : 0;
      };
      return { asked, systemctl };
    };
    const tripped = systemd();
    expect(startWithSystemd('linux', () => true, tripped.systemctl)).toBe(true);
    expect(tripped.asked).toEqual(['reset-failed', 'start']);
    // No unit (installed with --no-autostart), or not Linux: systemd is not asked at all.
    for (const [platform, unit] of [['linux', false], ['darwin', true]] as const) {
      const untouched = systemd();
      expect(startWithSystemd(platform, () => unit, untouched.systemctl)).toBe(false);
      expect(untouched.asked).toEqual([]);
    }
  });

  test("the distribution's name from os-release", () => {
    expect(parseOsRelease('PRETTY_NAME="Ubuntu 24.04.1 LTS"\nNAME="Ubuntu"\nVERSION_ID="24.04"\n')).toBe('Ubuntu 24.04.1 LTS');
    expect(parseOsRelease("PRETTY_NAME='Debian GNU/Linux 12 (bookworm)'\r\nID=debian\r\n")).toBe('Debian GNU/Linux 12 (bookworm)');
    expect(parseOsRelease('NAME=Fedora\nVERSION_ID=41\n')).toBe('Fedora 41');
    expect(parseOsRelease('PRETTY_NAME="Say \\"hi\\"\\u0007"\n')).toBe('Say "hi"\\u0007');
    expect(parseOsRelease('PRETTY_NAME="a\u0007b"')).toBe('ab');
    expect(parseOsRelease('# nothing here\n')).toBeUndefined();
    expect(parseOsRelease(`PRETTY_NAME="${'x'.repeat(200)}"`)).toHaveLength(80);
  });

  test.runIf(process.platform === 'linux')("this machine's own name", () => {
    expect(linuxOsName()).toMatch(/\S/);
  });

  test('the Tailscale CLI: PATH, then where the packages put it', () => {
    expect(tailscaleCliCandidates('linux', '/usr/local/bin:/usr/bin')).toEqual(['/usr/local/bin/tailscale', '/usr/bin/tailscale']);
    expect(tailscaleCliCandidates('linux', '')).toEqual(['/usr/bin/tailscale', '/usr/local/bin/tailscale']);
    expect(tailscaleCliEnv('linux', { PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin' });
  });

  test('a server enrolled with a tagged auth key is marked tagged; a person\'s device is not', () => {
    const tagged = parseStatus({ BackendState: 'Running', Self: { UserID: 2, Tags: ['tag:server'], TailscaleIPs: ['100.64.0.9'] }, User: { '2': { LoginName: 'tagged-devices' } } });
    expect(tagged.self.tagged).toBe(true);
    const mine = parseStatus({ BackendState: 'Running', Self: { UserID: 1, TailscaleIPs: ['100.64.0.8'] }, User: { '1': { LoginName: 'me@example.com' } } });
    expect(mine.self.tagged).toBeUndefined();
    expect(mine.self.login).toBe('me@example.com');
  });
});

describe('built-in agents', () => {
  test('Windows: PowerShell and Command Prompt; macOS: the login shell', () => {
    expect(builtinAgents('win32').map((a) => a.id)).toEqual(['claude', 'codex', 'pwsh', 'cmd']);
    const mac = builtinAgents('darwin', '/bin/zsh');
    expect(mac.map((a) => a.id)).toEqual(['claude', 'codex', 'shell']);
    expect(mac[2]).toMatchObject({ name: 'zsh', kind: 'shell', command: '/bin/zsh', args: ['-l'] });
    expect(builtinAgents('linux', '/usr/bin/fish')[2]).toMatchObject({ name: 'fish', command: '/usr/bin/fish' });
  });
});

describe('Tailscale CLI', () => {
  test("macOS: the app's CLI is found without PATH, and is asked to act as a CLI", () => {
    const mac = tailscaleCliCandidates('darwin', '/usr/bin:/bin');
    expect(mac).toEqual(['/usr/bin/tailscale', '/bin/tailscale', '/usr/local/bin/tailscale', '/opt/homebrew/bin/tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']);
    expect(tailscaleCliEnv('darwin', { PATH: '/usr/bin' })).toEqual({ PATH: '/usr/bin', TAILSCALE_BE_CLI: '1' });
    expect(tailscaleCliEnv('win32', { PATH: 'C:\\x' })).toEqual({ PATH: 'C:\\x' });
  });

  test('Windows: PATH, then Program Files', () => {
    expect(tailscaleCliCandidates('win32', 'C:\\Tools;;', 'C:\\Program Files')).toEqual(['C:\\Tools\\tailscale.exe', 'C:\\Program Files\\Tailscale\\tailscale.exe']);
  });

  test('Tailscale installed after the service started is found without a restart', () => {
    const installed = new Set<string>();
    const looked: string[] = [];
    const find = cliFinder(
      () => ['/usr/local/bin/tailscale', '/usr/bin/tailscale'],
      (file) => {
        looked.push(file);
        return installed.has(file);
      },
    );
    expect(find()).toBeNull();
    expect(find()).toBeNull();
    installed.add('/usr/bin/tailscale');
    expect(find()).toBe('/usr/bin/tailscale');
    // A hit is remembered: no more looking.
    const looks = looked.length;
    expect(find()).toBe('/usr/bin/tailscale');
    expect(looked.length).toBe(looks);
  });
});

describe('paths in the UI', () => {
  test('breadcrumbs keep the root: a drive on Windows, / on macOS', () => {
    expect(pathCrumbs('C:\\Users\\me')).toEqual([
      { name: 'C:', path: 'C:\\' },
      { name: 'Users', path: 'C:\\Users' },
      { name: 'me', path: 'C:\\Users\\me' },
    ]);
    expect(pathCrumbs('/Users/me/Projects')).toEqual([
      { name: '/', path: '/' },
      { name: 'Users', path: '/Users' },
      { name: 'me', path: '/Users/me' },
      { name: 'Projects', path: '/Users/me/Projects' },
    ]);
    expect(pathCrumbs('/')).toEqual([{ name: '/', path: '/' }]);
  });

  test('shortened paths keep the leading slash', () => {
    const long = '/Users/me/Development/clients/acme/websites/marketing-site-2026/packages/web';
    const short = shortPath(long, 40);
    expect(short.startsWith('/Users/…/')).toBe(true);
    expect(short.endsWith('/web')).toBe(true);
    expect(short.length).toBeLessThanOrEqual(40);
    expect(shortPath('C:\\Users\\me\\Development\\clients\\acme\\websites\\marketing-site-2026\\web', 40).startsWith('C:\\…\\')).toBe(true);
  });
});

describe('macOS only', () => {
  test.runIf(isMac)("node-pty's spawn helper is made executable", () => {
    ensurePtyHelperExecutable(quietLog);
    const helper = path.join(path.dirname(createRequire(import.meta.url).resolve('node-pty/package.json')), 'prebuilds', `darwin-${process.arch}`, 'spawn-helper');
    expect(fs.statSync(helper).mode & 0o111).toBe(0o111);
  });

  test.runIf(isMac)('the Mac stays awake only while sessions run', async () => {
    const guard = new SleepGuard(quietLog, true);
    guard.update(1);
    expect(guard.active).toBe(true);
    guard.update(2);
    expect(guard.active).toBe(true);
    guard.update(0);
    expect(guard.active).toBe(false);
    guard.stop();
  });

  test('elsewhere the guard does nothing', () => {
    const guard = new SleepGuard(quietLog, false);
    guard.update(3);
    expect(guard.active).toBe(false);
  });
});

describe('macOS package archive', () => {
  test('permissions and long paths survive, as macOS tar reads them', () => {
    const deep = `Asterism-1.0.0-macos-arm64/app/node_modules/${'very-long-package-name/'.repeat(8)}index.js`;
    const archive = createTarGz([
      { path: 'Asterism-1.0.0-macos-arm64', type: 'dir', mode: 0o755 },
      { path: 'Asterism-1.0.0-macos-arm64/install.sh', type: 'file', mode: 0o755, data: Buffer.from('#!/bin/bash\necho hi\n') },
      { path: 'Asterism-1.0.0-macos-arm64/app/node_modules/@xterm/addon-serialize/lib/addon-serialize.mjs.long-enough-name-to-need-a-prefix.js', type: 'file', mode: 0o644, data: Buffer.from('x') },
      { path: deep, type: 'file', mode: 0o644, data: Buffer.alloc(1000, 65) },
    ]);
    const listed = listTar(archive);
    expect(listed.map((e) => e.path)).toEqual([
      'Asterism-1.0.0-macos-arm64',
      'Asterism-1.0.0-macos-arm64/install.sh',
      'Asterism-1.0.0-macos-arm64/app/node_modules/@xterm/addon-serialize/lib/addon-serialize.mjs.long-enough-name-to-need-a-prefix.js',
      deep,
    ]);
    expect(listed[0]).toMatchObject({ type: 'dir', mode: 0o755 });
    expect(listed[1]).toMatchObject({ type: 'file', mode: 0o755, size: 20 });
    expect(listed[3]).toMatchObject({ mode: 0o644, size: 1000 });
  });
});

describe('Linux package: what the terminal library needs from the system', () => {
  // What package-linux.ts lists (objdump -T) for the pty.node builds of node-pty 1.1.0.
  const x64 = ['CXXABI_1.3', 'CXXABI_1.3.8', 'CXXABI_1.3.9', 'GLIBCXX_3.4', 'GLIBCXX_3.4.11', 'GLIBCXX_3.4.14', 'GLIBCXX_3.4.22', 'GLIBC_2.14', 'GLIBC_2.2.5', 'GLIBC_2.28', 'GLIBC_2.8'];
  const arm64 = ['CXXABI_1.3', 'CXXABI_1.3.8', 'CXXABI_1.3.9', 'GLIBCXX_3.4', 'GLIBCXX_3.4.11', 'GLIBCXX_3.4.14', 'GLIBCXX_3.4.22', 'GLIBC_2.17', 'GLIBC_2.28'];

  test('the builds that ship load on the oldest supported system; the newest version of each library counts', () => {
    for (const build of [x64, arm64]) expect(newestSymbolVersions(build, PTY_FLOORS)).toEqual({ CXXABI: '1.3.9', GLIBCXX: '3.4.22', GLIBC: '2.28' });
  });

  test('a list without a glibc version is refused: listing the symbols failed, so nothing was checked', () => {
    // The build script pipes objdump into grep without pipefail: a failure leaves the list empty.
    expect(() => newestSymbolVersions([], PTY_FLOORS)).toThrow('lists no GLIBC_ symbol version');
    expect(() => newestSymbolVersions(['GLIBC_'], PTY_FLOORS)).toThrow('lists no GLIBC_ symbol version');
    expect(() => newestSymbolVersions(['CXXABI_1.3.9', 'GLIBCXX_3.4.22'], PTY_FLOORS)).toThrow('lists no GLIBC_ symbol version');
  });

  test('a version newer than the oldest supported system has, or a library with no floor, is refused', () => {
    expect(() => newestSymbolVersions([...x64, 'GLIBC_2.34'], PTY_FLOORS)).toThrow('needs GLIBC_2.34, newer than the supported GLIBC_2.28');
    expect(() => newestSymbolVersions([...arm64, 'GLIBCXX_3.4.30'], PTY_FLOORS)).toThrow('needs GLIBCXX_3.4.30');
    expect(() => newestSymbolVersions([...x64, 'GCC_3.0'], PTY_FLOORS)).toThrow('unexpected symbol version GCC_3.0');
  });

  test('versions compare as numbers, not as text', () => {
    expect(compareVersions('2.28', '2.3')).toBe(1);
    expect(compareVersions('2.3', '2.28')).toBe(-1);
    expect(compareVersions('1.3', '1.3.0')).toBe(0);
    expect(newestSymbolVersions(['GLIBC_2.3', 'GLIBC_2.28', 'GLIBC_2.10'], PTY_FLOORS)).toEqual({ GLIBC: '2.28' });
  });
});
