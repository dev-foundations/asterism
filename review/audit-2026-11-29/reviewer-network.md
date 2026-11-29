<!-- reviewer report: network (agent a1b1868059ca2a47b), first hand-back; fields: message -->

## Audit of the host/hub HTTP and WebSocket layer, remote pairing, Tailscale code and remote.test.ts

**Which code this covers.** Five of my files (protocol.ts, daemon.ts, hostApi.ts, hubApi.ts, http.ts) were rewritten by someone else at 11:25 while I was reviewing. I re-read them in full, and every line number below comes from that 11:25:22 version. The other three (hub.ts, tailscale.ts, remote.test.ts) had not changed since early morning. All eight were unchanged when I re-checked at 11:41.

Two things that edit already fixed are not reported: the unused exports it removed (`ApiError`, `sessionKey`, `clampInt`, `assertMachineId`, `HostApi`/`HubApi`), and the request logger, which no longer writes the sign-in token to the log. I ran nothing. For the two findings marked "not executed", the confirm commands are given; run them from the repo root.

### Findings, most severe first

**1. [security] Rotating the host token does not disconnect hubs that are already connected** — high, confidence high
- Location: daemon.ts:155-161; hostApi.ts:140-234 (auth is only checked at upgrade time, daemon.ts:282/320)
- Evidence: `rotateHostToken: () => { config.hostToken = newToken(); saveConfig(dir, config); hub.reconnect(config.machineId); …` — nothing closes hostApi's `wss.clients`. The UI promises "Every computer that manages this one is disconnected" (Pages.tsx:516), and the CLI says "Previously paired hubs are disconnected" (main.ts:168).
- Why it matters: anyone holding the old token with an open events or attach socket keeps receiving session data and typing into terminals indefinitely. The heartbeat keeps healthy sockets alive.
- Fix: record which token generation each host socket authenticated with, and terminate all host-API sockets (events and attach) on rotation. Add a test for it.

**2. [broken/security] One unauthenticated request can throw an uncaught exception in either WebSocket upgrade handler** — high, confidence medium (not executed)
- Location: daemon.ts:280 (loopback: after the Host check, before token/Origin); daemon.ts:313 (Tailscale listener: before the tailnet/identity check); also hostApi.ts:224 and hubApi.ts:215-216 (`decodeURIComponent`, after auth); daemon.ts:314-322 (`.then` with no `.catch`).
- Evidence: `const url = new URL(req.url ?? '/', 'http://remote');` — for the request-target `//`, `new URL('//', base)` throws `TypeError: Invalid URL` (a special-scheme URL with an empty host). The upgrade listeners are not wrapped the way HTTP requests are by `wrap()`.
- Why it matters: `GET // HTTP/1.1` with `Upgrade: websocket` can come from any local process, any tailnet peer, or plausibly a web page (`new WebSocket('ws://127.0.0.1:7420//')`; the Host header is valid and Origin is checked later, though browser loopback protections may block it).
  - Under `acc serve`, the log-only `uncaughtException` handler (main.ts:107) keeps the process up. The socket is never answered or destroyed (upgraded sockets have no server timeout), so each request leaks one socket and writes one error line.
  - In any other embedding (tests, or before main.ts registers its handler during startup) the process exits and every session ends.
  - A malformed `%` in an attach path does the same after auth.
  - In `remoteUpgrade` the socket has no `'error'` listener while whois is awaited (Node removes its own before emitting `'upgrade'`), so a peer reset is another uncaught error.
- Fix: put each upgrade handler in try/catch that answers 400. Add `socket.on('error', () => socket.destroy())` as the first statement, and add `.catch` to the identity promise.
- Confirm: `node -e "new URL('//','http://127.0.0.1:7420')"`

**3. [broken] A token or host that `new WebSocket()` rejects kills the machine link, and once saved stops the daemon from starting** — high, confidence medium (not executed)
- Location: hub.ts:134-138 (unguarded constructor); hub.ts:452-456 (token update calls `reconnectNow`); hub.ts:38-43 (`validateHost`); hub.ts:365-374 (`Hub.start`); daemon.ts:349.
- Evidence: `new WebSocket(…, { headers: { authorization: \`Bearer ${this.record.token}\` } })`.
  - `http.request` throws `ERR_INVALID_CHAR` synchronously for any character above 0xFF. A zero-width space pasted into the token field of the machine dialog (dialogs.tsx:460) survives `trim()`.
  - `validateHost` accepts `1.2.3.4.5`, `999.1.1.1`, `a:b` and `[x`, which make ws throw `SyntaxError: Invalid URL`.
