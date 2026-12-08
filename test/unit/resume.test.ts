// The resume recipes of Claude Code and Codex: which arguments continue a conversation, which
// already choose one, and how Asterism reads the agents' records (ids and folders only).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, test } from 'vitest';
import { AgentRegistry, builtinAgents } from '../../src/daemon/agents.ts';
import {
  CLAUDE_RECIPE,
  CODEX_RECIPE,
  choosesConversation,
  claudeRecords,
  codexThreads,
  hasBareWord,
  placeArgs,
  readClaudeRecord,
  recipeArgs,
  recipeFor,
  runsOtherCommand,
  uuidv7Time,
  withoutConversationArgs,
} from '../../src/daemon/conversations.ts';
import { Logger } from '../../src/daemon/logger.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'asterism-resume-unit-'));
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

describe('recipes', () => {
  test('claude and codex commands get theirs wherever they are installed; anything else gets none', () => {
    for (const cmd of ['claude', 'C:\\Users\\me\\.local\\bin\\claude.exe', '/opt/homebrew/bin/claude', 'claude.cmd']) expect(recipeFor(cmd, undefined)).toBe(CLAUDE_RECIPE);
    for (const cmd of ['codex', 'C:\\Programs\\Codex\\bin\\codex.exe', '/usr/local/bin/codex']) expect(recipeFor(cmd, undefined)).toBe(CODEX_RECIPE);
    for (const cmd of ['pwsh', 'node', 'claude-wrapper', 'my-codex']) expect(recipeFor(cmd, undefined)).toBeUndefined();
    expect(recipeFor('claude', false)).toBeUndefined();
    expect(recipeFor('wrapper.cmd', 'codex')).toBe(CODEX_RECIPE);
  });

  test("an agent's own recipe in config.json needs {id} where the conversation goes", () => {
    expect(recipeFor('aider', { exact: ['--restore', '{id}'], list: ['--sessions'] })).toEqual({ pin: undefined, exact: ['--restore', '{id}'], list: ['--sessions'], at: 'end' });
    expect(recipeFor('aider', { exact: ['--restore'] })).toBeUndefined();
    expect(recipeFor('aider', { exact: ['--restore', '{id}'], pin: ['--id'] })).toBeUndefined();
    expect(recipeFor('aider', { exact: 'nope' })).toBeUndefined();
  });

  test('the registry: built-ins have recipes, shells none; a changed built-in keeps its recipe unless told otherwise', () => {
    const log = new Logger({ console: false, level: 'error' });
    const reg = new AgentRegistry(
      [
        { id: 'claude', command: 'C:\\tools\\claude-launcher.cmd' },
        { id: 'codex', command: 'codex', resume: false },
        { id: 'claude-work', command: 'claude', args: ['--settings', 'work.json'] },
        { id: 'zsh-claude', kind: 'shell', command: 'claude' },
      ],
      log,
    );
    expect(reg.get('claude')!.resume).toBe(CLAUDE_RECIPE);
    expect(reg.get('codex')!.resume).toBeUndefined();
    expect(reg.get('claude-work')!.resume).toBe(CLAUDE_RECIPE);
    expect(reg.get('zsh-claude')!.resume).toBeUndefined();
    // Every built-in shell of every system (the registry above only has this machine's).
    for (const platform of ['win32', 'darwin', 'linux'] as const) {
      const builtins = builtinAgents(platform, '/bin/zsh');
      const all = new AgentRegistry([], log, builtins);
      const shells = builtins.filter((a) => a.kind === 'shell');
      expect(shells.map((a) => a.id), platform).toEqual(platform === 'win32' ? ['pwsh', 'cmd'] : ['shell']);
      for (const shell of shells) expect(all.get(shell.id)?.resume, `${platform}: ${shell.id}`).toBeUndefined();
      for (const agent of ['claude', 'codex']) expect(all.get(agent)?.resume, `${platform}: ${agent}`).toBeDefined();
    }
  });
});

