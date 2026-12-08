import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import { decodePairingCode, encodePairingCode } from '../../src/shared/protocol.ts';
import { buildLaunch, quoteBatchArg, resolveExecutable } from '../../src/daemon/agents.ts';
import { loadConfig } from '../../src/daemon/config.ts';
import { composeEnv, isScrubbed } from '../../src/daemon/env.ts';
import { safeEqual } from '../../src/daemon/http.ts';
import { validateHost } from '../../src/daemon/hub.ts';
import { isFocusReport, isTerminalReport } from '../../src/daemon/session.ts';
import { isTailnetAddress } from '../../src/daemon/tailscale.ts';

describe('pairing codes', () => {
  test('round-trip, including non-ASCII machine names', () => {
    const code = encodePairingCode({ name: 'Estación-Ñu', host: '100.101.102.103', port: 7420, token: 'abc_DEF-123' });
    expect(code.startsWith('AST1.')).toBe(true);
    expect(decodePairingCode(`  ${code}\n`)).toEqual({ v: 1, name: 'Estación-Ñu', host: '100.101.102.103', dns: undefined, port: 7420, token: 'abc_DEF-123' });
  });

  test('reject foreign or damaged codes', () => {
    expect(() => decodePairingCode('hello')).toThrow(/Not an Asterism/);
    expect(() => decodePairingCode('AST1.%%%')).toThrow(/damaged/);
    expect(() => decodePairingCode('AST1.' + Buffer.from('{"v":1}').toString('base64url'))).toThrow(/incomplete/);
  });
});

describe('tailnet addresses', () => {
  test.each([
    ['100.64.0.1', true],
    ['100.127.255.254', true],
    ['::ffff:100.100.1.2', true],
    ['fd7a:115c:a1e0:ab12::1', true],
    ['100.63.255.255', false],
    ['100.128.0.1', false],
    ['127.0.0.1', false],
    ['192.168.1.10', false],
    ['fe80::1', false],
    [undefined, false],
  ])('%s -> %s', (addr, expected) => {
    expect(isTailnetAddress(addr)).toBe(expected);
  });
});

describe('session environment', () => {
  // What a daemon started from inside a Claude Code session inherits.
  const inherited = {
    CLAUDECODE: '1',
    CLAUDE_CODE_ENTRYPOINT: 'cli',
    CLAUDE_CODE_CHILD_SESSION: '1',
    CLAUDE_CODE_MESSAGING_TOKEN: 'secret',
    CLAUDE_PID: '123',
    GIT_EDITOR: 'true',
    GIT_TERMINAL_PROMPT: '0',
    WT_SESSION: 'abc',
    npm_lifecycle_event: 'dev',
    Path: 'C:\\stale;C:\\only-in-parent-shell',
    USERPROFILE: 'C:\\Users\\me',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    SystemRoot: 'C:\\WINDOWS',
    ASTERISM_HOME: 'x',
    FOO: 'old',
  };

  test('Windows: a fresh-terminal environment from the registry, nothing leaked from the parent process', () => {
    const env = composeEnv(
      inherited,
      {
        machine: { Path: 'C:\\Windows;C:\\Tools', FOO: 'machine', ComSpec: 'C:\\WINDOWS\\system32\\cmd.exe' },
        user: { PATH: 'C:\\Users\\me\\bin', FOO: 'user', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\Git\\bin\\bash.exe', CODEX_HOME: 'D:\\codex' },
      },
      'win32',
    );
    for (const leaked of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_CHILD_SESSION', 'CLAUDE_CODE_MESSAGING_TOKEN', 'CLAUDE_PID', 'GIT_EDITOR', 'GIT_TERMINAL_PROMPT', 'WT_SESSION', 'npm_lifecycle_event', 'ASTERISM_HOME']) {
      expect(env[leaked], leaked).toBeUndefined();
    }
    expect(env.Path).toBe('C:\\Windows;C:\\Tools;C:\\Users\\me\\bin');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'PATH')).toHaveLength(1);
    expect(env.FOO).toBe('user');
    expect(env.USERPROFILE).toBe('C:\\Users\\me');
    expect(env.APPDATA).toBe('C:\\Users\\me\\AppData\\Roaming');
    expect(env.SystemRoot).toBe('C:\\WINDOWS');
    // The user's own persisted CLI settings are kept.
    expect(env.CLAUDE_CODE_GIT_BASH_PATH).toBe('C:\\Git\\bin\\bash.exe');
    expect(env.CODEX_HOME).toBe('D:\\codex');
    expect(env.COLORTERM).toBe('truecolor');
  });

  test('Windows: USERNAME is the signed-in user, not the machine-wide SYSTEM', () => {
    // Every Windows PC keeps USERNAME=SYSTEM among its Machine variables; a new terminal still
    // gets the signed-in user, because Windows applies the logon's own values after them.
    const env = composeEnv(
      { ...inherited, USERNAME: 'me', USERDOMAIN: 'PC' },
      { machine: { USERNAME: 'SYSTEM', Path: 'C:\\Windows', PATHEXT: '.COM;.EXE' }, user: { PATH: 'C:\\Users\\me\\bin' } },
      'win32',
    );
    expect(env.USERNAME).toBe('me');
    expect(env.USERDOMAIN).toBe('PC');
    expect(Object.keys(env).filter((k) => k.toUpperCase() === 'USERNAME')).toHaveLength(1);
    expect(env.USERPROFILE).toBe('C:\\Users\\me');
    expect(env.PATHEXT).toBe('.COM;.EXE');
  });

  test('fallback (no registry): inherited environment minus nested-session markers', () => {
    const env = composeEnv(inherited, null, 'win32');
    expect(env.CLAUDECODE).toBeUndefined();
    expect(env.CLAUDE_CODE_MESSAGING_TOKEN).toBeUndefined();
    expect(env.GIT_EDITOR).toBeUndefined();
    expect(env.FOO).toBe('old');
    expect(isScrubbed('ANTHROPIC_API_KEY')).toBe(false);
    expect(isScrubbed('CLAUDE_CONFIG_DIR')).toBe(false);
    expect(isScrubbed('CLAUDE_CODE_GIT_BASH_PATH')).toBe(false);
    expect(isScrubbed('CODEX_HOME')).toBe(false);
  });
});