- Why it matters:
  - The PATCH returns 500 after the record was already changed. `this.ws` stays undefined, no retry is scheduled, and the status stays at its old value (often 'online') forever.
  - The next save (adding, renaming or removing any machine) writes the bad record to disk. After that, `Hub.start()` throws inside `startDaemon`, and `acc serve` exits with code 1 on every start until machines.json is edited by hand.
  - A PATCH with a weird host and an invalid port leaves the host changed, and the later retry timer then throws uncaught.
  - `Hub.start` also assumes machines.json is an array of well-formed objects.
  - `add()` is safe because its probe `fetch` fails first.
- Fix: accept only header-safe tokens (e.g. `/^[\x21-\x7e]+$/`), and validate hosts by building the real `ws://` URL. Wrap `new WebSocket` in `connect()`/`openAttach()` and treat a throw as a failed attempt with a retry. Validate every field before changing the record, and skip malformed saved records.
- Confirm: `node -e "const {WebSocket}=require('ws');new WebSocket('ws://127.0.0.1:9/',{headers:{authorization:'Bearer a​'}})"` and `node -e "const {WebSocket}=require('ws');new WebSocket('ws://1.2.3.4.5:7420/')"`

**4. [broken] Incoming JSON frames are not shape-checked, so the frame `null` crashes the message handler** — medium-high, confidence high
- Location: hostApi.ts:195-207; hub.ts:161-171, 194-224
- Evidence: `msg = JSON.parse(raw.toString()) as AttachClientMessage; … if (msg.type === 'input')`. `JSON.parse('null')` returns null, so this throws a TypeError. On the hub side, `event.info.protocolVersion`, `for (const s of event.sessions)` and `event.session.id` are used unchecked.
- Why it matters: any UI user (the hub proxy forwards frames unchanged, hubApi.ts:200-201) or any paired hub can send `null` to a host's attach socket. The exception escapes the ws receiver: logged under `acc serve` (and that connection stalls), fatal elsewhere. A buggy or malicious host can do the same to a hub's events link.
- Fix: return early unless `msg` is an object, and check each field (`hello` needs `info` and a `sessions` array).

**5. [security] Any address in 100.64.0.0/10 on any network adapter is treated as "the Tailscale address"** — medium, confidence high (mechanism) / medium (how common)
- Location: tailscale.ts:21-31 and 89-92; daemon.ts:353; hubApi.ts:46-55
- Evidence: `for (const addrs of Object.values(os.networkInterfaces())) … if (a.internal || !isTailnetAddress(a.address)) continue; … out.ipv4 ??= a.address;` — the adapter name is never checked.
- Why it matters: carrier-grade NAT on mobile/hotspot adapters, NetBird and NordVPN Meshnet use the same range.
  - The daemon then binds the host API on that network and puts that IP in the pairing code.
  - `isTailnetAddress` admits every peer there; with `identityCheck: 'off'` only the token protects it.
  - When the CLI fails, the fallback reports `{ online: true, ipv4 }` from the same scan.
  - With two such adapters, whichever is enumerated first wins.
- Fix: take the address from `tailscale status` Self.TailscaleIPs (cached), or from the adapter named Tailscale/tailscale0. Drop the range-scan fallback.

**6. [broken] Terminal proxies never check that the remote end is alive, and are not tied to the machine** — medium, confidence medium-high
- Location: hubApi.ts:154-206; hub.ts:463-470 and 435-461
- Evidence: `proxyAttach` never pings the upstream socket. `Hub.remove()` and `update()` only touch the events link.
- Why it matters: after a silent drop (sleep, Wi-Fi), the host kills its side, but the hub's upstream socket never notices. The pane stays 'live' on a frozen screen: the "Connection lost" overlay only appears when the browser's socket closes (TerminalView.tsx:56-73). It does not recover until the person types, and those first keystrokes are lost. Removing a machine or changing its token also leaves open proxies running with the old credentials.
- Fix: register proxies per machine and close them when the link goes offline, is removed or gets new credentials. Alternatively, ping the upstream socket and terminate on a missed pong.

