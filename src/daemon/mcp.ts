// `asterism mcp`: the orchestrator's door into Asterism. An MCP server on stdin and stdout for
// one client (Claude Code, Codex…), which hands each tool call to the Asterism service on this
// computer and gives back what the service answers. It decides nothing itself: the service
// checks the level the user set, the list of tools and every rule (orchestrator.ts).
//
// It speaks both forms of the protocol: the one with a handshake (`initialize`, revisions up to
// 2025-11-25) and the one without (2026-07-28: every request names its version, and
// `server/discover` describes the server). Nothing but protocol messages goes to stdout.
import http from 'node:http';
import path from 'node:path';
import { readJson } from './config.ts';
import { INSTRUCTIONS, TOOLS, WAIT_SECONDS_DEFAULT, WAIT_SECONDS_MAX, describeTool } from './orchestratorTools.ts';
import { whoIsOnPort } from './ownService.ts';

/** Revisions where each request carries its version. */
const MODERN = ['2026-07-28'];
/** Revisions that begin with `initialize`, newest first. */
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const META_VERSION = 'io.modelcontextprotocol/protocolVersion';
const META_CAPABILITIES = 'io.modelcontextprotocol/clientCapabilities';
const META_CLIENT = 'io.modelcontextprotocol/clientInfo';
const META_SERVER = 'io.modelcontextprotocol/serverInfo';

const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const UNSUPPORTED_VERSION = -32022;

/** A message longer than this is not a tool call. */
const LINE_MAX = 4 * 1024 * 1024;
/** How long the service gets for a call that does not wait for anything. */
const CALL_SECONDS = 30;
/** What a wait is given beyond its own time, so that the service's answer arrives before this gives up. */
const WAIT_MARGIN_SECONDS = 15;
/** After the client closed its side, calls already made get this long to be answered. */
const LAST_ANSWERS_MS = 2_000;

type Id = string | number;
type Json = Record<string, unknown>;

export interface McpOptions {
  /** The data folder, whose config.json says where the service listens and what signs in to it. */
  dir: string;
  version: string;
  input: NodeJS.ReadableStream;
  output: NodeJS.WritableStream;
  /** For stderr: never for stdout, which carries the protocol. */
  log: (line: string) => void;
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

/** What the agent is told when a call could not be made or was refused. */
class CallFailed extends Error {}

const NOT_RUNNING = 'Asterism is not running on this computer. The user starts it: asterism start (or opens the Asterism app).';

function clientLabel(info: unknown): string | undefined {
  if (!isObject(info) || typeof info.name !== 'string') return undefined;
  return `${info.name}${typeof info.version === 'string' ? ` ${info.version}` : ''}`.slice(0, 80);
}

interface Answer {
  status: number;
  body: unknown;
}

function post(port: number, pathname: string, token: string, body: unknown, timeoutMs: number, signal: AbortSignal): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(JSON.stringify(body));
    const req = http.request(
      // A connection of its own, closed with the answer: none is left open when this command ends.
      { host: '127.0.0.1', port, path: pathname, method: 'POST', agent: false, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'content-length': data.length }, signal },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('error', reject);
        res.on('end', () => {
          clearTimeout(timer);
          let parsed: unknown;
          try {
            parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            parsed = undefined;
          }
          resolve({ status: res.statusCode ?? 0, body: parsed });
        });
      },
    );
    const timer = setTimeout(() => req.destroy(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), timeoutMs);
    req.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    req.end(data);
  });
}

/**
 * One tool call, made on the service. The address and the sign-in are read at each call, from
 * the same config.json the service reads: nothing is kept, and nothing is written.
 */
