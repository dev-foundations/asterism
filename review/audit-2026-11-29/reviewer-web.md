<!-- reviewer report: web (agent a08c5754d4623f79a), first hand-back; fields: message -->

Read-only review of the web UI in D:\Development\AgentControlCenter. I edited nothing and ran nothing.

**Concurrent edits during my review:** at 11:25 another process modified `src/web/components/dialogs.tsx`, `src/web/components/sessionMenu.tsx`, `src/web/lib/format.ts`, `src/web/lib/store.ts` and `src/web/styles.css` (plus `src/shared/protocol.ts` and several daemon files). It removed `machineSubtitle`, `isSignedOutError`, `resetSettings`, `restartIcon`, `NetworkIcon`, `.btn.block` and the protocol's `ApiError`/`sessionKey`, and switched the Add-machine port default to `DEFAULT_PORT`. I re-read those files. Line numbers below are for the 11:25 versions, and I left out what that edit already removed. Nothing in scope changed after 11:25 (re-checked at 11:42).

## Findings (most severe first)

1. **[broken] Keys typed after Ctrl+Shift+N go to the CLI behind the New session dialog** — high, confidence high
- Location: App.tsx:96-107 (line 98); ui.tsx:24-33; dialogs.tsx:52-213; terminal.ts:280-297
- Evidence: App's key handler does `if (useStore.getState().dialog) return;`. The Modal only handles Escape and has no initial focus or focus trap. NewSessionDialog has no `autoFocus`. The shortcut handler calls `preventDefault()` on the Ctrl+Shift+N keydown, so focus stays in xterm's textarea.
- Why it matters: in the desktop app (where the shortcut works), the next keys — letters, Tab, Enter — reach the session behind the modal as input. For example, "y" plus Enter can approve a Claude Code permission prompt. Tabbing out of the modal can also land in a terminal.
- Proposed fix: have Modal move focus into the dialog when it opens, trap Tab, and restore focus when it closes. Also have the capture-phase handler swallow keydowns aimed at `.xterm` while a dialog is open.

2. **[broken] Disposed terminals are put back into the DOM and leak, scrollback included** — medium, confidence high
- Location: App.tsx:83-93; terminal.ts:82-92, 129-133, 330-343; TerminalView.tsx:28-33
- Evidence: the retain subscription runs synchronously inside zustand `set` and calls `c.dispose()` (which runs `host.remove()`) before React commits the unmount. TerminalView's cleanup then calls `unmount(parking())`, which has no `disposed` guard: `if (this.host.parentElement !== parking) parking.appendChild(this.host);`
- Why it matters: this happens on every dashboard selection change (for sessions not open in a tab), every pane or tab close, and every prune. Each time, a dead host div returns to the parking lot. Its `contextmenu`/`wheel` closures keep the disposed controller and its Terminal alive. xterm's `Buffer`/`CircularList` never release their lines, so each leak holds up to 5,000 lines × cols × 12 B. Memory grows without bound in a window that stays open for days.
- Proposed fix: add `if (this.disposed) return;` to `unmount()` and remove the host listeners in `dispose()`. Optionally run `retainControllers` after commit.

3. **[broken] Parked terminals measure the hidden 800 px parking lot and resize background sessions' PTYs** — medium, confidence high
- Location: terminal.ts:155-166, 175-181, 231-238, 362-370; App.tsx:80; daemon session.ts:494-499 and 545-550
- Evidence: the parking lot is `width:800px;...visibility:hidden`. `fitNow` only checks `isConnected`/`clientWidth` (FitAddon has no visibility check) and then sends `resize`. Two things call `scheduleFit()` on parked views:
  - `applySettings()`, which App:80 runs for every controller on any settings change;
  - the `attached` handler, on every reconnect.

  On the server, an attach makes the newest viewer the primary (the size-driving viewer), and a `resize` from the primary is applied.
- Why it matters: each Ctrl+wheel notch, nav-rail toggle, theme or notification toggle, each keystroke in the font field, and each reconnect after a machine blip resizes every session in a background tab to about 90 columns. The CLIs redraw (Claude Code reprints), and redraw again when the tab is shown.
- Proposed fix: track a `mounted` flag. Don't fit or send `resize` while parked; re-fit on mount only.

4. **[broken] A failed workspace load counts as "loaded, empty", and later saves overwrite the stored layout** — medium, confidence high on the code path, medium on frequency
- Location: store.ts:378-385, 362-368; daemon.ts:269-275 (the static UI is served without auth)
- Evidence: `} catch { set({ workspaceLoaded: true }); }`, and the load is never retried.
- Why it matters: a tab opened while signed out (the session cookie is gone after a browser restart) or during a daemon restart gets 401 or 0 and keeps `tabs: []`. Once it comes online (the events socket retries every 5 s, for example after `acc open` signs in another tab), the first layout change or prune PUTs an almost empty workspace over the saved one.
- Proposed fix: keep `workspaceLoaded` false on error, retry when the connection becomes `online`, and never save before a successful load.

