<!-- reviewer report: session (agent aa92cfb7f8c1ab6ce), first hand-back; fields: message -->

# Audit: session core, manager, agents, env, config, logger, CLI and their tests (read-only)

I read all 14 files in full, plus the parts of `protocol.ts`, `hostApi.ts`, `daemon.ts`, `hubApi.ts`, `http.ts` and the library sources I needed. I checked library behaviour in the source shipped in `node_modules`: the xterm 6 InputHandler, Buffer and WriteBuffer; the serialize addon 0.14; node-pty 1.1.0's JS layer, `conpty.cc`, the conout worker, and the strings in the prebuilt `conpty.node` / `conpty.dll`. Nothing was run, edited or killed.

The findings are ranked, most severe first.

---

1. **[broken] A second Stop/Remove on a running session calls `pty.kill()` again, which can crash the daemon** — high, confidence medium
- **Location:** `session.ts:344-360`; callers `sessionManager.ts:160, 167, 178`; node-pty `windowsTerminal.js:147-156`, `windowsPtyAgent.js:150`, `conpty.cc:549-559` and `:106`.
- **Evidence:** `const p = this.pty; if (!p) return; … p.kill();` There is no in-flight guard, and `remove()` does `if (s.running) await s.terminate('Removed')`.
  - node-pty's `kill()` has no double-call guard, and `PtyKill` calls `ClosePseudoConsole(handle->hpc)` whenever the native baton still exists.
  - The baton is only removed when the process actually exits.
  - The pseudoconsole handle (HPCON) is heap memory: `conpty.dll` imports `HeapAlloc`/`HeapFree`.
- **Why it matters:**
  - Typical trigger: Stop, then "Stop and remove" while the program is still handling CTRL_CLOSE. Two viewers both pressing Stop, a Stop during `acc stop` or an update, or an ephemeral removal racing a Stop do the same.
  - The second call runs `ClosePseudoConsole` on a freed HPCON. That is a use-after-free / double free: Windows heap fail-fast would kill the daemon (every session ends), or unrelated handles get closed.
  - The window is exactly when a program is slow to exit, which is when people click again.
- **Proposed fix:** Memoize the in-flight termination (`this.terminating ??= …`) and flag each IPty so `kill()` is called at most once. `remove()` and `shutdown()` should await the existing termination.
- **How to confirm:** In a unit test with a fake IPty, assert that `kill()` is called once under concurrent `terminate()` + `remove()`.

2. **[broken] Restart overwrites the previous run's last screen** — medium, confidence high (cursor jump) / medium (exact visual result)
- **Location:** `session.ts:333-336`; xterm `InputHandler.ts:2187-2195`, `:2916-2918`; `Buffer.ts:37-38`.
- **Evidence:** `'\x1b[?1049l\x1b[!p\x1b[?25h…\x1b[0m\r\n' + '── restarted …'`. In xterm.js, resetting mode 1049 always calls `restoreCursor()`, and `savedX`/`savedY` start at 0.
- **Why it matters:**
  - Unless the program was still in the alternate screen, the cursor jumps to the last DECSC/1049h position, or to the top-left of the viewport if nothing was saved.
  - The banner then overwrites row 1. The new ConPTY (started without inherit-cursor) paints its first frame as if the screen were blank.
  - So the old run's final screen (the exit summary or crash trace you want to read) is corrupted, both in the server-side terminal copy and in every viewer.
  - The test at `interactive.test.ts:105-123` only checks that "restarted" appears somewhere.
- **Proposed fix:** Send `?1049l` only when `term.buffer.active.type === 'alternate'`. Push the old viewport into scrollback (`'\r\n'.repeat(rows)`) before spawning. Add a test that a pre-restart line survives.

3. **[broken] Reattach snapshots leave out the mouse encoding and the scroll region** — medium, confidence high (gap) / medium (consequence)
- **Location:** `session.ts:468-472`; serialize addon `SerializeAddon.ts:481-509`.
- **Evidence:**
  - `snapshot()` only appends `?25l`.
  - `_serializeModes` restores mouse tracking `?9/1000/1002/1003` but not the SGR encoding `?1006`/`?1016`.
  - There is no scroll-region (DECSTBM) or character-set output.
  - `cursorHidden` is not reset by a full reset (`ESC c`) or a soft reset (`CSI ! p`).
