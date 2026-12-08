// A stand-in for Claude Code (FAKE_AGENT=claude) or Codex (FAKE_AGENT=codex) in the resume
// tests. It keeps its conversations the way they do, as far as Asterism can see, under
// FAKE_AGENT_HOME instead of the real home folder:
// - claude: --session-id <id> pins the id; --resume <id> continues it, or prints Claude Code's
//   "No conversation found" and exits with 1 when it has no transcript; --resume alone shows a
//   list. While it runs, .claude/sessions/<pid>.json names the conversation; it is deleted at exit.
// - codex: `resume <id>` continues it, or prints Codex's "No saved session found" and exits with
//   1; `resume` alone shows a list. A new conversation gets a UUIDv7 id at start and reaches
//   .codex/sessions/YYYY/MM/DD/rollout-<time>-<id>.jsonl at its first message.
// Typed lines: any text = a message; `clear` = Claude Code's /clear; `new` = Codex's /new;
// `pick <id>` = choosing from the list; `exit N`.
// A bare argument is a first message, sent at once, as `claude "fix the tests"` and
// `codex "fix the tests"` take it. Every launch is noted, with the arguments exactly as they
// arrived, in FAKE_AGENT_HOME/launches.jsonl.
// A file named `broken` in FAKE_AGENT_HOME: the agent cannot start at all, whatever it is asked
// (a mistake in its settings, a broken update): it says so and exits with 1.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const out = (s) => process.stdout.write(s);
const kind = process.env.FAKE_AGENT;
const home = process.env.FAKE_AGENT_HOME;
const args = process.argv.slice(2);
const startedAt = Date.now();

function uuidv7(ms = Date.now()) {
  const b = crypto.randomBytes(16);
  let t = BigInt(ms);
  for (let i = 5; i >= 0; i--) {
    b[i] = Number(t & 0xffn);
    t >>= 8n;
  }
  b[6] = (b[6] & 0x0f) | 0x70;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const claudeTranscript = (id) => path.join(home, '.claude', 'projects', 'fake', `${id}.jsonl`);
const claudeRecord = path.join(home, '.claude', 'sessions', `${process.pid}.json`);

function findRollout(id) {
  const walk = (dir) => {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const e of entries) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) {
        const hit = walk(p);
        if (hit) return hit;
      } else if (e.name.endsWith(`-${id}.jsonl`)) return p;
    }
    return undefined;
  };
  return walk(path.join(home, '.codex', 'sessions'));
}