5. **[broken] Opening the Dashboard attaches to a session and takes over its PTY size** — medium, confidence high
- Location: Pages.tsx:43-49, 120; terminal.ts:236-238; session.ts:497-498 ("The newest viewer ... drives the size")
- Evidence: an effect auto-selects `running[0] ?? items[0]`. The preview TerminalView attaches (or re-mounts the shared controller) and fits to the small preview.
- Why it matters: the Dashboard is the landing page. Opening the UI in a second window, or switching from Sessions to Dashboard in the same window, resizes that session's PTY to the preview without the user touching it. The CLI redraws, and other windows show "fit to this view".
- Proposed fix: attach the preview only on an explicit selection, or add a passive viewer mode that neither becomes primary nor sends `resize` until the user interacts.

6. **[inconsistent] Several listed shortcuts are reserved by Chrome/Edge in a normal tab, and Ctrl+Shift+W closes the browser window** — medium, confidence medium-high
- Location: shortcuts.ts:26-33, 45-50; Pages.tsx:550; tooltips at Shell.tsx:103, Workspace.tsx:82 and 188
- Evidence: the help lists Ctrl+Shift+N, Ctrl+Shift+W and Ctrl+Tab / Ctrl+Shift+Tab; Ctrl+Shift+T also works but isn't listed. Settings only warns about Ctrl+W, Ctrl+T and Ctrl+N.
- Why it matters: in a normal tab, Chromium keeps close-window, new-InPrivate, restore-tab and next/previous-tab for itself, so the page never sees these keys. Following the help closes the whole browser window or opens an InPrivate window.
- Proposed fix: show these as desktop-app only (`isDesktop` is already available) and offer combinations the browser doesn't reserve, or suggest installing the app (PWA).

7. **[broken] The signed-out screen flickers to the full app every 5 s** — medium, confidence high
- Location: api.ts:93-96 and 109-123; App.tsx:119-132; Shell.tsx:31-35
- Evidence: every retry runs `open()`, which calls `onStatus('connecting')`. App shows the sign-in card only for `signed-out`.
- Why it matters: while signed out, the whole shell mounts and unmounts every 5 s with a red pill. More generally, `connecting` (every page load and reconnect) is displayed as "Service unreachable".
- Proposed fix: don't drop from `signed-out` to `connecting` on retries, and give `connecting` its own neutral pill.

8. **[test] The UI smoke test runs whatever is in dist/web and skips silently when it's missing** — medium, confidence high
- Location: test/e2e/ui-smoke.test.ts:10 and 23; package.json `test`/`test:e2e`; daemon.ts:80-83
- Evidence: `describe.skipIf(!webBuilt || !edge)` with no build step. The current dist/web was built at 11:18, before the 11:25 source edits.
- Why it matters: a green run can validate a stale UI, or nothing. Only the happy path is covered; findings 1–7 would all pass.
- Proposed fix: build in a global setup (or fail when the build is missing or stale). Add cases for "typing after Ctrl+Shift+N doesn't reach the terminal" and "a parked session's size is unchanged after zoom".

9. **[broken] Workspace shortcuts act on the hidden workspace from other pages** — low, confidence high
- Location: App.tsx:25-57; store.ts:256-268, 276-286, 309-312 (compare 330-333)
- Evidence: only `hasNeighbor` checks `page === 'sessions'`. `closeActivePane`, `splitActive`, `cycleTab` and `activateTab` don't check the page and don't switch to it.
- Why it matters: on the Dashboard, Ctrl+Shift+W closes a pane the user can't see and Alt+Shift+= splits a hidden tab. Ctrl+Tab makes a parked view send `focus` and `resize`. None of these keys reach the preview's CLI.
- Proposed fix: gate these actions on the Sessions page (let the key pass through otherwise), or switch to Sessions first.

10. **[broken] Settings "Rotate" fails silently** — low, confidence high
- Location: Pages.tsx:519; dialogs.tsx:650-658
- Evidence: `onConfirm: async () => setLocal(await api.rotateToken())`, inside a `try { await dialog.onConfirm(); } finally {…}` with no catch.
- Why it matters: an API error becomes an unhandled rejection, the dialog closes, and the user believes the token was rotated.
- Proposed fix: catch the error and show `errorToast`, as the other confirm handlers do.