- **Why it matters:**
  - ConPTY enables mouse as tracking + SGR. A reattached or resynced viewer gets tracking without SGR, so its xterm.js sends X10-style `ESC[M b x y` reports.
  - ConPTY's input parser handles SGR; the X10 bytes will likely become typed characters. With any-event tracking (1003) that happens on every mouse move.
  - Scroll regions set by full-screen programs (vim/less style) are lost, so scrolling corrupts the screen until a full redraw.
- **Proposed fix:** Track 1006/1016 and DECSTBM with parser hooks, the same way `?25` is tracked, and append them in `snapshot()`. Clear `cursorHidden` on RIS/DECSTR hooks.

4. **[broken / leak] A program that exits by itself leaks node-pty's output worker thread and probably its conhost process** — medium, confidence medium
- **Location:** `session.ts:590-604` (only drops `p`); `session.ts:307` (`useConptyDll: false`); node-pty `windowsPtyAgent.js:133-160`, `conoutSocketWorker.js`, `conpty.cc:80-106` and `:429-438`.
- **Evidence:**
  - node-pty disposes the output worker only from `kill()`. The worker keeps a listening named-pipe server.
  - The prebuilt `conpty.node` has asserts compiled in (the UTF-16 string "remove_pty_baton" is present). So the exit thread removes the native baton before JS sees the exit, and a later `kill()` cannot close the console.
  - `ReleasePseudoConsole` is called only on the DLL path.
- **Why it matters:** Every `exit`, `/exit` or crash leaves a Worker thread (its own V8 isolate) and very likely a conhost.exe, which the pseudoconsole's reference handle keeps alive, for the daemon's lifetime. This grows without bound over days of restarts.
- **Proposed fix:** After exit, dispose `_agent._conoutSocketWorker` and destroy `_inSocket` through the private fields (the code already patches `_agent`). Alternatives: `useConptyDll: true` (node-pty then calls `ConptyReleasePseudoConsole`, so OpenConsole exits with its client), or upgrade node-pty.
- **How to confirm:** Count node.exe threads and conhost/OpenConsole child processes after N natural exits.

5. **[broken / data loss] A config.json that can't be parsed is silently replaced with a new identity** — medium, confidence high
- **Location:** `config.ts:52-59`, `:71`, `:74-78`, `:91`; `main.ts:34`; the same pattern in `sessionManager.ts:64`.
- **Evidence:** `readJson` swallows every error, then `?? {}` gives a new `randomUUID()`, new tokens and `agents: []`, and `writeJsonAtomic(file, cfg)` writes that back.
- **Why it matters:**
  - The docs tell users to hand-edit config.json (to add agents, or delete `uiToken`). One trailing comma produces a new machineId and hostToken, so every hub must re-pair and the PC shows up as a new machine.
  - Custom agents and `allowedLogins` are dropped, and the user's edit is overwritten.
  - Any `acc` CLI command can do this (`local()` calls `loadConfig`) while the daemon keeps running with the old tokens.
  - A transient read failure of sessions.json likewise drops every record on the next save.
- **Proposed fix:** Treat ENOENT differently from parse and I/O errors. On a parse error, refuse to start (or back up to `config.json.bad-<ts>` and log it). Never write from the CLI's read-only paths.

6. **[broken] Non-persistent (ephemeral) sessions can live forever** — medium-low, confidence high
- **Location:** `session.ts:516-518`.
- **Evidence:** `if (this.clients.size === 0 && !this.meta.persistent && this.pty) { this.ephemeralTimer = setTimeout(…) }` runs only in `detach()`.
- **Why it matters:**
  - A session created but never attached (browser closed after the POST, or an attach through the hub that fails) runs unwatched forever.
  - A session whose program exits while a viewer is attached stays in the list forever after that viewer leaves, because the PTY is already gone and no timer is set.
- **Proposed fix:** Start the grace timer at create/start when there are no clients, and in `onPtyExit` for non-persistent sessions with no clients. Allow exited ephemeral sessions to be abandoned.

7. **[inefficient] sessions.json is rewritten synchronously for changes that aren't saved** — medium-low, confidence high
- **Location:** `sessionManager.ts:194-197`, `:212-229`; `session.ts:626-637`.
- **Evidence:** Every `changed` event calls `schedulePersist()`, which writes at most every 500 ms via synchronous `writeJsonAtomic`. Only meta, size and exit fields are saved, yet `changed` also fires for title, busy/idle, attention and viewer count.
- **Why it matters:** Busy/idle flips, attach/detach, bells and animated titles cause a synchronous mkdir + write + rename up to twice a second, on the event loop that relays keystrokes, for unchanged content. It also multiplies exposure to item 8.
- **Proposed fix:** Save only when saved fields change (diff the serialized data, or emit a separate event), and write asynchronously.