function rolloutPath(id) {
  const d = new Date(parseInt(id.slice(0, 8) + id.slice(9, 13), 16));
  const p2 = (n) => String(n).padStart(2, '0');
  const day = path.join(home, '.codex', 'sessions', String(d.getFullYear()), p2(d.getMonth() + 1), p2(d.getDate()));
  const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}T${p2(d.getHours())}-${p2(d.getMinutes())}-${p2(d.getSeconds())}`;
  return path.join(day, `rollout-${stamp}-${id}.jsonl`);
}

let conversation;
let onDisk = false;

function writeRecord() {
  fs.mkdirSync(path.dirname(claudeRecord), { recursive: true });
  fs.writeFileSync(claudeRecord, JSON.stringify({ pid: process.pid, sessionId: conversation, cwd: process.cwd(), startedAt, kind: 'interactive', status: 'idle' }));
}

function message(text) {
  if (kind === 'claude') {
    fs.mkdirSync(path.dirname(claudeTranscript(conversation)), { recursive: true });
    fs.appendFileSync(claudeTranscript(conversation), JSON.stringify({ type: 'user', text }) + '\n');
  } else {
    const file = onDisk ? (findRollout(conversation) ?? rolloutPath(conversation)) : rolloutPath(conversation);
    if (!onDisk) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const ts = new Date().toISOString();
      fs.writeFileSync(file, JSON.stringify({ timestamp: ts, type: 'session_meta', payload: { id: conversation, timestamp: ts, cwd: process.cwd(), originator: 'codex-tui', source: 'cli' } }) + '\n');
      onDisk = true;
    }
    fs.appendFileSync(file, JSON.stringify({ type: 'response_item', text }) + '\n');
  }
  out(`MESSAGE in ${conversation}\r\n`);
}

function fail(text) {
  out(`${text}\r\n`);
  setTimeout(() => process.exit(1), 100);
}

/** The argument that is neither an option, nor an option's value, nor Codex's `resume <id>`. */
function firstMessage() {
  const rest = kind === 'codex' && args[0] === 'resume' ? args.slice(args[1] && !args[1].startsWith('-') ? 2 : 1) : args;
  for (let i = 0; i < rest.length; i++) {
    if (['--session-id', '--model', '--settings'].includes(rest[i])) i++;
    else if (rest[i] === '--resume' || rest[i] === '-r') i += rest[i + 1] && !rest[i + 1].startsWith('-') ? 1 : 0;
    else if (!rest[i].startsWith('-')) return rest[i];
  }
  return undefined;
}

function start() {
  if (kind === 'claude') {
    const pin = args.indexOf('--session-id');
    const r = args.findIndex((a) => a === '--resume' || a === '-r');
    const asked = r >= 0 && args[r + 1] && !args[r + 1].startsWith('-') ? args[r + 1] : undefined;
    if (pin >= 0) conversation = args[pin + 1];
    else if (asked) {
      if (!fs.existsSync(claudeTranscript(asked))) return fail(`No conversation found with session ID: ${asked}`);
      conversation = asked;
    } else if (r < 0) conversation = crypto.randomUUID();
    if (conversation) writeRecord();
  } else {
    if (args[0] === 'resume') {
      const asked = args[1] && !args[1].startsWith('-') ? args[1] : undefined;
      if (asked) {
        if (!findRollout(asked)) return fail(`ERROR: No saved session found with ID ${asked}. Run \`codex resume\` without an ID to choose from existing sessions.`);
        conversation = asked;
        onDisk = true;
      }
    } else conversation = uuidv7(startedAt);
  }
  out(`FAKE ${String(kind).toUpperCase()} READY run=${crypto.randomBytes(4).toString('hex')} conversation=${conversation ?? 'none'} args=${JSON.stringify(args)}\r\n`);
  if (!conversation) out('PICKER: choose a conversation (pick <id>)\r\n');
  const first = firstMessage();
  if (conversation && first !== undefined) message(first);

  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.setEncoding('utf8');
  let line = '';
  process.stdin.on('data', (chunk) => {
    if (chunk.startsWith('\x1b')) return;
    for (const ch of chunk) {
      if (ch === '\r' || ch === '\n') {
        run(line.trim());
        line = '';
      } else if (ch >= ' ') line += ch;
    }
  });
}

function run(cmd) {
  if (!cmd) return;
  const [name, arg] = cmd.split(/\s+/, 2);
  if (name === 'exit') process.exit(Number(arg || 0));
  if (name === 'pick') {
    conversation = arg;
    onDisk = true;
    if (kind === 'claude') writeRecord();
    out(`PICKED ${conversation}\r\n`);
  } else if (name === 'clear' && kind === 'claude') {
    conversation = crypto.randomUUID();
    writeRecord();
    out(`CLEARED conversation=${conversation}\r\n`);
  } else if (name === 'new' && kind === 'codex') {
    conversation = uuidv7();
    onDisk = false;
    out(`NEW conversation=${conversation}\r\n`);
  } else if (conversation) message(cmd);
}

process.on('exit', () => {
  try {
    if (kind === 'claude') fs.rmSync(claudeRecord, { force: true });
  } catch {
    // ignore
  }
});
for (const sig of ['SIGHUP', 'SIGINT', 'SIGTERM']) process.on(sig, () => process.exit(0));

fs.mkdirSync(home, { recursive: true });
fs.appendFileSync(path.join(home, 'launches.jsonl'), JSON.stringify({ kind, args }) + '\n');
if (fs.existsSync(path.join(home, 'broken'))) fail(`FAKE ${String(kind).toUpperCase()} BROKEN args=${JSON.stringify(args)}`);
else start();
