# Henry — plan

Henry hosts my Claude Code sessions and shows me what is happening across repos,
branches, worktrees, and usage, so I am not in the dark. Terminal center stage,
sessions as tabs on the left, state on the right. Multiple windows may be open at
once, all attached to one daemon.

This file is what is *ahead*. How each part works today is in `docs/` (one file per area,
see `docs/README.md`); what shipped, and when, is in `changelog/` (one file per day). When
an item here is built it leaves this file, gets a line in that day's changelog, and the
area's doc is edited to say the new rule — edited, not appended to.

## Open

- **Topics, still to do** (`docs/topics.md`). A "these look related" hint on the "no topic"
  header, from a shared repo and overlapping files written, with no LLM call, so a topic nobody
  has made yet gets noticed; today only a running coordinator suggests, and only into its own
  topic.
- **Henry as an interlocutor**: the overseer given the wide tool list and a conversation thread,
  so "what did I forget", "what is most urgent" and "which session was I doing xyz in" are
  asked rather than inferred from a panel. The voice slice of this is built, thread included
  (`docs/voice.md`); topic coordinators are the terminal slice. What remains is a global one and
  the index. Needs an FTS index over event
  summaries, prompts and notes (prompts are the highest-signal text), and a cheap
  daily digest, since a day's raw events answer "what did I focus on yesterday" neither in a
  prompt nor after the retention sweep. The chat runs only when asked, so it can default on.
- **Voice, still to do**: word-level highlighting as Henry speaks (needs per-word timings,
  which no stock Kokoro ONNX export emits). Talk mode (`docs/voice.md`) with Henry itself as
  the other side: the same open microphone and pause, answered by the voice backend, which
  needs a pane for the part of an answer that is shown and the backend's output streamed so
  speech starts before the answer is finished. Talk mode on the phone, and with a session on a
  paired machine.
- **Web Push for the phone in a pocket.** Notices reach a phone only while a Henry tab is open;
  iOS shows nothing from a page at all. Background delivery is a manifest (Add to Home Screen),
  a service worker, VAPID keys and subscriptions in `~/.henry`, and the daemon POSTing to the
  push services itself — the first time it talks to the internet on its own. `notify.ts`
  already decides what to say; this is only another delivery.
- Git actions from the UI (commit, push, new worktree).
- Blocking rules (PreToolUse deny) once the observe-only picture is trusted.
- Replay of a session's history as a timeline.

## Ruled out

- **Cross-session writes on a session's own initiative.** A session leaving an advisory note
  for whoever comes next ("churning `packages/shared` for the next hour") is data and stays on
  the table. A session typing into another session's PTY, or steering it, because it decided
  to, is not: it would make the rail's attribution meaningless and put the daemon in the loop
  where the user is. Voice's `TELL:` and `OPEN:` stop at the prompt, unsent, for this reason
  (`docs/voice.md`). The one exception is a topic's coordinator sending a prompt the user told
  it to send, to a session in its own topic, labelled as the coordinator's: the user is still
  the one routing, only with one keystroke fewer.
