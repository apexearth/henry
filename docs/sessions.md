# Sessions and the terminal host

Where a session lives, how a window sees it, and what Henry spawns it with.

- **Daemon owns the sessions, windows are clients.** PTYs live server-side (like
  tmux). Closing a window never kills a session. Several windows can attach to the
  same daemon and see the same tabs. They share one PTY size, which goes to the window
  last in use: a terminal reports its size when it changes or is shown, the window
  re-reports the terminals on screen when it is focused or comes back into view, and a
  keystroke from a window whose last report differs from the PTY's size resizes it first,
  so the desk takes a session back from the phone without a drag.
- **PTYs live in `henry-sessiond`, not in the daemon.** A separate, long-lived Node
  process (`packages/sessiond`, node-pty its only dependency, no imports from the rest
  of the repo) owns the terminals and a 2 MB scrollback per session. The daemon finds it
  through `~/.henry/sessiond.json` (loopback TCP port + random token, NDJSON, one
  sessiond per `HENRY_HOME`), starts one when none answers, and reconnects after every
  restart. Kept boring on purpose: it changes twice a year; a protocol version in the
  hello lets the daemon warn, and `henry sessiond restart` drains it (exit once no
  session runs) or `--now` hangs everything up. Stopping the daemon never stops it.
- **A window attaching gets the screen, not the bytes that made it.** The ring is raw PTY
  output, and replaying it into a fresh xterm is only right for a program that printed
  lines. A full-screen app repaints with absolute cursor addressing at whatever geometry
  the PTY had then, so every stale frame lands again in the wrong rows at the window's
  current size, and the ring's 2 MB cut falls mid escape sequence: scrolling back through
  a Claude session found interleaved old frames. The daemon therefore keeps a headless
  xterm per session (`daemon/src/screen.ts`, `@xterm/headless` + the serialize addon),
  feeds it the same stream windows get, and answers `attach` with a serialised buffer —
  cells, cursor, scrollback and modes, plus the mouse encoding the serializer omits and
  the bytes still in its parser. Frames collapse into state, so this is far more real
  history than 2 MB of repaints ever held. It lives in the daemon because sessiond takes
  no dependencies; a daemon restart re-seeds each emulator from the ring, which costs one
  imperfect reconstruction and is exact from the next byte on. `pty:scrollback` did not
  change shape, so windows and peers need to know none of this.
- **Long input is typed, not pasted.** Claude Code reads a burst as a paste, and ConPTY hands
  a burst of a few thousand characters over in several reads, of which Claude Code kept only
  the last: a dictated paragraph from the phone arrived as its final few hundred characters.
  So the daemon writes anything longer than 400 characters in pieces, cut at spaces, 50 ms
  apart (`daemon/src/typing.ts`), which Claude Code reads as typing. Each session has its own
  queue: writes behind a long one wait their turn, the first of them 150 ms after it, so the
  composer's Enter never joins the line's last piece. A bracketed paste from a desk window goes
  whole, since typing it would send its newlines as Enters.

- **3–4 top-level sessions** is the design point. Subagents show under their parent.

- **Henry-launched sessions carry their own hooks.** Every `claude` Henry spawns gets
  `--session-id <henry id>` (so Claude's session id equals Henry's, no binding
  round-trip) and `--settings ~/.henry/launch-settings.json`, which layers Henry's
  hooks and statusline over the user's settings for that process only, and adds
  `~/.henry/attachments` to the folders it may read without asking. `henry install`
  is only needed for sessions started elsewhere (a terminal, Zed).
- **A fork is a new tab, never a switch.** Claude Code's `/branch` moves the terminal it
  runs in onto the copy and leaves the original behind, and its `/fork` is a background
  subagent. For a tangent Henry forks instead: a new tab runs `claude --resume <source id>
  --fork-session --session-id <henry id>` in the source's folder, on the source's daemon, so
  the id pin holds and the original tab carries on untouched. The copy starts from what the
  source has written to its transcript; a turn still running there is not in it.
  `parentSessionId` names the source.
- **Nothing Henry spawns inherits `CLAUDE_CODE_*` / `CLAUDECODE` env**: not sessiond,
  not the sessions it starts on the daemon's behalf (`sessions.ts` strips the
  environment for both). A daemon started from inside a Claude Code session would
  otherwise pass the child-session marker through, which turns transcript saving off
  and breaks transcript-based plugin hooks (verified 2026-09-02: claude-mem's Stop hook
  looped on it).

- **New tab is a typed picker.** One text box filters rows; ↑↓ picks, Enter opens. Rows
  are every repo under `~/code/*` (and worktrees, and plain folders holding no repo, marked
  "folder") as a Claude session, then the same rows
  and `~` as a plain terminal; a typed path offers both. `defaultRepo` sorts first.
- **Plain terminals are sessions too.** `kind: "shell"` runs `$SHELL -l` in the same PTY
  host with the same rail entry. The rail shows Clawd (orange, solid while running,
  eyes shut while asleep, outline once exited) for Claude Code and `>_` (green, dim once exited) for a terminal,
  decided by the session, not the user: a shell whose PATH-shimmed `claude`
  (`~/.henry/bin/claude`, which adds the launch settings) posts hooks flips to Clawd for as
  long as that Claude runs (`claudeActive`, set on the first hook with `HENRY_SESSION`,
  cleared on SessionEnd), and its `claudeSessionId` stays for ↻ resume.

