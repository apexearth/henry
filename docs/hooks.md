# Hooks, events and data flow

How Claude Code's hooks, status line and transcript reach the daemon, and what binds them to a session.

- **Henry never edits `~/.claude/settings.json` on its own.** `henry install`
  merges hooks + statusLine idempotently and preserves everything else.
  `henry uninstall` removes only what it added.
- **A hook's answer is context, or mail.** On `UserPromptSubmit`, for a session in a topic
  whose brief, notes or members changed since its last prompt, `/hook` replies with
  `additionalContext` and the script prints it ([topics.md](topics.md)), as it does when the
  sessions near it in your folders changed ([folders.md](folders.md)) or your notes on its folder
  did ([notes.md](notes.md)). Mail from another session
  rides the same way, on a prompt or a `PostToolUse`, and on a `Stop` it is a
  `{"decision":"block"}` whose reason is the mail, which is how Claude Code is told to carry on
  ([tools.md](tools.md)). Every other reply is `{"ok":true}`, which the scripts drop. Nothing
  Henry answers ever denies a session something it set out to do.

## Data flow

```
claude (in PTY) ──hooks──▶ henry-hook.sh ──POST /hook──▶ daemon ──▶ SQLite
                 ──status──▶ henry-statusline.sh ──POST /statusline──▶ daemon
~/.claude/projects/**.jsonl ──tail──▶ daemon (usage, tool detail, subagents)
~/code/*/.git ──watch+poll──▶ daemon (repo state, baseline diffs)
sessiond (owns PTYs) ◀──TCP 127.0.0.1, token──▶ daemon (spawn, write, attach, scrollback)
daemon ──WS──▶ every attached window (pty data, state deltas)
claude (in PTY) ──MCP /mcp?as=session──▶ daemon (henry_activity: what the other sessions hold;
                                                 henry_attention: come here, this one is timed)
daemon ◀──ws://<tailscale ip>:14712/fed, mutually authenticated──▶ peer daemon (its sessions, relayed)
phone ──http://<tailscale ip>:14714, granted token in a cookie──▶ daemon (the same UI, /api and /ws)
```

Session identity: the daemon spawns `claude` with env `HENRY_SESSION=<uuid>`. Hook
payloads carry Claude's own `session_id`; the first hook event from a PTY binds the
two. A Claude started elsewhere (an editor, a script) gets an "external" row on its first hook,
and the same row whenever it is seen again, unless you closed it. A conversation moved to Claude
Code's background host with `/bg` goes on as another Claude session while its terminal here only
shows it; its old transcript ends with a `continued-in` line naming the new one, and when the
tailer reads it the row takes the new id, so the new session's hooks land on it (and an
"external" row they made before is removed). The transcript file is `~/.claude/projects/<slug>/<session_id>.jsonl`.