async function callService(dir: string, name: string, args: Json, client: string | undefined, signal: AbortSignal): Promise<string> {
  const config = readJson<{ port?: unknown; uiToken?: unknown }>(path.join(dir, 'config.json'));
  // No port is assumed: the service wrote its own there, and another Asterism may be on the usual one.
  const port = config?.port;
  if (!config || typeof config.uiToken !== 'string' || !config.uiToken || typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new CallFailed(`Asterism is not set up for this user on this computer (no usable config.json in ${dir}). The user installs it or starts it once: asterism start`);
  }
  // At each call, before the token is sent: the service may have been restarted, or something else may hold its port now.
  // A service that is busy is given time to answer, rather than be called not running.
  const found = await whoIsOnPort(port, config.uiToken, { signal, timeoutMs: 5_000 });
  if (found === 'none') throw new CallFailed(NOT_RUNNING);
  if (found === 'other-asterism') {
    throw new CallFailed(
      `What answers on Asterism's port (${port}) says it is Asterism but is not this user's: another account's Asterism on this computer, or one older than this command (which the user updates by restarting it; that ends the sessions running on this computer). The call was not sent to it.`,
    );
  }
  if (found === 'other-program') throw new CallFailed(`Another program is using Asterism's port (${port}). The user changes "port" in ${path.join(dir, 'config.json')}.`);
  const wait = name === 'wait_for_sessions' ? Math.min(typeof args.timeout_seconds === 'number' && args.timeout_seconds > 0 ? args.timeout_seconds : WAIT_SECONDS_DEFAULT, WAIT_SECONDS_MAX) : 0;
  const timeoutMs = (wait ? wait + WAIT_MARGIN_SECONDS : CALL_SECONDS) * 1000;
  let answer: Answer;
  try {
    answer = await post(port, `/api/orchestrator/tools/${encodeURIComponent(name)}`, config.uiToken, { arguments: args, ...(client ? { client } : {}) }, timeoutMs, signal);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ETIMEDOUT') throw new CallFailed('Asterism did not answer in time. Try again; if it keeps happening, the user looks at Asterism itself.');
    if (code === 'ECONNREFUSED' || code === 'ECONNRESET') throw new CallFailed(NOT_RUNNING);
    throw err;
  }
  const body = isObject(answer.body) ? answer.body : {};
  if (answer.status === 200 && typeof body.text === 'string') return body.text;
  // The service proved a moment ago that it has this token: something changed in between.
  if (answer.status === 401) throw new CallFailed('Asterism did not accept this command’s sign-in, which it had recognized a moment before (it was restarted, or its config.json changed). Try again; if it keeps happening, the user restarts Asterism.');
  throw new CallFailed(typeof body.error === 'string' && body.error ? body.error : `Asterism answered with an error (HTTP ${answer.status})`);
}