**7. [broken] Static file streaming has no error handling** — medium, confidence high
- Location: daemon.ts:238 (also 209-215)
- Evidence: `fs.createReadStream(file).pipe(res);`
- Why it matters:
  - If the file is deleted or locked between `statSync` and open (`vite build` with `emptyOutDir: true` while the daemon runs, or antivirus), the stream emits `'error'` with no listener, which is an uncaught exception.
  - If the browser aborts a large download, `pipe` does not close the source, so the file handle leaks and the file stays locked on Windows.
  - `GET /%00` makes `statSync` throw, giving a 500 and an error log line without any authentication.
- Fix: use `stream.pipeline(...)` with a callback, and reject NUL bytes with 400.

**8. [security] The long-lived UI token is the cookie value and travels in URLs** — medium-low, confidence high
- Location: daemon.ts:253 and 411
- Evidence: ``'set-cookie': `${cookieName()}=${encodeURIComponent(config.uiToken)}; HttpOnly; SameSite=Strict; Path=/` ``; `loginUrl: … /auth/login?token=${encodeURIComponent(config.uiToken)}`
- Why it matters:
  - Cookies are not isolated by port, so every other web server on 127.0.0.1/localhost that the browser visits receives the full token (dev servers that log headers, other users' services).
  - The login URL ends up in browser history, in `acc url` output and on the `rundll32` command line.
  - Logout only clears the browser's copy, and there is no way to rotate the UI token.
- Fix: exchange the token once for a random, revocable server-side session id that logout invalidates, and use a one-time nonce in the login URL instead of the long-lived token.

**9. [broken] The HTTP servers have no `'error'` listener after they start listening** — medium-low, confidence medium
- Location: daemon.ts:93-96, 334-336, 362-364, 381-383
- Evidence: `const onListening = () => { server.off('error', onError); … }`
- Why it matters: a later server error (accept EMFILE, the Tailscale address disappearing) is an uncaught `'error'` event. The test listener (`testRemote`) also lacks the `clientError` handler the real one has.
- Fix: attach a permanent `server.on('error', …)` that logs, and for the Tailscale server drops it and lets the 15 s sync retry.

**10. [broken] The hub's 10 s request timeout is shorter than stopping or removing a session (up to ~18 s)** — medium-low, confidence high
- Location: hub.ts:30 and 279; session.ts:355-358 (5 s, then taskkill up to 10 s, then 3 s)
- Evidence: `const REQUEST_TIMEOUT_MS = 10_000;` applies to every request, including DELETE and terminate.
- Why it matters: stopping a hung program, even on this computer (the hub reaches it through 127.0.0.1), reports "<machine> is unreachable: timed out" (502 `machine-unreachable`) while the removal finishes a few seconds later.
- Fix: per-route timeouts (about 30 s for terminate, remove and create), or return 202 and rely on the session event.

**11. [test] The Tailscale-listener test only proves the source-address check** — medium, confidence high
- Location: remote.test.ts:121-129, 16, 28-30
- Evidence: every request to `remoteListenerPort` comes from 127.0.0.1 and fails `isTailnetAddress` first. So `expect(ui.status).toBe(403)` ("The UI is never served on that listener") would also pass if `/api` were served there.
- Why it matters: every other test pairs with `remotePort = remote.daemon.port`, which is the remote's loopback API. The token check and `/healthz` on that listener are never tested, and neither is any part of `remoteUpgrade`.
- Fix: add a test hook that lets a loopback caller pass the identity check, then assert 404 for `/api`, 401 for a bad token, and a WebSocket case.

**12. [test] "the hub reconnects" cannot fail** — medium, confidence high
- Location: remote.test.ts:95-104
- Evidence: `c.kill(); hub.daemon.hub.link(mid).reconnectNow(); await sleep(1_000); … eventually(... status === 'online')`
- Why it matters: `reconnectNow` keeps the status at 'online' (see 21), so the assertion passes even if no reconnect happens. The later attach opens a fresh proxy that does not depend on the events link. Neither step simulates a network drop between hub and host, as the comment claims, and the 1 s sleep is fixed.
- Fix: assert a status change, or watch the host's count of event clients drop and return. Remove the sleep.

**13. [security/inconsistent] Tagged Tailscale devices can never pass `allowlist` or `same-user`, despite the error message** — medium-low, confidence high (code) / medium (tagged-host case)
- Location: tailscale.ts:151-152; daemon.ts:186-193
- Evidence: `login: tagged ? undefined : raw.UserProfile?.LoginName` together with `if (who.login && allowList.includes(…))`, while the refusal text says ``Tagged device … must be listed in tailscale.allowedLogins``.
- Why it matters: listing a tagged device does nothing, because the device name is never compared. If this machine is itself tagged, its own login is the "tagged-devices" pseudo-user, and same-user refuses every person with a misleading message.
- Fix: compare the device name and tags against the list, and handle a tagged host explicitly.

**14. [inefficient] The host-info refresh starts PowerShell and the Tailscale CLI every 30 s** — medium-low, confidence high
- Location: hostApi.ts:112; env.ts:192 (10 s cache); tailscale.ts:85 (15 s cache)
- Evidence: `setInterval(() => void refreshInfo(true)…, 30_000)` calls `tailscaleStatus()` and `env.get()`, and both caches have always expired by then.
- Why it matters: about 2,880 `powershell.exe` launches and 2,880 `tailscale status --json` launches per day per machine, whether or not anyone is looking.
- Fix: refresh on demand, refresh less often, or use a cheaper registry read.

**15. [test] The token-rotation test depends on `sleep(500)` and never checks live sockets** — medium-low, confidence high
- Location: remote.test.ts:141-160 (sleep at :151)
- Why it matters: without the sleep, the 'online' check passes before the 401 from the old token could arrive. It never checks that a socket opened with the old token is closed (see 1).
- Fix: open an attach socket before rotating, assert it closes, and remove the sleep.

**16. [broken] The Tailscale listener sync can hang and run twice at once** — low-medium, confidence medium
- Location: daemon.ts:103-108, 351-376
- Evidence: `server.close(() => resolve()); server.closeAllConnections();` plus a 15 s `setInterval` with no guard against overlapping runs.
- Why it matters:
  - `closeAllConnections()` does not destroy upgraded WebSocket sockets (Node docs). So `await closeServer(tsServer)` waits for every connected hub: up to about 40 s if they are dead, indefinitely if alive.
  - Meanwhile overlapping runs race to listen (EADDRINUSE warnings), and `tailscaleListening()` reports true for a closed server.
  - A run that resumes after `close()` can open a listener after shutdown (`shuttingDown` is only checked at the top).
- Fix: guard with an in-flight promise, destroy the upgraded sockets, and re-check `shuttingDown` after each `await`.

**17. [broken] The machine link only reacts when a rejected handshake's body finishes** — low-medium, confidence medium
- Location: hub.ts:142-156
- Evidence: `res.on('end', () => { …; ws.terminate(); })`. There is no handling for an aborted or closed response, and the body is buffered without a limit.
- Why it matters: if the rejection body is cut short by a normal close (possible with `rejectUpgrade`, which writes then destroys immediately, http.ts:164-170), no `'end'` fires. The socket stays CONNECTING forever, no retry happens, and the machine sticks at 'connecting'.
- Fix: read the status code and terminate immediately, as `proxyAttach` already does, and cap the body size.

**18. [inefficient] The first `hello` and `/info` after startup wait for the slowest refresh** — low-medium, confidence high
- Location: hostApi.ts:111-118
- Evidence: `const ready = refreshInfo(false).then(() => refreshInfo(true))` and `if (!currentInfo) await ready…`
- Why it matters: an early client waits for PowerShell (up to 15 s) and version probes (up to 10 s). This computer shows 'connecting' at startup, and adding a machine whose daemon just started can hit the hub's 10 s timeout.
- Fix: wait only for the first, fast refresh.

**19. [inefficient/broken] Tailscale `whois` and CLI discovery** — low-medium, confidence high
- Location: tailscale.ts:36 (`if (cliPath !== undefined) return cliPath;`, which caches "not found" forever), 40, 44, 156
- Why it matters:
  - If Tailscale is installed after the daemon starts, the listener comes up but whois always fails, so every remote hub is refused until restart.
  - There is no in-flight sharing, so a hub with N open panes starts N+1 whois processes at once.
  - Failures are cached for 60 s, so a brief tailscaled hiccup locks a peer out for a minute.
  - PATH is searched before Program Files, and an empty PATH entry resolves `tailscale.exe` in the daemon's working directory.
- Fix: re-probe when the CLI wasn't found, share in-flight whois calls per IP, cache failures briefly, and prefer the install path.

**20. [broken] Machine edits change the record before validating, and nothing checks the machine id** — low-medium, confidence high
- Location: hub.ts:439-451, 196-211
- Evidence: `if (name) link.record.name = name;` runs before `validateHost` and `validatePort` can throw. The `'hello'` handler never compares `event.info.machineId` (or `info.app`) with `record.id`.
- Why it matters: a 400 leaves a half-changed record that is neither saved nor broadcast. Pointing a link at another daemon shows that PC's sessions under the old id and sends actions to the wrong machine.
- Fix: validate first, then apply; set status 'error' on an id mismatch.

**21. [inconsistent] `reconnectNow()` leaves the status at 'online' while reconnecting** — low, confidence high
- Location: hub.ts:114-122, 133, 185
- Evidence: `if (this.status !== 'online') this.setStatus('connecting', …)`; the old socket's close is ignored.
- Why it matters: after Reconnect, a token or host change, or rotation, the UI says 'online' until the new attempt fails. With finding 3 it says 'online' forever. This also makes the tests in 12 and 15 vacuous.
- Fix: set 'connecting' in `reconnectNow()`.

**22. [security] The sign-in `next` check can be bypassed with a TAB** — low (requires a valid token), confidence high
- Location: daemon.ts:251-254
- Evidence: `const safeNext = /^\/(?![/\\])/.test(next) ? next : '/';`
- Why it matters: `next=/%09/evil.example` passes. Node allows a tab in header values, and browsers strip tabs when parsing `Location`, so it becomes `//evil.example` (an open redirect). The test only checks `//` (remote.test.ts:181-184).
- Fix: resolve `next` with `new URL(next, base)` and require the same origin.

**23. [broken] Adding a machine classifies errors with a regex** — low, confidence high
- Location: hub.ts:419
- Evidence: `/token|unauthori|forbidden|tailscale/i.test(e.message)`
- Why it matters: an HTML 200 from a non-ACC server produces "Unexpected token '<'…", which is reported as "rejected the connection" with code `machine-unauthorized`. An offline machine named "tailscale-…" is reported the same way. A `null` JSON body gives a 500.
- Fix: classify by status and code only, and validate the response shape.

**24. [inconsistent] Malformed input returns 500** — low, confidence high
- Location: http.ts:60 and 72-74 (a URIError from bad `%` encoding becomes "Internal error: URI malformed"); hub.ts:391 and 437 (`req.name` / `patch.name` on a JSON `null` body)
- Fix: return 400 for URIError and for non-object JSON bodies.

**25. [inconsistent] Errors inside route handlers are never logged** — low, confidence high
- Location: http.ts:85-87 (`catch (err) { sendError(res, err); }`) versus daemon.ts:325-330
- Why it matters: only errors that escape the router reach the logging in `wrap()`, so 500s from handlers (such as 23 and 24) are silent.
- Fix: log 5xx responses, path only, in `dispatch`.

**26. [broken] The 413 "body too large" response probably never arrives** — low, confidence medium
- Location: http.ts:117-120
- Evidence: the `throw` inside `for await (const chunk of req)` leaves the loop early, which destroys the request and its socket before `sendError` runs.
- Why it matters: clients see a reset (the UI reports "service is not reachable") instead of 413.
- Fix: stop reading without destroying, then send 413 with `Connection: close`.

**27. [robustness] Saving machines.json is unguarded** — low, confidence high
- Location: hub.ts:506 (`writeJsonAtomic(this.file, data);`), called at 430, 458 and 468. SessionManager wraps the same call in try/catch (sessionManager.ts:224-228).
- Why it matters: a Windows rename failure (EPERM/EBUSY from antivirus) makes `add()` return 500 after the link was already added, and makes `remove()` skip its 'removed' event.
- Fix: catch and log, or save after emitting.

**28. [robustness] The `hello` promise has no catch** — low, confidence low-medium
- Location: hostApi.ts:163 (`void getInfo().then(…)`) and 111
- Why it matters: if building host info throws, the rejection is unhandled (fatal at startup) and the hub stays 'connecting' on an open socket.
- Fix: add `.catch(() => ws.close(1011))`, and attach a catch to `ready`.

**29. [inefficient] Drive probes keep running after their timeout** — low, confidence medium
- Location: hostApi.ts:260-261; symlinks are stat'ed one at a time in 289-298
- Why it matters: offline network drives keep libuv's threadpool (4 threads by default) busy on every 30 s cache miss, which stalls other file and DNS work.
- Fix: probe drives with a single cheaper call or limit concurrency, and stat symlinks in parallel.

**30. [inconsistent] The proxy pauses ws's private socket** — low, confidence high
- Location: hubApi.ts:179-188 (`(up as unknown as {_socket…})._socket … raw.pause()`)
- Why it matters: ws 8 has public `up.pause()` / `up.resume()`, which also respect the receiver's drain state.
- Fix: use the public methods.

**31. [security] Refused remote callers are logged without any rate limit** — low
- Location: daemon.ts:300, 306, 316 (the logger writes each line synchronously)
- Why it matters: any tailnet peer, or a carrier-NAT neighbour (see 5), can make the daemon write a line per request and push real entries out of the 5 MB log.
- Fix: rate-limit per source IP.

**32. [inconsistent] `rotate-token` and `GET /api/local` return different shapes** — low
- Location: hubApi.ts:63 (`tailscale: null`); only the GET route fills it (108).

**33. [inconsistent] A pairing-code name skips the 60-character limit** — low
- Location: hub.ts:405 (`name ||= p.name;`); `info.hostname` at 428 is not limited either.

**34. [inconsistent] WebSocket rejections differ from HTTP ones** — low, confidence medium
- Location: http.ts:164-170 writes then destroys immediately, where ws itself ends the socket and destroys it once flushed. A bad Host header gives 421 over HTTP (daemon.ts:242) but 403 over WebSocket (daemon.ts:279), and WebSocket rejection bodies have no `code`.

**35. [inconsistent] The comment on the Origin check is misleading** — low
- Location: daemon.ts:175 (`// Browsers attach cookies to cross-site WebSockets…`)
- Why it matters: with `SameSite=Strict` they don't. The check actually protects against same-site, cross-origin pages (other ports on 127.0.0.1/localhost), and the comment should say so.

**36. [unneeded] The attach message type `'error'` is never sent** — low
- Location: protocol.ts:141; the UI handles it as a no-op (terminal.ts:253-254).

**37. [unneeded] `TailnetPeer.self` is always false and never read** — low
- Location: protocol.ts:201; tailscale.ts:126

**38. [unneeded] `PairingPayload.dns` is never set or read** — low
- Location: protocol.ts:222 and 260; hubApi.ts:52

**39. [unneeded] Route `GET /api/machines/:mid/info` has no caller** — low
- Location: hubApi.ts:79 (no use in src/web, main.ts or the tests)

**40. [unneeded/inconsistent] The `port` dependency of the hub API is unused** — low
- Location: hubApi.ts:28, 53, 60; daemon.ts:153
- Why it matters: the pairing code uses `config.port`, so a daemon started with a port override would advertise the wrong one. The token returned by `rotateHostToken` is also ignored (hubApi.ts:112).

**41. [unneeded] `[::1]:port` is an allowed Host although only 127.0.0.1 is bound** — low
- Location: daemon.ts:167 versus 338

**42. [unneeded] `getInfo` and `localDetails` are returned from their factories but never used outside** — low
- Location: hostApi.ts:244; hubApi.ts:229

**43. [unneeded] `UpdateMachineRequest.host` and `port` have no UI caller** — low
- Location: protocol.ts:189-190; hub.ts:444-451 (the UI sends only name and token, dialogs.tsx:460)
- Why it matters: an untested, API-only path that carries the worst cases of findings 3 and 20.

**44. [robustness] The web directory is not normalized** — low
- Location: daemon.ts:84 and 214
- Why it matters: a relative or trailing-slash `ACC_WEB_DIR` makes every static request return 403.
- Fix: pass the chosen directory through `path.resolve()`.

**45. [inefficient] Every session change re-sends the whole machine** — low
- Location: hub.ts:487-494; hubApi.ts:136
- Why it matters: each change sends the full MachineView (all sessions plus the agent list) to every UI socket, serialized separately for each.

**46. [test] The WebSocket Origin test can hang or crash** — low, confidence medium
- Location: remote.test.ts:206-213
- Why it matters: there is no `'error'` handler and no timeout.

**47. [test] Weak or coupled assertions** — low
- Location: remote.test.ts:55-56 (the duplicate add doesn't assert `code === 'duplicate'`); 131-138 (removal doesn't check that the link stopped reconnecting). The tests also depend on the machine added by an earlier test.

### Checked and fine
- **Token comparisons** are constant-time (`safeEqual`: SHA-256 plus `timingSafeEqual`).
- **Host header** is checked first on every loopback request and upgrade.
- **Origin** is checked on non-GET `/api` requests and on every `/api` WebSocket.
- **Path normalization:** the prefix checks and both routers use the same normalized path, so `..`, `%2e%2e` and backslashes cannot cross between `/api` and `/host/v1`. `serveStatic` blocks traversal.
- **Tailscale listener** serves only `/healthz` and `/host/v1`, in the order identity, then path, then token. It never serves `/api`, `/auth` or static files. It has no Host check, but DNS rebinding cannot supply the bearer token.
- **Logging:** the request logger now drops the query string. No other log call in these files writes tokens or terminal content.
- **ws close calls:** close codes are mapped to valid ranges and reasons stay within 123 bytes, so `close()` cannot throw. `send` and `ping` check the ready state, and every WebSocket has an `'error'` listener.
- **Proxy close order:** `closeBoth` is idempotent, a connecting upstream is terminated, and the queue of pending frames is capped at 256.
- **Machine removal** stops its retry timer, ping and socket, and the debounced change event checks the link is still current. Reconnect backoff is exponential with jitter, capped at 30 s.
- **Listener cleanup:** the host heartbeat and listener removal on SessionManager, info events and Hub are correct.
- **Duplicate add** cannot race: the duplicate check and adding the link run synchronously after the probe.
- **Pairing code** base64url padding and error handling are correct. `isTailnetAddress` handles IPv4-mapped IPv6 and `fd7a:115c:a1e0::/48`.
- **Body limits** are sane (1 MB, 256 KB for the workspace, 4 MB WebSocket payload, 1M-character input cap).
- **Routes vs. UI:** every route in src/web/lib/api.ts exists with matching method, path and response shape.
- **Hub-to-host fetch:** Node's fetch (undici) strips `Authorization` on cross-origin redirects, so a redirect cannot leak the token.
- **Sync file I/O** (`statSync` per static request, workspace read/write, `Hub.persist`) is small and rare enough for a single-user local service.
- **Token in error messages:** a malformed token may be echoed in a fetch error back to the same UI only; it is not logged. Low confidence, since Node's undici source is not in node_modules.

No files were changed, and `.harness/` was not touched (read-only review).

## Lo que pediste
Una auditoría de solo lectura de la capa host/hub de Agent Control Center (`protocol.ts`, `daemon.ts`, `hostApi.ts`, `hub.ts`, `hubApi.ts`, `http.ts`, `tailscale.ts` y `test/integration/remote.test.ts`), buscando errores, fallos de seguridad, ineficiencias, código sobrante y tests débiles.

## Resumen
Leí completos los ocho archivos y las referencias necesarias (sesiones, config, UI y la librería `ws`). Cinco archivos fueron modificados por otra persona a las 11:25 durante la revisión; los releí y todas las líneas corresponden a esa versión. No reporto lo que ya se arregló entonces (exports sin uso y el token de inicio de sesión en el log).

Lo más grave:
- Rotar el token del host no desconecta a los hubs ya conectados, aunque la interfaz y la CLI lo prometen.
- Una petición sin autenticar a la ruta `//` puede provocar una excepción no capturada en los manejadores de WebSocket, incluso desde la red Tailscale.
- Un token con un carácter invisible pegado en el diálogo de la máquina deja el enlace muerto y, una vez guardado, impide que el servicio arranque.
- El mensaje JSON `null` rompe el manejador de mensajes.
- Cualquier red 100.64/10 (CGNAT, NetBird) se trata como Tailscale.

Las conclusiones que dependen de comportamiento en ejecución no las ejecuté; llevan confianza media y un comando para confirmarlas. En los tests, el del listener remoto solo comprueba la IP de origen, y el de reconexión no puede fallar porque el estado se queda en 'online'.

## Siguientes pasos
1. Ejecutar los dos comandos de confirmación de los hallazgos 2 y 3.
2. Corregir primero los hallazgos 1 a 4: cerrar los sockets al rotar el token, proteger los manejadores de upgrade con try/catch, validar tokens y hosts, y comprobar la forma de los mensajes JSON.
3. Identificar la dirección de Tailscale por el propio Tailscale y no por el rango de IP (hallazgo 5).
4. Reforzar `remote.test.ts`: un gancho para pasar la comprobación de identidad, comprobar los sockets tras rotar y quitar los `sleep` fijos.