- **Shift+Enter is a newline in Claude Code.** The terminal sends ESC CR (what
  `/terminal-setup` binds) when the session is running Claude; a plain shell gets Enter.
- **The wheel pages a backgrounded Claude.** After `/bg` the PTY shows Claude Code's attach
  view: alternate screen, mouse tracking off. There xterm would send arrow keys, which Claude
  reads as prompt history, so in a Claude session on an untracked alternate screen the wheel
  sends PageUp/PageDown instead, one per third of a screen of travel. Ctrl+End jumps back to
  the bottom. Shells on an alternate screen (less, vim) keep the arrows.
- **Focus reports go out only on a change.** xterm reports focus each time a program sets
  focus reporting (`CSI ?1004h`), even when it is already on, and a backgrounded Claude sets it
  again, with a full repaint, on every report it reads. The terminal drops a report that
  repeats the last one sent; turning the mode off forgets it.
- **A full redraw is painted whole.** Claude Code clears the screen and repaints everything
  when its live part is taller than the terminal, on every keystroke, and the clear arrives
  apart from the repaint. Output from `CSI 2J` is held until the stream is quiet for 12 ms (60 ms
  at most) and written in one piece, so xterm never paints the empty screen between.
- **Sessions outlive the daemon, terminal included.** After a daemon restart the
  sessions sessiond still holds are running in the rail with their scrollback. An exited
  Claude session has a ↻ button that runs `claude --resume <id>` in the same row: same id, tab,
  folder, topic and history. A conversation from a Claude run inside a terminal, or on a paired
  machine, comes back as a new session instead.
- **What went down with the machine comes back by itself** (`daemon/src/restore.ts`,
  `restoreSessions`, default on). Only when the sessiond the daemon finds is not the one it
  last had (its pid, kept in the DB): a daemon restart against the same sessiond starts
  nothing. Then every session that was running (not one asleep, which stays asleep), or ended within a minute and a half of the
  daemon's last sign of life (it notes one every 30 s, since a shutdown can kill the sessions
  before the daemon), starts again in its own row: same id, tab, title, topic and history.
  Claude resumes its conversation (`--resume`, or a fresh start under the same id if it never
  wrote one), a coordinator comes back as the coordinator, a terminal gets a new shell in its
  folder. Not one you ended: closed through Henry, `/exit`, a shell left with exit code 0. A
  session whose last hooks say it was mid-turn is not continued, since it may have been
  halfway through something; it gets a flag saying so. A sessiond that dies under a running
  daemon brings back the sessions it took with it the same way; ones it reported ended
  first (`henry sessiond restart --now` hangs up) stay ended. Sessions start 1.5 s apart. `scripts/shortcut.ps1 -Startup` adds
  the login shortcut that makes a reboot a non-event on Windows. Everything else from before
  the last sessiond that ended in the last 24h, however long ago it began, is in the rail as
  exited (the 20 newest, and any you keep in a folder whatever its age), with its repos and flags and no output. A Claude started outside Henry is not
  among them: nothing of it was kept and Henry cannot start it, so a restart would only add a dead
  row; if it is still going, its next hook takes up its old row again. Every session carries `host` (config
  `host`, default short hostname), groundwork for daemons on several machines.
- **A quiet session sleeps** (`daemon/src/sleep.ts`; `sleepAfterMinutes`, default 60, 0 never).
  A Claude process holds its memory whether anything happens in it or not. Once a Claude
  session Henry launched has had its turn over for the hour, its process is ended and the session
  stays in its row, asleep: still `running`, its screen as it was (kept in `~/.henry/asleep/`),
  Clawd with its eyes shut. Not while anything could still come of it: a compaction running,
  background work it started (however old; a dev server dies with the process), a loop, cron or
  monitor it scheduled, an open ask, something queued for it, keys typed since the turn ended or
  words in its input, or a window that had it in view or a key typed into it within the hour.
  Nor before its transcript has been read to the end: the work it left running is written only
  there, so a restarted daemon tails every running session's transcript at boot instead of
  waiting for a hook that a session parked on a long test does not send.
  Terminals never sleep. The hour is Claude Code's own: it compacts a large idle conversation by
  itself shortly before the prompt cache lapses, so a wake resumes the compacted conversation and
  pays for a cache that was going cold anyway.
- **Typing, a message or a coordinator's prompt wakes it.** A person's keys do, a terminal's own
  replies do not, and the saved screen switches the window's mouse and focus reporting off so a
  scroll or a click is not read as typing. The wake is `claude --resume` in the same row, in the
  permission mode its hooks last reported, with a "waking" line meanwhile. What was typed goes in
  1.5 s after its SessionStart (on Windows a key that lands as Claude Code starts is read twice),
  and anything queued once it is between turns. A restart or a reboot leaves it asleep; closing
  it ends it.
- **"Restart Claude" is a sleep and an immediate wake** (the rail row's right-click menu, on any
  machine's Claude session Henry started). The process ends and comes back in the same row on the
  same conversation and permission mode, so it reads new MCP tools, settings and CLAUDE.md. A turn
  in progress is cut off: you asked for it.