describe('command resolution', () => {
  let dir: string;
  let first: string;
  let second: string;
  let env: { PATH: string; PATHEXT: string };
  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-resolve-'));
    first = path.join(dir, 'first');
    second = path.join(dir, 'second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    fs.writeFileSync(path.join(first, 'tool.cmd'), '@echo off');
    fs.writeFileSync(path.join(second, 'tool.exe'), '');
    fs.writeFileSync(path.join(second, 'other.exe'), '');
    env = { PATH: `${first};"${second}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' };
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('PATH order wins over PATHEXT order, like cmd.exe', () => {
    expect(resolveExecutable('tool', env, 'win32')).toBe(path.join(first, 'tool.cmd'));
    expect(resolveExecutable('other', env, 'win32')).toBe(path.join(second, 'other.exe'));
    expect(resolveExecutable('tool.exe', env, 'win32')).toBe(path.join(second, 'tool.exe'));
    expect(resolveExecutable('missing', env, 'win32')).toBeUndefined();
  });

  test('batch shims run through cmd.exe; executables run directly', () => {
    const shim = buildLaunch('C:\\npm\\claude.cmd', ['--model', 'a b'], { ComSpec: 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
    expect(shim.file).toBe('C:\\Windows\\System32\\cmd.exe');
    expect(shim.args).toBe('/d /e:ON /v:OFF /s /c "C:\\npm\\claude.cmd --model "a b""');
    const exe = buildLaunch('C:\\bin\\codex.exe', ['--x'], {}, 'win32');
    expect(exe).toEqual({ file: 'C:\\bin\\codex.exe', args: ['--x'], resolvedPath: 'C:\\bin\\codex.exe' });
  });

  test('an argument for a batch file is quoted for cmd.exe, which reads it first', () => {
    expect(quoteBatchArg('plain')).toBe('plain');
    expect(quoteBatchArg('--model=x')).toBe('"--model=x"');
    expect(quoteBatchArg('two words')).toBe('"two words"');
    expect(quoteBatchArg('')).toBe('""');
    // A quote is doubled, never \": cmd.exe would take the quoted text for finished there.
    expect(quoteBatchArg('say "hi" & more')).toBe('"say ""hi"" & more"');
    expect(quoteBatchArg('C:\\path with space\\')).toBe('"C:\\path with space\\\\"');
    expect(quoteBatchArg('100% of %PATH%')).toBe('"100%%cd:~,% of %%cd:~,%PATH%%cd:~,%"');
  });

  test('what cmd.exe would cut or cannot take is refused, not passed on damaged', () => {
    const env = { ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    expect(() => buildLaunch('C:\\npm\\claude.cmd', ['line one\nline two'], env, 'win32')).toThrow(/line break/);
    expect(() => buildLaunch('C:\\npm\\claude.cmd', ['x'.repeat(8200)], env, 'win32')).toThrow(/too long/);
    // An executable takes both: no cmd.exe reads its command line.
    expect(buildLaunch('C:\\bin\\claude.exe', ['line one\nline two', 'x'.repeat(8200)], env, 'win32').args).toHaveLength(2);
  });

  // The real cmd.exe and two batch files: a one-line one, and one laid out as npm writes them.
  test.runIf(process.platform === 'win32')('every argument reaches the program behind a batch file as it was written, and none runs as a command', () => {
    const echo = path.join(dir, 'echo.mjs');
    fs.writeFileSync(echo, "process.stdout.write('ARGS ' + JSON.stringify(process.argv.slice(2)) + '\\n');\n");
    const oneLine = path.join(dir, 'one line.cmd');
    fs.writeFileSync(oneLine, `@"${process.execPath}" "${echo}" %*\r\n`);
    const likeNpm = path.join(dir, 'like-npm.cmd');
    fs.writeFileSync(
      likeNpm,
      ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL', 'CALL :find_dp0', `SET "_prog=${process.execPath}"`, `endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "${echo}" %*`, ''].join('\r\n'),
    );
    const planted = path.join(dir, 'planted.txt');
    const plant = `echo x> "${planted}"`;
    const cases: string[][] = [
      ['plain words here'],
      ['--model', 'a b', ''],
      ['say "hi" to them'],
      [`a" & ${plant} & "b`],
      [`a" & ${plant} & rem `],
      [`a ^" & ${plant} & ^" b`],
      [`a" | ${plant}`, `b" && ${plant}`],
      ['percent %PATH% and %COMSPEC% here', '100% done, 50% left', '%', '%%', '%cd% %~dp0 %1 %*'],
      ['caret ^ amp & pipe | lt < gt > paren ( ) ; , = here'],
      ['bang ! and !PATH! here'],
      ['trailing backslash \\', 'quote after backslash \\" end', 'two \\\\" end'],
      ["single 'quotes' and `backticks`", 'unicode ñ é 日本 – — here', 'tab\there'],
      ['"', '"" two', 'ends with quote"', '"starts with quote'],
    ];
    for (const shim of [oneLine, likeNpm]) {
      for (const args of cases) {
        const launch = buildLaunch(shim, args, { ComSpec: process.env.ComSpec ?? 'C:\\Windows\\System32\\cmd.exe' }, 'win32');
        const output = spawnSync(launch.file, [launch.args as string], { windowsVerbatimArguments: true, encoding: 'utf8', cwd: dir }).stdout;
        expect(JSON.parse(/ARGS (.*)/.exec(output)![1]!), `${path.basename(shim)} ${JSON.stringify(args)}`).toEqual(args);
        expect(fs.existsSync(planted), `a command ran: ${JSON.stringify(args)}`).toBe(false);
      }
    }
  });
});

