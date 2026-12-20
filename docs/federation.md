# Federation: sessions on other machines

Every machine runs the full pair (sessiond + daemon): hooks, git and transcripts are local
files, so a daemon cannot be remote. What crosses machines is a **link between daemons**,
never a window talking to a far daemon: the UI keeps its one WebSocket, and no credential
ever reaches a browser. The daemon a window is attached to dials each paired peer, mirrors
the peer's sessions into the state it already serves (tagged `peer`, with their repos,
flags, usage and topics), and relays terminal traffic, `session:create`, kill, diffs and
the `/api/*` calls those sessions need (`?peer=` or a relayed `sessionId` routes a request
to the peer's copy of the same handler). A dropped link takes its sessions out of the rail
until it is back. Two machines that both listen dial each other, so each window sees both.

- **Listening is tailnet-only by default.** `federation.listen: "tailscale"` binds the
  machine's 100.64/10 address on `federation.port` (14712) and serves nothing but `/fed`:
  no UI, no `/api`, no hooks. `"off"` never listens; an explicit address binds that
  (`0.0.0.0` works, with a warning). Loopback :14711 is unchanged. The address is
  re-resolved every 30s and on config reload, and the listener rebinds when it moves: a
  tailnet switch or re-login changes the 100.x address, and a socket bound to the old one
  stays open but unreachable. A bind that fails (the port held by another daemon on the
  machine) is retried on a doubling wait up to 10 min and logged once per reason, and
  `HENRY_NO_PUBLIC_LISTENERS` keeps a throwaway daemon off the tailnet address here as it
  does for the phone listener.
- **Identity is a per-machine Ed25519 key** in `~/.henry/federation.json` (0600), next
  to the peer list. Pairing pins the other side's key; from then on every connection is
  mutually authenticated: an X25519 ephemeral exchange, HKDF, AES-256-GCM per direction
  with strict counters (replay = out of order = drop), and both sides sign the full
  transcript (nonces, ephemeral keys, identity keys), so a swapped key fails verification
  and the wire is private even off the tailnet.
- **Pairing is a one-time code.** "Show a pairing code" (remotes menu, or `henry pair`)
  opens a ten-minute window with a 60-bit code; the joiner proves it under the shared
  secret (a passive observer learns nothing; an active one gets five online guesses, then
  the code is revoked), and the listener proves it back under its own role, so a daemon at
  a mistyped address, or a man in the middle on an open interface, cannot accept a pairing
  and get its key pinned. The joiner also advertises its own listen URL, so one pairing
  links both ways. Both sides show fingerprints to compare afterwards. Five failed
  handshakes from one address lock it out for a minute.
- **A paired machine is you.** It can attach, type, start and kill sessions, read files in
  repos there, and send a session an image (`/api/attach`, carried as base64 because a relayed
  body is otherwise JSON text), exactly what a window can. One of its sessions may also message
  one here (`/api/message`, [tools.md](tools.md)): the link stamps the request with the peer's
  name, which is how the recipient is told what machine it came from. An answer that is neither JSON nor text comes back as base64 the same way. A
  file's bytes (a 3D model, a PDF) are read in 8 MB slices, since base64 of a slice has to fit
  one 16 MB frame: the first answer carries the file's size, and the asking daemon streams the
  rest to its window a slice at a time, up to 1 GB. A peer too old to slice answers whole, up to
  10 MB.
  That read is also how a session here copies a file from a paired machine (`henry_fetch_file`,
  tools.md): the bytes come over as a read, and the write is made here.
  Pause or forget a peer from the remotes menu
  (`henry peers forget <name>`); a forgotten key is refused at the next handshake. A peer
  whose address or port changed is re-pointed in place (menu "address", `henry peers url
  <name> <host[:port]>`): the URL is just where to dial, the pinned key is the identity.
  `/api/federation/*` is never proxied and never served to a peer.
- **A peer is sent this daemon's rows; a window is sent every row it shows.** The two
  audiences want opposite halves of the same update, and a message that carries the wrong
  one is not merely thin: a window replaces its usage table wholesale, so a local-only
  `usage:update` blanks the context of every federated session until that peer speaks
  again. `broadcast` therefore merges peer rows into what goes to windows and leaves what
  goes over the link alone; `topics:update` is merged the same way. A row on its own (`usage:session`) names its session and needs
  no merging; a link stores it and passes it through. The snapshot's flags are
  capped after the merge, so a window's first frame is one cap's worth, not one per machine.
- **Trust is not transitive.** A peer sees and drives this daemon's own sessions only.
  Messages from a peer that name a session relayed from another peer, or ask to create one
  there, are dropped: reaching that machine takes its own pairing. A topic's members can span
  two machines paired both ways, and its coordinator reaches members on paired machines only
  (topics.md).
- **In the rail** a peer's sessions sit under their own delimiter (its name, coloured like a
  repo name, on a dotted rule) below this machine's, whatever the grouping; "+ new" offers
  the connected machines as a place to start the session. **The delimiter folds**: clicking it
  hides that machine's rows (the header keeps its count, so it can be unfolded) and takes them
  out of ⌘1..9 / ⌘↑↓. Folding is a view choice, persisted per browser; the link stays up and
  the sessions keep running. File peeks and ⌘K read from the machine of the
  session you are looking at.
- **A copy lands on the machine you are sitting at.** Claude Code copies its selection to
  the clipboard of the machine it runs on and also by OSC 52; the window's terminal takes
  the OSC 52 write into this machine's clipboard, so a peer session's copy pastes here. The
  write comes after the click that caused it, which WebKit (the macOS window) refuses, so there
  the page hands the text to its own daemon (`POST /api/clipboard`, only from a window on this
  machine). Only the focused window copies. Clipboard reads by OSC 52 are never answered, and
  replayed scrollback does not copy again. ⌥-drag (Shift-drag off macOS) selects in the
  terminal itself, whatever the app does with the mouse, and ⌘C / Ctrl+C copies that.
- **A link opens on the machine you are sitting at.** Claude Code opens a clicked URL with
  the browser of the machine it runs on, so the window's terminal takes the click while the
  app tracks the mouse and opens the URL itself (a new window, which the native shell hands
  to the default browser). URLs xterm soft-wrapped stay one link; OSC 8 hyperlinks open the
  same way. In a plain shell, where a click selects, a URL takes ⌘/Ctrl-click like a path.
- **Every machine's 7d window is shown, never added up.** A daemon meters the
  subscription it is signed in to and only that one, so one bar would be one machine's
  answer standing in for the rail's. `mergeUsage` therefore builds a `hosts` table — this
  machine under its own name, each connected peer under theirs — for windows only; what
  goes over a link is still this daemon's own window, so a peer names us in its own merge and
  trust stays non-transitive. The strip leads with the machine of the session you are
  looking at, the Usage tab lists them all. Sharing an account means the numbers agree,
  which is a thing you can see rather than something Henry has to assume.