11. **[broken] Enter can create the same session twice** — low, confidence high
- Location: dialogs.tsx:81-101, 122-127, 209
- Evidence: `submit` doesn't check `busy`. Only the footer button is disabled; the hidden submit button isn't.
- Why it matters: pressing Enter twice while a remote create is in flight creates two sessions.
- Proposed fix: add `if (busy) return;` at the top of `submit`.

12. **[inconsistent] The workspace is "shared" across windows but the last writer wins** — low, confidence high
- Location: store.ts:345-385
- Evidence: the layout is loaded once. Every window PUTs its whole in-memory tab list after any change, including automatic prunes.
- Why it matters: with the desktop app and a browser tab both open, either one silently overwrites the other's saved layout.
- Proposed fix: version the document (ETag/If-Match) and reload or merge on conflict, or keep one workspace per window. At minimum, don't save prune-only changes.

13. **[inconsistent] The light terminal theme sits inside a dark frame** — low, confidence high
- Location: styles.css:33, 39-63, 1329-1333, 1355
- Evidence: `.pane-body { background: var(--term-bg) }` with `--term-bg: #090c15`, which is never redefined for light and never follows `terminalTheme`. The xterm viewport is forced `transparent !important`.
- Why it matters: with light terminal colours, the 4–10 px inset and the strip outside the character grid show dark navy around a light terminal.
- Proposed fix: set that background from `TERMINAL_THEMES[terminalTheme].background`.

14. **[inconsistent] Split and letter shortcuts are matched by physical key position** — low, confidence medium-high
- Location: shortcuts.ts:27-28, 34-37, 50
- Evidence: `ev.code === 'Equal'`, `'Minus'`, `KeyN`/`KeyT`/`KeyW`.
- Why it matters: on non-US layouts the documented Alt+Shift+= / Alt+Shift+- don't work on the labelled keys (on Spanish, `-` is code `Slash` and `=` is Shift+0); only the numpad keys work. On AZERTY, Ctrl+Shift+W is the Z key.
- Proposed fix: match these on `ev.key`; keep `code` for digits, Tab and arrows.

15. **[broken] Keyboard focus is lost after closing (or splitting/maximizing) a pane** — low, confidence high
- Location: store.ts:276-286, 293-312, 326-328
- Evidence: these actions never call `focusSoon`, and moving a host to another container blurs its textarea.
- Why it matters: after Ctrl+Shift+W, typing goes nowhere until the user clicks.
- Proposed fix: call `focusSoon` on the new active pane, as `moveFocus` and `activateTab` already do.

16. **[broken] Resync uses `term.reset()`, which doesn't reset the parser** — low, confidence medium
- Location: terminal.ts:258-263
- Evidence: xterm's own doc for `reset()` says it "does not reset the parser" (CoreBrowserTerminal.ts:1261-1266); `InputHandler.reset` only resets attributes.
- Why it matters: after a reconnect or a server lag resync (`reset`), a stream that ended mid escape sequence or mid UTF-8 character can swallow or garble the first bytes of the snapshot.
- Proposed fix: write an in-band RIS (`'\x1bc'`) instead.