describe('terminal input classification', () => {
  test('automatic terminal reports are recognised', () => {
    for (const r of ['\x1b[12;40R', '\x1b[?62;22c', '\x1b[>0;276;0c', '\x1b[0n', '\x1b[?2004;1$y', '\x1b]11;rgb:1e1e/1e1e/1e1e\x1b\\', '\x1bP>|xterm(1)\x1b\\']) {
      expect(isTerminalReport(r)).toBe(true);
    }
  });

  test('keystrokes are never mistaken for reports', () => {
    for (const k of ['a', '\r', '\x03', '\x1b', '\x1b[A', '\x1b[Z', '\x1b[1;5C', '\x1b[200~pasted\x1b[201~', 'y\r']) {
      expect(isTerminalReport(k)).toBe(false);
    }
    expect(isFocusReport('\x1b[I')).toBe(true);
    expect(isFocusReport('\x1b[A')).toBe(false);
  });
});

describe('small security helpers', () => {
  test('token comparison', () => {
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abd', 'abc')).toBe(false);
    expect(safeEqual(undefined, 'abc')).toBe(false);
    expect(safeEqual('abc', '')).toBe(false);
  });

  test('machine hosts cannot smuggle paths or credentials', () => {
    expect(validateHost('100.64.1.2')).toBe('100.64.1.2');
    expect(validateHost('build-pc.tail1234.ts.net')).toBe('build-pc.tail1234.ts.net');
    expect(validateHost('[fd7a:115c:a1e0::1]')).toBe('fd7a:115c:a1e0::1');
    expect(() => validateHost('evil.com/path')).toThrow();
    expect(() => validateHost('user@host')).toThrow();
    expect(() => validateHost('')).toThrow();
  });
});

describe('configuration file', () => {
  test('a config.json that cannot be parsed is refused and left untouched', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-config-'));
    try {
      const file = path.join(dir, 'config.json');
      const broken = '{\n  "port": 7420,\n  "agents": [],\n}\n'; // a hand edit with a trailing comma
      fs.writeFileSync(file, broken);
      expect(() => loadConfig(dir)).toThrow(/config\.json/);
      expect(fs.readFileSync(file, 'utf8')).toBe(broken);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a config.json saved with a byte order mark (Windows PowerShell 5.1, Notepad) is read', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-config-'));
    try {
      fs.writeFileSync(path.join(dir, 'config.json'), '\uFEFF{ "port": 7431, "bindTailscale": false }');
      expect(loadConfig(dir)).toMatchObject({ port: 7431, bindTailscale: false });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
