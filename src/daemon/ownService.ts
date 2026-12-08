// Is the program that answers on this account's port this account's Asterism? The programs of
// one account that sign in to its service (the asterism command, the MCP bridge, the desktop
// window) ask before they send it the UI token. /healthz answers a random challenge with an HMAC
// of it keyed with that token: only a service that has the token can make it, and the question
// tells nothing about the token to whatever else answers there. Without it, another Windows
// account's program listening on the port first would be sent the token, and could then sign in
// to this account's service with it. desktop/Asterism.Desktop/ServiceProof.cs makes the same
// proof in C#: the two must stay byte for byte the same.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { APP_ID } from '../shared/protocol.ts';

/** A challenge is made by the asking program; the service only checks that it looks like one. */
const CHALLENGE = /^[A-Za-z0-9_-]{16,128}$/;

/** The answer to one challenge, bound to this one use of the token. undefined: not a challenge. */
export function serviceProof(uiToken: string, challenge: string): string | undefined {
  if (!CHALLENGE.test(challenge)) return undefined;
  return createHmac('sha256', uiToken).update(`asterism-healthz-v1:${challenge}`).digest('hex');
}

/**
 * What answers on the port: this account's service ('ours'), an Asterism that does not prove it
 * is ('other-asterism': another account's, or one older than 0.9.0, which makes no proof), a
 * program that is not Asterism ('other-program'), or nothing ('none'). Only 'ours' may be sent
 * anything that signs in.
 */
export type OnPort = 'ours' | 'other-asterism' | 'other-program' | 'none';

export async function whoIsOnPort(port: number, uiToken: string, opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<OnPort> {
  const challenge = randomBytes(16).toString('hex');
  const timeout = AbortSignal.timeout(opts.timeoutMs ?? 1_500);
  const signal = opts.signal ? AbortSignal.any([opts.signal, timeout]) : timeout;
  let res: Response;
  try {
    // A redirect is an answer like any other: it is not followed.
    res = await fetch(`http://127.0.0.1:${port}/healthz?challenge=${challenge}`, { signal, redirect: 'manual' });
  } catch {
    return 'none';
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return 'other-program';
  }
  if (typeof body !== 'object' || body === null || (body as { app?: unknown }).app !== APP_ID) return 'other-program';
  const proof = (body as { proof?: unknown }).proof;
  if (typeof proof !== 'string') return 'other-asterism';
  const expected = Buffer.from(serviceProof(uiToken, challenge)!, 'utf8');
  const got = Buffer.from(proof, 'utf8');
  return got.length === expected.length && timingSafeEqual(got, expected) ? 'ours' : 'other-asterism';
}