17. **[inconsistent] Attention signalling** — low, confidence high
- Location: store.ts:127-165; Workspace.tsx:51; desktop.ts:37-44; MainForm.cs:294-301 and 373
- Evidence and impact:
  - `attentionSeen` starts empty, so every page load toasts (and notifies, if unfocused) every session that already needs attention.
  - The tab bar dot includes exited sessions (the server doesn't clear attention on exit); everywhere else excludes them.
  - The `attention` message is posted on every hub event, including latency ticks, re-flashing the taskbar.
  - The shell supports `{type:'title'}` but the page never sends it, so the desktop window title never shows the "(N)" count.
  - Notification permission is only requested from hub events (no user gesture); the Settings toggle never asks.
- Proposed fix: seed `attentionSeen` silently on the first state; use one `needsAttention` helper; post only when the count changes and send `title`; request permission when the toggle is switched on.

18. **[inconsistent] Status labels and copy differ between views** — low, confidence high
- Location: ui.tsx:144 vs 152; format.ts:55-62 with styles.css:733-735; Pages.tsx:36 vs Lists.tsx:22-23; TerminalView.tsx:63-65; Pages.tsx:301 vs store.ts:521-527; Workspace.tsx:161, 261, 288
- Evidence:
  - SessionPill renders `dot starting`, which has no CSS rule (grey), while SessionDot uses amber `connecting`; SessionPill's class ternary is a no-op.
  - The Idle pill is indigo but contains a green dot.
  - The dashboard "idle" stat and the "Idle (n)" chip count different things.
  - The connection-lost overlay prints raw statuses ("is unauthorized", "is error") instead of the friendly labels.
  - MachineRow duplicates the reconnect helper with a different error title.
  - Copy: "The last screen is kept below" while the banner sits under the terminal; "Or show a running session" also lists stopped ones; "listed on the left" while the tree is hidden below 900 px.
- Proposed fix: one tone-to-{label, pill, dot} table; reuse `MACHINE_LABEL` and `reconnectMachine()`.

19. **[inconsistent] "New session in this project" drops the project** — low, confidence high
- Location: Pages.tsx:369-374; dialogs.tsx:91
- Evidence: only `cwd` is passed. `CreateSessionRequest.group` exists but is never sent.
- Why it matters: for projects named through Rename, the new session lands in a different project card.
- Proposed fix: pass `group` through the dialog and the request.

20. **[broken] `request()` JSON-parses every response, including the plain-text transcript** — low, confidence medium
- Location: api.ts:39-45, 68
- Why it matters: a transcript that happens to be valid JSON exports as "42" or "[object Object]".
- Proposed fix: parse only JSON content types, and fetch the transcript as text.

21. **[inefficient] Avoidable work** — low, confidence high
- Attach `session`/`exit` messages and every fit create a new snapshot and re-render TerminalView, although `snap.session` is never read (terminal.ts:105-108, 162, 247-252).
- `SessionList`'s `useMemo` depends on `allSessions(...)`, which is a new array each render, so it never memoizes (Lists.tsx:45-55).
- `recentFolders()` re-parses localStorage two or three times per dialog render (dialogs.tsx:61, 161, 163).
- The font input applies to every terminal on each keystroke (Pages.tsx:455).
- Parked terminals keep their WebGL contexts; after roughly 16, Chromium drops the oldest and those terminals stay on the slower renderer (terminal.ts:135-148).
- The "fit to this view" note flashes on every resize until the server's `resize` arrives (TerminalView.tsx:35).

22. **[broken] Small keyboard dead ends** — low, confidence high
- The machine header in the tree is a `div onClick` (Lists.tsx:164).
- Tabs are `div role="tab"` with no tabIndex (Workspace.tsx:53-63); splitters are mouse-only.
- If a machine is removed while its details dialog is open, `MachineDialog` returns null but the dialog state stays set, so every app shortcut stays disabled with nothing on screen to close (dialogs.tsx:455, App.tsx:98).
- Proposed fix: use buttons or tabIndex, and call `closeDialog()` when the machine disappears.

23. **[unneeded] Dead code and leftovers** — low, confidence high
- `ViewSnapshot.session` with its `session`/`exit` handling, and the `error` case, which the server never sends on attach (terminal.ts:23, 235, 247-254)
- `focusTerminal()` and `hasSelection()` methods (terminal.ts:314, 326)
- `api.putWorkspace` (api.ts:73)
- `ApiError.code` (api.ts:17-23)
- The `treeHidden` setting, which nothing sets (settings.ts:13/26, Pages.tsx:162-165, styles.css:957)
- `.dot.running` (styles.css:734) and `--info` (styles.css:29)
- Linux/macOS filter chips that always show 0, and the "Ready for more platforms" card (Pages.tsx:197-209, 236-244)
- The `window.__accTerminals` test hook in production builds (terminal.ts:351-359), and a 2.4 MB sourcemap shipped (vite.config.ts:16)
- `/api/local` fills `LocalMachineDetails.tailscale`, which the UI never reads (hubApi.ts:106-110)

## Checked and fine
- All zustand selectors return stored references, so there are no new-object re-render loops.
- `connectEvents` cleans up and ignores stale sockets. TerminalController guards its socket (`ws !== this.ws`, `disposed`) and clears its retry and fit timers and its ResizeObserver.
- `attached`/`reset`/`resize` are applied in stream order through write callbacks, and binary frames go straight to `term.write` with no per-chunk React work.
- Code 4404 ("gone") only happens for removed machines or sessions; an offline machine gives 4502 and reconnects.
- The hub sets a machine's sessions atomically with `online`, so pruning only clears dead references.
- `sanitizeWorkspace` and the split/remove/neighbour logic are correct.
- AltGr (Ctrl+Alt) and the Ctrl+C/Ctrl+V/right-click behaviour pass through as intended.
- The desktop messages `openExternal` and `attention` match MainForm, and WebView2 allows the clipboard-read and notification permissions the UI uses.
- The CSP allows the `ws://` URLs the UI uses, and the MIME types for the manifest and SVG are right.
- The xterm 6 options used (`windowsPty`, `linkHandler`, `onBinary`) are valid.
- `acc open`, `acc pair`, `docs/INSTALL.md` and the identity-check labels the UI refers to all exist and match.
- Modal and menu listeners are cleaned up.