describe('arguments', () => {
  test("Claude Code's options go last, Codex's resume subcommand first", () => {
    expect(placeArgs(CLAUDE_RECIPE, ['--model', 'opus'], recipeArgs(CLAUDE_RECIPE, 'exact', 'ID'))).toEqual(['--model', 'opus', '--resume', 'ID']);
    expect(placeArgs(CLAUDE_RECIPE, [], recipeArgs(CLAUDE_RECIPE, 'pin', 'ID'))).toEqual(['--session-id', 'ID']);
    expect(placeArgs(CLAUDE_RECIPE, ['--model', 'opus'], recipeArgs(CLAUDE_RECIPE, 'list'))).toEqual(['--model', 'opus', '--resume']);
    expect(placeArgs(CODEX_RECIPE, ['--search'], recipeArgs(CODEX_RECIPE, 'exact', 'ID'))).toEqual(['resume', 'ID', '--search']);
    expect(placeArgs(CODEX_RECIPE, ['--search'], recipeArgs(CODEX_RECIPE, 'list'))).toEqual(['resume', '--search']);
    expect(placeArgs(undefined, ['a'], ['b'])).toEqual(['a']);
  });

  test('the arguments that already choose a Claude Code conversation are recognised and dropped', () => {
    const cases: [string[], string[]][] = [
      [['--continue', '--model', 'opus'], ['--model', 'opus']],
      [['-c'], []],
      [['--resume'], []],
      [['--resume', 'abc', '--verbose'], ['--verbose']],
      [['-r', '--verbose'], ['--verbose']],
      [['--resume=abc'], []],
      [['--session-id', 'abc', '--fork-session'], []],
      [['--session-id=abc'], []],
      [['--model', 'opus'], ['--model', 'opus']],
      [['--', '--continue'], ['--', '--continue']],
    ];
    for (const [args, rest] of cases) {
      expect(withoutConversationArgs(CLAUDE_RECIPE, args), args.join(' ')).toEqual(rest);
      expect(choosesConversation(CLAUDE_RECIPE, args), args.join(' ')).toBe(rest.length !== args.length);
    }
  });

  test('a Codex resume or fork subcommand is dropped with its options; other subcommands are not interactive sessions', () => {
    expect(withoutConversationArgs(CODEX_RECIPE, ['resume', '--last'])).toEqual([]);
    expect(withoutConversationArgs(CODEX_RECIPE, ['resume', '01a2', '--search'])).toEqual(['--search']);
    expect(withoutConversationArgs(CODEX_RECIPE, ['fork', '--all', '01a2'])).toEqual([]);
    expect(withoutConversationArgs(CODEX_RECIPE, ['--search'])).toEqual(['--search']);
    expect(choosesConversation(CODEX_RECIPE, ['resume', '--last'])).toBe(true);
    expect(choosesConversation(CODEX_RECIPE, ['--search'])).toBe(false);
    expect(runsOtherCommand(CODEX_RECIPE, ['exec', 'fix it'])).toBe(true);
    expect(runsOtherCommand(CODEX_RECIPE, ['resume'])).toBe(false);
    expect(runsOtherCommand(CLAUDE_RECIPE, ['exec'])).toBe(false);
  });

  test('a bare word may be a first message', () => {
    expect(hasBareWord(['fix the tests'])).toBe(true);
    expect(hasBareWord(['--verbose', '--dangerously-skip-permissions'])).toBe(false);
  });
});

describe('records', () => {
  test("a UUIDv7 carries its creation time (Codex's thread ids)", () => {
    expect(new Date(uuidv7Time('01a23133-4463-7000-8000-000000000001')!).toISOString()).toBe('2026-12-01T10:42:53.155Z');
    expect(uuidv7Time('3f2b8c1e-5d4a-4b6c-9e7f-1a2b3c4d5e6f')).toBeUndefined();
    expect(uuidv7Time('not-an-id')).toBeUndefined();
  });

  test("Claude Code's process records: id, folder and start, from <pid>.json files only", () => {
    const home = path.join(tmp, 'claude-home');
    const dir = path.join(home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '101.json'), JSON.stringify({ pid: 101, sessionId: 'a1b2c3d4-0000-4000-8000-000000000001', cwd: 'D:\\p', startedAt: 5, name: 'x' }));
    fs.writeFileSync(path.join(dir, '102.json'), JSON.stringify({ pid: 102, sessionId: 'not-a-uuid' }));
    // Two files that would read as records, under names that are not a process's: they are not read.
    const elsewhere = (pid: number) => JSON.stringify({ pid, sessionId: `a1b2c3d4-0000-4000-8000-${String(pid).padStart(12, '0')}`, cwd: 'D:\\p', startedAt: 5 });
    fs.writeFileSync(path.join(dir, '103.abcdef.key'), elsewhere(103));
    fs.writeFileSync(path.join(dir, 'notes.json'), elsewhere(105));
    fs.writeFileSync(path.join(dir, '104.json'), '{broken');
    expect(readClaudeRecord(home, 101)).toEqual({ pid: 101, sessionId: 'a1b2c3d4-0000-4000-8000-000000000001', cwd: 'D:\\p', startedAt: 5 });
    expect(readClaudeRecord(home, 102)).toBeUndefined();
    expect(readClaudeRecord(home, 999)).toBeUndefined();
    expect(claudeRecords(home).map((r) => r.pid)).toEqual([101]);
    expect(claudeRecords(path.join(tmp, 'nowhere'))).toEqual([]);
  });

  test("Codex's conversations: interactive ones started in the folder during the run, by the time in their id", () => {
    const home = path.join(tmp, 'codex-home');
    const t0 = Date.UTC(2026, 11, 2, 10, 0, 0);
    const id = (ms: number, tail: string) => {
      const h = ms.toString(16).padStart(12, '0');
      return `${h.slice(0, 8)}-${h.slice(8, 12)}-7000-8000-${tail}`;
    };
    const write = (tid: string, cwd: string, source: unknown, metaId = tid) => {
      const d = new Date(uuidv7Time(tid)!);
      const day = path.join(home, '.codex', 'sessions', String(d.getFullYear()), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0'));
      fs.mkdirSync(day, { recursive: true });
      fs.writeFileSync(path.join(day, `rollout-2026-12-02T11-00-00-${tid}.jsonl`), JSON.stringify({ type: 'session_meta', payload: { id: metaId, cwd, source, base_instructions: 'x'.repeat(100_000) } }) + '\n{"type":"response_item"}\n');
    };
    const here = path.join(tmp, 'Project');
    const mine = id(t0 + 1_000, '000000000001');
    write(mine, here, 'cli');
    write(id(t0 + 2_000, '000000000002'), path.join(tmp, 'other'), 'cli');
    write(id(t0 + 3_000, '000000000003'), here, 'exec');
    write(id(t0 + 4_000, '000000000004'), here, { subagent: 'guardian' });
    write(id(t0 + 5_000, '000000000005'), here, 'cli', id(t0 + 5_000, '00000000000f'));
    write(id(t0 - 3_600_000, '000000000006'), here, 'cli');
    const found = codexThreads(home, process.platform === 'win32' ? here.toUpperCase() : here, t0, t0 + 60_000);
    expect(found).toEqual([{ id: mine, createdAt: t0 + 1_000 }]);
  });
});
