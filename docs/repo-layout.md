# Repo layout

```
henry/
  PLAN.md                    # what is ahead, and what is ruled out
  docs/                      # how each part works, one file per area (docs/README.md indexes them)
  changelog/                 # what shipped, one file per day
  package.json                 # bun workspaces
  packages/
    shared/                    # protocol + types shared by daemon and ui
      src/protocol.ts          # WS message union, REST shapes
      src/types.ts             # Session, RepoState, Flag, Usage
      src/folders.ts           # the folder tree's rules: what is inside what, how far apart, who may talk
      src/notes.ts             # a page of the user's notes, and which of its lines are pinned
      src/human.ts             # presence in whole minutes: hours, reading share, sit-downs, cadence
      src/qr.ts                # QR encoder (byte mode, ECC M, v1-6) for the phone's invite code
    daemon/
      src/index.ts             # cli: start | install | uninstall | status | sessiond status|restart
      src/server.ts            # HTTP + WS on 127.0.0.1:14711, serves ui/dist
      src/origin.ts            # refuses another site's page and a rebound Host before any routing
      src/sessions.ts          # session records, reconciliation with sessiond, attach/detach
      src/sessiond-client.ts   # finds/starts sessiond, NDJSON over loopback TCP, reconnect
      src/sessiond-cli.ts      # henry sessiond status | restart [--now]
      src/federation.ts        # peer store, tailnet listener, pairing, inbound links, state merge
      src/fed-peer.ts          # outbound link: dial, mirror a peer's sessions, relay PTY + /api
      src/fed-crypto.ts        # identity keys, handshake, AES-GCM channel, pairing codes
      src/federation-cli.ts    # henry pair | peers [forget <name>]
      src/phone.ts             # the phone listener: granted devices, one-use invites, what a phone may ask for
      src/phone-cli.ts         # henry phone [invite | forget <name>]
      src/db.ts                # bun:sqlite schema + queries (~/.henry/henry.db)
      src/hooks.ts             # POST /hook, POST /statusline ingest
      src/transcript.ts        # tail ~/.claude/projects/**/<session>.jsonl
      src/git.ts               # repo discovery, worktrees, status, ahead/behind, diff, grep
      src/attachments.ts       # images a phone sent: written under ~/.henry/attachments, swept with history
      src/files.ts             # GET /api/file (one file, capped), /api/fs/tree (a plain folder), the tree's mkdir/move/trash
      src/filewatch.ts         # working-tree watchers for the folders a files pane shows, leased
      src/prs.ts               # open PRs per checkout via `gh pr list`, cached and best-effort; the shared `gh` runner
      src/github.ts            # what `#157` means: repo issues + linked project items, a model for ties
      src/rules.ts             # ~/.henry/config.json rules → classify events
      src/mcp.ts               # POST /mcp: Henry's tools; henry_activity + henry_attention for hosted sessions
      src/transfer.ts          # henry_fetch_file: a file from a paired machine, read there, written here
      src/messages.ts          # henry_sessions, henry_message: sessions messaging each other, across machines
      src/attention.ts         # asks: a session calling for the user, with a deadline and a way to answer
      src/folders.ts           # your folders: what holds what, in what order
      src/notes.ts             # the user's notes: the files, their copies, and what sessions are shown
      src/topics.ts            # topics: membership, brief + notes, a member's prompt context, a coordinator's prompts
      src/coordinator.ts       # the coordinator's MCP tools: henry_topic, _session, _brief, _membership, _prompt
      src/activity.ts          # working | needsInput | waiting | idle, derived from hooks
      src/sleep.ts             # quiet Claude sessions put to sleep, woken when typed into or messaged
      src/engagement.ts        # my prompts + keystrokes per session: lastInputAt, prompt sparkline
      src/seen.ts              # unseen marks (cleared by looking or typing) and rail reminders
      src/human.ts             # my minutes recorded + rolled up by local day (GET /api/human, POST /api/presence)
      src/overseer.ts          # the model Henry asks itself (api | claude-cli backend)
      src/installer.ts         # settings.json merge/unmerge
      src/screen.ts            # a headless xterm per session; attach is answered with its serialised buffer
      src/typing.ts            # long input into a PTY in paced pieces, one queue per session
      src/history.ts           # GET /api/history: a Claude session's turns, read from its transcript
      src/platform.ts          # the Windows switches: default shell, .cmd spawning, PATH key, shims
      hooks/henry-hook.sh      # tiny script installed into settings.json (henry-hook.mjs on Windows)
      hooks/henry-statusline.sh  # (henry-statusline.mjs on Windows)
    sessiond/                  # henry-sessiond: owns the PTYs, outlives the daemon (Node, node-pty only)
      src/main.ts              # TCP server, spawn/attach/kill, 2MB scrollback ring, drain/shutdown
      src/protocol.ts          # wire types, PROTOCOL_VERSION; the daemon imports this file
      README.md                # why it stays boring; the protocol
    ui/
      src/App.tsx              # picks the shape (dock or phone); the dock's top bar + Layout
      src/access.ts            # is this window allowed in: spend a QR's invite, or ask who we are
      src/Qr.tsx               # a QR matrix as one SVG path
      src/PhoneMenu.tsx        # topbar "phone": the QR, and the devices holding a token
      src/mobile/Mobile.tsx    # the phone shape: one session, rails as drawer + sheet, zoom
      src/mobile/Composer.tsx  # the phone's input: the keys a phone keyboard lacks, a line box, a mic, 📎
      src/mobile/attach.ts     # a picked photo shrunk to what Claude reads, then POST /api/attach
      src/mobile/dictation.ts  # Web Speech API, for hands-free input
      src/mobile/useMobile.ts  # which shape, the terminal's font size, the keyboard-aware height
      src/mobile/Gate.tsx      # what an ungranted device sees: how to get a QR
      src/TopActivity.tsx      # the strip: sessions, dirty repos, my hours/prompts/cadence + "you"
      src/presence.ts          # this window beating "I am here" while you read (POST /api/presence)
      src/seen.ts              # telling the daemon you looked at the session in view
      src/inactive.ts          # which running sessions the rail's "N inactive" toggle hides
      src/RailFolders.tsx      # the rail's folders: header, menu, dragging
      src/Notes.tsx            # the notes modal, its key and its top-bar button
      src/notesKeys.ts         # ⌘O and Esc, and who gets the keyboard while notes are open
      src/noteStore.ts         # notes typed but not yet saved, kept until the daemon has them
      src/filing.ts            # where a dragged row or folder would land
      src/Layout.tsx           # Dockview root; wraps rail, terminals and tools as panels
      src/dock.ts              # default layout, localStorage persistence, open/focus helpers
      src/popout.ts            # sessions out in their own window, tracked across windows
      src/Solo.tsx             # a popped-out session's window: one bar and the terminal
      src/ws.ts                # client, reconnect, state store
      src/Terminal.tsx         # xterm + webgl addon
      src/PrsMenu.tsx          # topbar open-PR count + the list behind it
      src/RefCard.tsx          # the card behind `#157` in a terminal
      src/RepoPicker.tsx       # "+ new": typed picker over repos × {claude, terminal}
      src/TopicModal.tsx       # a topic up close (brief, notes, members, coordinator), and "new topic"
      src/FilePicker.tsx       # ⌘K: find a file to peek at
      src/FilesPane.tsx        # ⌘F / the Files tool: the folder tree, its filter and the search's toggles
      src/FilesRoot.tsx        # a root row of that tree: the repo card on one line, its log / PR folds and modals
      src/tree.ts              # flat paths -> a folder tree; collapsing, and a filter's ancestors
      src/match.ts             # fuzzy path matching + the glob box, shared by the tree and ⌘K
      src/FileView.tsx         # file peek (stage, with ⌘F find, edit + save) and the tree's preview
      src/Editor.tsx           # the peek's editor: CodeMirror 6 with the read view's colour classes
      src/Model.tsx            # an STL peek: three.js, turn / pan / zoom, views, edges
      src/panels/{History,Flags,Usage}.tsx
      src/panels/bound.tsx     # those three wired to the store, for both the dock and the phone's sheet
      src/history.ts           # GET /api/history + the hook that refetches a session's turns
      src/DiffView.tsx
      src/GitTree.tsx          # repo modals: shell, commit graph (tree), one commit + patch
      src/demo/                # `?demo`: WebSocket + fetch swapped for a scripted daemon (world.ts, screens.ts)
  scripts/screenshots.ts       # docs/screenshots from ?demo, via the installed Chrome
  scripts/package.ts           # the release archive for the machine it runs on
  scripts/site.ts              # site/dist: the website, with the UI's demo under demo/
  site/                        # the website's page and styles
  INSTALL.md                   # setting Henry up, for a person or their agent
  .github/workflows/           # ci, release (a tag makes a draft), site (by hand)
  docs/screenshots/            # what the README and the website show (the only non-doc thing in docs/)
```