/** Serves one client until its input ends. */
export function serveMcp(opts: McpOptions): Promise<void> {
  const serverInfo = { name: 'asterism', title: 'Asterism', version: opts.version };
  const tools = TOOLS.map(describeTool);
  /** Calls not yet answered, by the id the client gave them. */
  const calls = new Map<Id, AbortController>();
  /** Who the client said it is, when it began with a handshake. */
  let handshakeClient: string | undefined;
  let closed = false;

  const send = (message: Json) => {
    if (closed) return;
    // JSON.stringify leaves no line break inside a message, which is what ends one.
    opts.output.write(`${JSON.stringify(message)}\n`);
  };
  const reply = (id: Id, result: Json) => send({ jsonrpc: '2.0', id, result });
  const refuse = (id: Id | null, code: number, message: string, data?: Json) => send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
  /** A result as the revision without a handshake wants it; the older ones take it bare. */
  const result = (modern: boolean, body: Json): Json => (modern ? { resultType: 'complete', ...body, _meta: { [META_SERVER]: serverInfo } } : body);

  async function callTool(id: Id, params: Json, modern: boolean, client: string | undefined): Promise<void> {
    const { name } = params;
    const args = params.arguments ?? {};
    if (typeof name !== 'string') return refuse(id, INVALID_PARAMS, 'tools/call needs the name of a tool');
    if (!TOOLS.some((t) => t.name === name)) return refuse(id, INVALID_PARAMS, `Unknown tool: ${name.slice(0, 80)}`);
    if (!isObject(args)) return refuse(id, INVALID_PARAMS, 'The arguments of a tool are an object');
    if (calls.has(id)) return refuse(id, INVALID_REQUEST, 'A call with this id is still running');
    const call = new AbortController();
    calls.set(id, call);
    let text: string;
    let isError = false;
    try {
      text = await callService(opts.dir, name, args, client, call.signal);
    } catch (err) {
      // Cancelled by the client: it expects no answer.
      if (call.signal.aborted) return;
      isError = true;
      if (err instanceof CallFailed) text = err.message;
      else {
        opts.log(`${name}: ${err instanceof Error ? err.message : String(err)}`);
        text = `The call could not be made: ${err instanceof Error ? err.message : String(err)}`;
      }
    } finally {
      calls.delete(id);
    }
    if (call.signal.aborted) return;
    reply(id, result(modern, { content: [{ type: 'text', text }], isError }));
  }

  function request(id: Id, method: string, params: Json): void | Promise<void> {
    if (method === 'initialize') {
      // The client's revision if this server has it, else the newest one it has with a handshake.
      const wanted = params.protocolVersion;
      handshakeClient = clientLabel(params.clientInfo);
      return reply(id, {
        protocolVersion: typeof wanted === 'string' && LEGACY.includes(wanted) ? wanted : LEGACY[0]!,
        capabilities: { tools: {} },
        serverInfo,
        instructions: INSTRUCTIONS,
      });
    }
    const meta = isObject(params._meta) ? params._meta : {};
    const version = meta[META_VERSION];
    const modern = version !== undefined;
    if (modern) {
      if (typeof version !== 'string' || !MODERN.includes(version)) {
        return refuse(id, UNSUPPORTED_VERSION, 'Unsupported protocol version', { supported: [...MODERN, ...LEGACY], requested: version });
      }
      if (!isObject(meta[META_CAPABILITIES])) return refuse(id, INVALID_PARAMS, `The request does not carry ${META_CAPABILITIES}`);
    }
    switch (method) {
      case 'server/discover':
        if (!modern) return refuse(id, INVALID_PARAMS, `The request does not carry ${META_VERSION}`);
        return reply(id, result(true, { supportedVersions: [...MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: INSTRUCTIONS, ttlMs: 3_600_000, cacheScope: 'public' }));
      case 'ping':
        // Gone from the revision without a handshake.
        if (modern) return refuse(id, METHOD_NOT_FOUND, 'Method not found: ping');
        return reply(id, {});
      case 'tools/list':
        // The list is the same for every client and never changes while this runs.
        return reply(id, result(modern, modern ? { tools, ttlMs: 3_600_000, cacheScope: 'public' } : { tools }));
      case 'tools/call':
        return callTool(id, params, modern, modern ? clientLabel(meta[META_CLIENT]) : handshakeClient);
      default:
        return refuse(id, METHOD_NOT_FOUND, `Method not found: ${method.slice(0, 80)}`);
    }
  }

  function message(line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return refuse(null, PARSE_ERROR, 'Parse error: each line is one JSON-RPC message');
    }
    if (Array.isArray(msg)) return refuse(null, INVALID_REQUEST, 'Batches are not supported: send one message per line');
    if (!isObject(msg) || msg.jsonrpc !== '2.0') return refuse(null, INVALID_REQUEST, 'Not a JSON-RPC 2.0 message');
    const { id, method } = msg;
    const params = isObject(msg.params) ? msg.params : {};
    if (typeof method !== 'string') {
      // An answer to a request: this server makes none.
      if ('result' in msg || 'error' in msg) return;
      return refuse(typeof id === 'string' || typeof id === 'number' ? id : null, INVALID_REQUEST, 'A request names its method');
    }
    if (id === undefined) {
      // A notification is never answered.
      if (method === 'notifications/cancelled') {
        const target = params.requestId;
        if (typeof target === 'string' || typeof target === 'number') calls.get(target)?.abort();
      }
      return;
    }
    if (typeof id !== 'string' && typeof id !== 'number') return refuse(null, INVALID_REQUEST, 'The id of a request is a string or a number');
    void Promise.resolve()
      .then(() => request(id, method, params))
      .catch((err: unknown) => {
        opts.log(`${method}: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
        refuse(id, -32603, 'Internal error');
      });
  }

  return new Promise((resolve) => {
    let buffer = '';
    /** Inside a line that was too long: what follows is dropped up to its end. */
    let skipping = false;
    const finish = () => {
      if (closed) return;
      closed = true;
      for (const call of calls.values()) call.abort();
      resolve();
    };
    opts.input.setEncoding('utf8');
    opts.input.on('data', (chunk: string) => {
      buffer += chunk;
      for (;;) {
        const end = buffer.indexOf('\n');
        if (end < 0) break;
        const line = buffer.slice(0, end).replace(/\r$/, '');
        buffer = buffer.slice(end + 1);
        if (skipping) skipping = false;
        else if (line.trim()) message(line);
      }
      if (buffer.length > LINE_MAX) {
        buffer = '';
        if (!skipping) refuse(null, INVALID_REQUEST, 'That message is too long');
        skipping = true;
      }
    });
    // The client is gone: what was asked a moment ago is still answered, a wait is not waited for.
    opts.input.on('end', () => {
      const until = Date.now() + LAST_ANSWERS_MS;
      const check = () => {
        if (calls.size === 0 || Date.now() >= until) finish();
        else setTimeout(check, 20);
      };
      check();
    });
    opts.input.on('error', finish);
    // Nobody reads the answers any more.
    opts.output.on('error', finish);
  });
}