8. **[broken] `writeJsonAtomic` leaves temp files behind and never retries** — medium-low, confidence medium
- **Location:** `config.ts:62-67`.
- **Evidence:** `writeFileSync(tmp…); renameSync(tmp, file)`, with no cleanup and no retry.
- **Why it matters:** On Windows, rename fails transiently with EPERM/EBUSY when another process holds the file without delete sharing (AV, indexers, backup, editors). Each failure leaves `sessions.json.<pid>.<ts>.tmp`, and with saves every ≤500 ms these pile up. That state change is lost.
- **Proposed fix:** Unlink the temp file on failure, and retry the rename with backoff on win32 (as graceful-fs does).

9. **[inefficient] PowerShell is spawned every ~30 s, and the PATH scan uses synchronous I/O on the main thread** — medium-low, confidence high
- **Location:** `env.ts:192`, `:208-221`; `hostApi.ts:112` (30 s refresh calling `env.get()`); `agents.ts:45-88`, `:152-158`, `:173-197`; `sessionManager.ts:99`, `:150`.
- **Evidence:** The cache lasts 10 s but the refresh runs every 30 s, so every refresh spawns powershell.exe. `resolve()` then does `statSync` for profiles × PATH dirs × PATHEXT, and each miss throws ENOENT.
- **Why it matters:**
  - About 2,900 PowerShell launches a day (CPU plus AV scans), plus PowerShell startup latency on most "New session" and restart actions.
  - Hundreds of throwing `statSync` calls per missing CLI run on the relay thread. An offline network share in PATH, or a UNC working folder (`statSync`/`existsSync` in create/restart), stalls every session for seconds.
- **Proposed fix:** Use a long cache for the periodic refresh and read fresh only on create/restart. Read the registry without PowerShell. Use `statSync(p, {throwIfNoEntry:false})` or async checks with a time budget.

10. **[test] The PowerShell colour assertion passes on the typed command, not the output** — medium, confidence medium-high
- **Location:** `interactive.test.ts:131-134`.
- **Evidence:** `await c.waitFor('GREEN-TEXT'); const green = await c.cellOf('GREEN-TEXT'); expect(green?.isFgDefault()).toBe(false)`.
- **Why it matters:** The echoed command line `Write-Host … "GREEN-TEXT"` matches first, and PSReadLine colours that string token. So the test passes even if the Write-Host output were uncoloured, and it may run before the output exists.
- **Proposed fix:** Wait for `/^GREEN-TEXT\s*$/m` and read the cell on that line, searching from the bottom.

11. **[broken] Registry environment: values are expanded against the daemon's stale environment, and the fallback contradicts SECURITY.md** — low-medium, confidence medium
- **Location:** `env.ts:157-160`, `:143-145`, `:203-206`.
- **Evidence:** `[Environment]::GetEnvironmentVariables($t)` returns REG_EXPAND_SZ values already expanded with the PowerShell child's environment, which is inherited from the daemon.
- **Why it matters:**
  - PATH entries such as `%NVM_HOME%`, `%PYENV%\bin` or `%JAVA_HOME%\bin` whose variables were added or changed after the daemon started stay literal or stale. A CLI installed later stays "Not installed", which is the exact case EnvProvider exists for.
  - When the read fails (timeout, or Constrained Language Mode blocking .NET calls), sessions silently get the daemon's inherited environment. `getCached()` also returns that fallback before the first read. SECURITY.md says sessions "never inherit variables from the process that started the service".
- **Proposed fix:** Read unexpanded values (`DoNotExpandEnvironmentNames`) and expand them in JS against machine + user variables. Report fallback mode in HostInfo.

12. **[broken] Batch-shim launches use MSVC quoting, which isn't cmd.exe quoting** — low-medium, confidence high
- **Location:** `agents.ts:91-92`, `:112-116`.
- **Evidence:** `if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;` builds `` `/d /s /c "${inner}"` ``.
- **Why it matters:**
  - `a&b` runs `b` as a second command. A path such as `C:\Users\R&D\…\claude.cmd` breaks.
  - An argument containing `"` is escaped as `\"`, which flips cmd's quote state, so a later `&` or `|` executes.
  - `%VAR%` is expanded.
  - A UNC working folder makes cmd fall back to C:\Windows, so npm-installed claude/codex start in the wrong folder.
  - This is correctness, not privilege escalation: the args come from authenticated users.
- **Proposed fix:** Escape for cmd (`^`, cross-spawn style) or reject `"`, `%` and metacharacters for .cmd launches. Refuse or map UNC folders for shim launches.

13. **[broken] Agent `env` is merged case-sensitively** — low-medium, confidence high
- **Location:** `sessionManager.ts:106`, `:151`.
- **Evidence:** `{ ...(await this.opts.env.get()), ...(profile.env ?? {}) }`.
- **Why it matters:** `"env": {"PATH": …}` produces both `Path` and `PATH`. `envGet` and the child process both take the first, stale one.
- **Proposed fix:** Merge with `EnvBuilder`.

14. **[broken] If log rotation fails, logging stops silently** — low-medium, confidence high
- **Location:** `logger.ts:64-73`.
- **Why it matters:** If `renameSync` fails (log open in a viewer without delete sharing, such as `Get-Content -Wait`), the append is skipped and `bytes` stays over the limit. Every later line is dropped until the lock goes away.
- **Proposed fix:** On rename failure, keep appending and retry rotation later.

15. **[broken] Helper programs are spawned by bare name** — low-medium, confidence medium
- **Location:** `env.ts:165` (`'powershell.exe'`), `session.ts:643` (`'taskkill.exe'`), `main.ts:61` (`'rundll32.exe'`).
- **Why it matters:** libuv looks in the current directory before PATH, and the current directory is wherever `acc serve`, `acc open` or `npm run dev` was run. A planted exe there runs (every 30 s for PowerShell). This is inconsistent with `resolveExecutable`, which deliberately never searches the current directory.
- **Proposed fix:** Use absolute `%SystemRoot%\System32\…` paths.

16. **[inconsistent] Create and restart validate and report failures differently** — low, confidence high
- **Location:** `sessionManager.ts:145-156` vs `:92-131`.
- **Why it matters:**
  - Restart uses `existsSync` (a file passes), create requires a directory.
  - A start failure gives 200 + exited on create, but a plain Error and HTTP 500 "Internal error" on restart.
  - Two concurrent restarts both pass `s.running` across `await env.get()`, and the loser gets 500 instead of 409.
- **Proposed fix:** Share the validation, catch `start()` in restart, and re-check `running` after the await.

17. **[broken] `attach()` doesn't check whether the session was removed** — low, confidence medium
- **Location:** `session.ts:494-506` (with `hostApi.ts:224-232`).
- **Why it matters:** A DELETE between `find()` and the async WebSocket upgrade means `attach()` writes to a disposed terminal. `attached` may never arrive and the viewer hangs.
- **Proposed fix:** If disposed, call `client.close(4404, …)` and return.

18. **[broken] Details of the forced-termination path** — low, confidence medium
- **Location:** `session.ts:349-360`, `:123-147`.
- **Why it matters:**
  - The 5 s budget includes node-pty's 1 s post-exit flush. Programs that take 4–5 s to handle CTRL_CLOSE get taskkill and a warning, and taskkill may target an already-exited (reused) PID.
  - After the forced `onPtyExit(p, -1)`, `p.onData` is still subscribed. Late output from the old process can land in a restarted or disposed terminal.
  - `quietConsoleListAgent` resolves on `exit`, which can fire before a delivered `message`.
- **Proposed fix:** Keep and dispose the onData/onExit disposables, add a short grace before treating `exit` as final, and allow 6–7 s.

19. **[broken] Shift/Ctrl/Alt+F3 are treated as cursor-position reports** — low, confidence high
- **Location:** `session.ts:86`.
- **Evidence:** `/^\x1b\[\d+;\d+R$/` matches xterm.js modified F3 (`\x1b[1;2R`).
- **Why it matters:** The key is dropped for non-primary viewers and doesn't count as activity or clear attention.
- **Proposed fix:** Track outstanding `ESC[6n` queries, or treat `ESC[1;nR` as a key.

20. **[broken] Edge cases in resize and restored records** — low, confidence medium
- **Location:** `session.ts:545-549`; `sessionManager.ts:64-74`.
- **Why it matters:**
  - A 0×0 or negative size passes `Number.isFinite` and is clamped to 20×5 and applied to the PTY for everyone. A collapsed pane shrinks the session.
  - `load()` only validates `meta.id`. A record missing cols/rows gives `clamp(undefined)` = NaN, which then goes out in info/attached messages.
- **Proposed fix:** Ignore non-positive sizes and validate records on load.

21. **[broken] main.ts shutdown handling** — low, confidence high
- **Location:** `main.ts:103`, `:107-108`, `:119`.
- **Why it matters:**
  - `stop` never exits if `close()` rejects.
  - The exception handlers are installed only after startup, and `unhandledRejection` logs `String(err)` without a stack.
  - `acc stop` prints "stopped" after ~10 s although shutdown can take ~18 s.
  - With no SIGHUP handler, closing the console of `acc serve` skips the graceful shutdown.
- **Proposed fix:** Use `.finally(() => process.exit())`, install handlers first, log stacks, and poll until healthz fails.

22. **[inconsistent] Transcript export and reattach scrollback** — low, confidence high
- **Location:** `session.ts:479-484`; `config.ts:86-87`.
- **Why it matters:**
  - `transcript()` ignores `isWrapped`, so long lines and URLs are split in exports.
  - Default `snapshotScrollback` (3000) is less than `scrollback` (5000). A reattached viewer silently gets 2000 fewer lines than `transcript()` exports, while README and the tests say "identical".

23. **[broken] Config fields not validated** — low, confidence high
- **Location:** `config.ts:75-76`, `:103-106`.
- **Why it matters:**
  - Port 0 is accepted, so the daemon gets a random port and the CLI talks to `:0`.
  - `bindTailscale: "false"` (a string) is truthy, so the Tailscale listener binds.
  - A custom agent's `args`, `env` and `kind` are unchecked: `"args": "--model opus"` is spread into single characters at `agents.ts:169`.

24. **[inconsistent] Version probe** — low, confidence high
- **Location:** `agents.ts:199-245`.
- **Why it matters:** `--version` is run without the profile's args, so a node/python-based custom agent reports the interpreter's version. On the 10 s timeout only cmd.exe is killed for .cmd shims, orphaning the CLI process.

25. **[inefficient] Busy/attention heuristics** — low, confidence high
- **Location:** `session.ts:385`, `:606-616`, `:225`.
- **Why it matters:**
  - A timer is cleared and re-created on every output chunk.
  - A bell caused by the user's own keystroke (e.g. PSReadLine) raises attention because the echo window isn't applied to bells.
  - The redraw ConPTY does after a resize marks the session busy for 2.5 s.

26. **[unneeded] Dead or redundant code** — low, confidence high
- `Session.clientCount` (`:560-562`) and `AgentRegistry.profiles()` (`:144-146`) are never called.
- `LaunchSpec.resolvedPath` is set but never read.
- `MIN_/MAX_COLS/ROWS`, `killProcessTree` and `BUILTIN_AGENTS` are exported but used only internally.
- In `persistNow`, `(shuttingDown && s.status !== 'exited')` can never add anything beyond `s.running`.
- `/^ACC_/i` in SCRUB duplicates the explicit delete in `composeEnv`.
- `restart()` sets `cursorHidden = false` and also writes `?25h`.
- Logger's doc comment sits above `LogSink`, not `Logger`.
- `TermClient.messages`, `.closeCode` and `.session` are written but never read.
- `create()` emits `session` twice (directly, then again 30 ms later).

27. **[test] Slow tests and fixed sleeps** — low-medium, confidence high
- The ephemeral test (`persistence.test.ts:112-121`) takes at least 15 s because `EPHEMERAL_GRACE_MS` is hard-coded.
- `waitFor('TICK 60')` (`:72`) spends about 9 s building scrollback.
- Fixed sleeps at `:32` (1.5 s), `:53` (0.5 s, could wait for the echo), `:75`, `:102`, `:118` (3 s).
- `flow.test.ts:43` `sleep(300)` adds no evidence: both viewers are served in the same synchronous loop.
- **Proposed fix:** Make the grace period a `SessionOptions` field, add a `lines N` fixture command, and wait on events instead of sleeping.

28. **[test] Helper weaknesses and cleanup gaps** — low, confidence medium
- `waitFor` searches the whole scrollback, so a stale earlier line can satisfy it (`simultaneous.test.ts:57` "SIZE 140x40").
- `cellOf` maps a string index to a cell index, which is wrong after wide characters.
- `TermClient` doesn't load Unicode11 or set windowsPty the way the server does.
- `core.test.ts:102` creates a temp dir at collection time and never removes it.
- The daemon-restart test leaks `own.home` if an assertion fails before `again` exists.
- The event-subscriber sockets (`simultaneous.test.ts:83-92`) have no `error` handler, and their `open` promise never rejects.
- No test covers concurrent terminate/remove, output surviving a restart, snapshot modes, a corrupt config.json, cmd metacharacters, or modified F3.

---

**Checked and fine:**
- **Flow control:** PTY pause/resume at 8M/1M with balanced counters; xterm's 50 MB discard limit can't be reached; slow viewers are dropped and resynced; the hub pushes backpressure upstream, so `bufferedAmount` is meaningful.
- **Snapshot timing:** `sync()` takes the snapshot at the exact stream position via `write('', cb)`, flushes the queue in order, and handles a viewer that leaves mid-sync.
- **Timers and listeners:** idle, lag and ephemeral timers are cleared in `dispose()`; the lag interval clears itself; listeners are removed via `removeAllListeners`; `persistTimer` is cleared on shutdown.
- **Sizes:** NaN is filtered at every hostApi entry point.
- **Errors:** start failures are caught; fork/execFile error paths are handled; `serve` installs `uncaughtException`/`unhandledRejection` handlers, so one exception doesn't end the sessions.
- **Logs:** nothing in these files logs terminal content or tokens.
- **Resolution and quoting:** PATH/PATHEXT order, quoted PATH entries and App Execution Aliases resolve correctly; `quoteWindowsArg` follows MSVC rules.
- **Environment:** PATH = machine + user; ACC_* is removed; `EnvBuilder` is case-insensitive.
- **Shutdown records:** they still read "service stopped" even when a later throttled write clears `wasRunning`.
- **Orphans:** closing the console sends CTRL_CLOSE to every attached process, and taskkill /T is the fallback. Only console-detached processes survive, the same as closing a Windows Terminal tab.
- **CLI help and BOM:** the `acc help` header survives tsc (checked in `dist/daemon/main.js`), and the BOM in `readJson` is a real U+FEFF.

## Lo que pediste
Una auditoría de solo lectura del núcleo de sesiones del daemon de Agent Control Center (session, sessionManager, agents, env, config, logger, main) y de sus tests, buscando lo roto, incoherente, ineficiente o sobrante.

## Resumen
Leí todos los archivos y comprobé el comportamiento real de xterm 6, del addon de serialización y de node-pty 1.1.0 en `node_modules`, incluidos los binarios precompilados. Lo más grave: un segundo Stop o Remove sobre una sesión que aún se está cerrando vuelve a llamar a `pty.kill()`, que cierra dos veces la consola de ConPTY y puede tumbar el daemon con todas sus sesiones.

Además: reiniciar una sesión sobrescribe la última pantalla del programa anterior; al reconectar se pierde el modo de ratón SGR y la región de desplazamiento; cada programa que termina solo deja vivos un hilo de node-pty y probablemente un conhost.exe; y un `config.json` con un error de sintaxis se sustituye en silencio por uno nuevo con otro machineId y otros tokens. También hay escrituras síncronas innecesarias de `sessions.json`, un PowerShell lanzado cada 30 s y un test de PowerShell que no puede fallar.

## Siguientes pasos
1. Hacer `terminate()` idempotente (una sola llamada a `kill()` por PTY) y añadir un test de Stop y Remove simultáneos.
2. Corregir `restart()`: enviar `?1049l` solo si está activa la pantalla alternativa y empujar la pantalla anterior al historial antes de arrancar.
3. Restaurar en `snapshot()` la codificación de ratón SGR (1006/1016) y la región de desplazamiento.
4. Liberar el hilo de salida de node-pty cuando el programa termina solo, o pasar a `useConptyDll: true`.
5. Hacer que `loadConfig` no regenere la identidad cuando el JSON no se puede leer, y guardar `sessions.json` solo cuando cambian los campos que se guardan.
6. Arreglar el test de color de PowerShell y hacer configurable el periodo de gracia de las sesiones no persistentes para acelerar la suite.

