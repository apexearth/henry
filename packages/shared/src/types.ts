// Shared domain types. Daemon and UI both import from here; keep additive.

export type Severity = "info" | "notable" | "alarm";
export type FlagSeverity = Exclude<Severity, "info">;
export type SessionStatus = "running" | "exited";
/**
 * What a Claude session is doing right now, derived from the hook stream (see daemon/activity.ts):
 * `working` a turn is running, `needsInput` it is blocked on a permission prompt or a question,
 * `background` the turn ended but work it started is still running and will wake it, `waiting` the
 * turn ended and the next move is yours, `idle` it has been waiting a while.
 */
export type SessionActivity = "working" | "needsInput" | "background" | "waiting" | "idle";
/** What Henry launched in the PTY: Claude Code, or the user's shell. */
export type SessionKind = "claude" | "shell";

export interface Session {
  id: string;
  /** Claude Code's own session_id, bound from the first hook payload (milestone 2). */
  claudeSessionId?: string;
  cwd: string;
  title: string;
  createdAt: number;
  status: SessionStatus;
  exitCode?: number;
  /** When the process ended; orders closed sessions in the rail. */
  endedAt?: number;
  /** The session this one was forked from (session:create `fork`). */
  parentSessionId?: string;
  /** Program spawned in the PTY. Defaults to "claude"; the smoke test passes a shell. */
  command?: string;
  /** Missing on rows from before shells existed: treat as "claude" (or external). */
  kind?: SessionKind;
  /** A Claude Code process is posting hooks from this PTY right now. Shells set this when
   * `claude` is started inside them and clear it on SessionEnd. */
  claudeActive?: boolean;
  pid?: number;
  /** Short name of the machine whose daemon owns this session (config.host, default os.hostname()). */
  host?: string;
  /** Windows build of the machine hosting this PTY; absent off Windows. ConPTY older than 21376
   * wraps long lines itself and marks none of them, so a window must not reflow its own
   * scrollback (ui/Terminal.tsx). It belongs to the session, not to the window: a Mac window
   * showing a federated Windows session needs it as much as a window on that machine. */
  windowsBuild?: number;
  /** Set by the daemon you are attached to on sessions it relays from a paired machine
   * (federation): the peer's name in this daemon's peer list. Absent on local sessions. */
  peer?: string;
  /** Derived, never persisted: undefined for terminals and for Claude sessions yet to post a hook. */
  activity?: SessionActivity;
  /** When the session entered `activity`; the rail shows the time since. */
  activitySince?: number;
  /** Your side of the session (daemon/engagement.ts): when you last typed into it, prompt
   * or keystroke. Derived like `activity`; a restart recovers the last prompt only. */
  lastInputAt?: number;
  /** Timestamps of your prompts over the last PROMPT_WINDOW_MS, ascending. The rail draws
   * them as a sparkline so a session you stopped feeding reads as a flat tail. */
  prompts?: number[];
  /** A turn ended after real work (or you marked it unread, or a reminder came due) and you
   * have not looked since: when that first happened. Cleared by viewing or typing (daemon/seen.ts). Persisted. */
  unseenSince?: number;
  /** You asked to be reminded of this session then; it comes back unseen with a notice. Persisted. */
  remindAt?: number;
  /** When a window last held the session in view (to the minute). With lastInputAt it is how
   * recently you were with the session, which is what the rail's fade measures. Persisted. */
  lastSeenAt?: number;
  /** The topic this session belongs to (daemon/topics.ts), on the machine that hosts it. Persisted. */
  topicId?: string;
  /** This session is its topic's coordinator. Persisted. */
  coordinator?: boolean;
  /** Put to sleep (daemon/sleep.ts): its Claude process was ended to free memory, but the
   * session is still `running` and keeps its row, and typing into it or messaging it starts
   * Claude again on the same conversation. When it fell asleep. Persisted. */
  asleepSince?: number;
}

/** A named set of sessions working on one subject, kept by its coordinator (daemon/topics.ts).
 * It lives on one machine with its coordinator; members may run on any machine paired with that
 * one both ways, and windows anywhere see it. */
export interface Topic {
  id: string;
  name: string;
  /** Set like Session.peer on a topic relayed from a paired machine; absent on this machine's. */
  peer?: string;
  /** Goal, decisions, who owns what, what is off-limits. Written by the coordinator or by hand;
   * members get it as added context on their next prompt after it changes. */
  brief: string;
  /** Short-lived lines ("churning packages/shared for the next hour"), live ones only. */
  notes: TopicNote[];
  /** A coordinator's proposals that a session in no topic belongs here; the rail shows each as
   * a chip on that row, and nothing joins until you accept. */
  suggestions: TopicSuggestion[];
  createdAt: number;
  updatedAt: number;
}

export interface TopicNote {
  id: string;
  text: string;
  ts: number;
  expiresAt?: number;
}

export interface TopicSuggestion {
  sessionId: string;
  reason: string;
  ts: number;
}

export interface RepoState {
  path: string;
  name: string;
  branch: string;
  head: string;
  upstream?: string;
  /** Web URL of the upstream's remote (origin when the branch has none), when it is a hosted git URL. */
  remoteUrl?: string;
  ahead: number;
  behind: number;
  /** Number of dirty (modified/untracked) paths. */
  dirty: number;
  isWorktree: boolean;
  worktreeOf?: string;
  /** HEAD sha recorded when the session first touched this repo. */
  baseline?: string;
  commitsSinceBaseline: number;
  lastCommitAt?: number;
  /** Open pull requests on the GitHub remote. Absent while unknown: not a github.com remote,
   * no usable `gh`, or the first fetch has not answered yet. */
  openPrs?: number;
}

/** One open pull request, as `gh pr list` reports it. */
export interface PullRequest {
  number: number;
  title: string;
  author: string;
  draft: boolean;
  /** Head branch, so a card can tie a PR to the branch it is on. */
  branch: string;
  url: string;
  updatedAt: number;
}

/** An issue or pull request a session's output named by number (`#157`), as its card shows it. */
export interface GithubItem {
  /** owner/name on github.com. */
  repo: string;
  number: number;
  kind: "issue" | "pr";
  state: "open" | "closed" | "merged" | "draft";
  title: string;
  url: string;
  /** The first few hundred characters of the body. */
  body: string;
  labels: string[];
  assignees: string[];
  /** The project it sits on, when it is on one of the repo's projects. */
  project?: string;
  /** That project's fields that are set on it (Status, Priority, …), in the project's order. */
  fields: { name: string; value: string }[];
}

/** What `#<n>` in one session can mean (GET /api/github/ref). `items[0]` is the answer. */
export interface GithubRef {
  items: GithubItem[];
  /** How items[0] was chosen: the only match, the model reading the text around the mention,
   * or the session's own repos first because nothing better was available. */
  pick?: "only" | "model" | "guess";
  /** More than one match and no model has picked yet: ask again with `pick=1`. */
  ambiguous?: boolean;
  note?: string;
}

/** Open PRs of one checkout. `note` says why the list is empty when it is not simply "none". */
export interface RepoPrs {
  repo: string;
  name: string;
  /** owner/name on github.com. */
  slug?: string;
  prs: PullRequest[];
  note?: string;
}

export type HookEventName =
  | "PreToolUse"
  | "PostToolUse"
  | "Stop"
  | "SessionStart"
  | "UserPromptSubmit"
  | "SubagentStop"
  | "Notification"
  | "PreCompact"
  | "SessionEnd";

export type EventKind = "hook" | "git" | "statusline" | "transcript" | "system";

export interface HenryEvent {
  id: string;
  sessionId: string;
  claudeSessionId?: string;
  ts: number;
  kind: EventKind;
  hookEvent?: HookEventName | string;
  toolName?: string;
  cwd?: string;
  /** Repo path the event resolved into, if any. */
  repo?: string;
  payload: unknown;
  severity: Severity;
  /** Name of the rule that set the severity (milestone 4). */
  rule?: string;
  summary: string;
}

export interface Flag {
  id: string;
  eventId: string;
  sessionId: string;
  ts: number;
  severity: FlagSeverity;
  rule: string;
  summary: string;
  read: boolean;
}

/**
 * A session asking for the human, raised through `henry_attention` (daemon/mcp.ts). It is the
 * one thing a session may push at the user instead of leaving it in a panel, so it is bounded:
 * an ask with no deadline is a flag, and Henry already has flags.
 */
export interface Attention {
  id: string;
  /** The session that asked. Empty when Henry could not tell which one called (see mcp.ts). */
  sessionId: string;
  ts: number;
  /** One line, in the session's own words: what the user has to do. */
  message: string;
  /** When it stops being worth interrupting for; Henry drops it then. */
  deadline: number;
  /** Set once it is over. An ask with no `done` is a live one. */
  done?: "answered" | "withdrawn" | "expired";
  doneAt?: number;
  /** Set by the daemon on asks relayed from a paired machine, like Session.peer. */
  peer?: string;
}

/**
 * Something worth saying from outside the window (daemon/notify.ts): a session stopped and
 * needs the user. Decided once in the daemon so every delivery — a window's OS notification,
 * a push to a phone — says the same things. Never stored.
 */
export interface Notice {
  id: string;
  sessionId: string;
  /** A permission prompt opened, a turn ended after real work, the session asked by name, or a
   * reminder you set came due. */
  kind: "needsInput" | "waiting" | "ask" | "remind";
  /** The session's title, as the rail shows it. */
  title: string;
  body: string;
  ts: number;
  /** Set by the daemon on notices relayed from a paired machine, like Session.peer. */
  peer?: string;
  /** The same notice sent again a few seconds later, said in one line by a small model from the
   * end of the conversation (daemon/announce.ts, `voice.announce`), with that line spoken as a
   * base64 WAV when the voice could make one. */
  said?: string;
  audio?: string;
}

/** Something a session needs from you, put on your list with `henry_ask` (daemon/notes.ts): a
 * question it is waiting on, or something you must not forget. Every paired machine holds the
 * same list: the newest change to a note wins wherever it was made. */
export interface Note {
  /** Short: the session reads it out of the tool's answer and types it back to withdraw the note. */
  id: string;
  text: string;
  /** The machine of the session that wrote it; only that machine delivers an answer. */
  host: string;
  /** The session that wrote it, and its title then: the session may be on another machine, or gone. */
  sessionId?: string;
  sessionTitle?: string;
  /** The topic that session was in when it wrote the note, so the list can show one topic's. */
  topicId?: string;
  /** Choices for a question, offered as buttons; a typed answer is always allowed too. */
  options?: string[];
  /** Nothing to answer: something to keep in mind, ticked off when it no longer matters. */
  reminder?: boolean;
  /** Henry took it from the end of the session's turn, not from `henry_ask`: it closes when you
   * next type into that session, which is you answering there. */
  auto?: boolean;
  /** The end of the message a taken question came from, for what the question leaves out. */
  detail?: string;
  /** What you answered from the list. Set together with `deleted`; the session's machine types
   * it into the session when the change reaches it. */
  answer?: string;
  createdAt: number;
  /** Its place in the list, which is a queue: worked from the top, new and put-off notes join the
   * end. Absent means `createdAt`. */
  queuedAt?: number;
  /** Last edit or removal; of two copies of a note, the one changed later is the note. */
  updatedAt: number;
  /** Removed. Kept a while so a machine that was offline learns it is gone. */
  deleted?: boolean;
}

export interface RateWindow {
  /** 0..1 fraction of the limit used. */
  utilization: number;
  /** Epoch ms when the window resets. */
  resetsAt?: number;
}

export interface SessionUsage {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  costUsd: number;
  model?: string;
  /** Live context occupancy: the last main-chain API call's input + cache read + cache write. */
  contextTokens?: number;
  /** Model context window in tokens (statusline `context_window_size`); UI assumes 200k when absent. */
  contextWindow?: number;
}

/** One machine's subscription window. Each machine reports its own; they are not added up. */
export interface HostUsage {
  sevenDay?: RateWindow;
  /** When that machine's statusline last reported, 0 if never. */
  updatedAt: number;
}

export interface Usage {
  /** This daemon's own window. What travels to a peer; `hosts` is the window's view. */
  sevenDay?: RateWindow;
  /** Every machine's windows by name, this one included. Filled in for windows only
   * (federation.mergeUsage); absent on what a peer is sent. */
  hosts?: Record<string, HostUsage>;
  perSession: Record<string, SessionUsage>;
  updatedAt: number;
}

export type OverseerBackend = "auto" | "api" | "claude-cli";

/** One paired machine as this daemon sees it (federation). */
export interface PeerStatus {
  name: string;
  /** SHA-256 of the peer's identity key, hex, grouped; compare across machines after pairing. */
  fingerprint: string;
  /** ws://host:port/fed we dial; absent for a peer that only dials us. */
  url?: string;
  /** Our outbound link: "off" when there is no url or the peer is disabled. */
  link: "connected" | "connecting" | "offline" | "off";
  /** The peer is currently dialed in to us (it sees our sessions). */
  inbound: boolean;
  enabled: boolean;
  pairedAt: number;
  lastSeenAt?: number;
  /** Sessions currently relayed from this peer. */
  sessions: number;
  error?: string;
}

/** A phone or tablet that has been granted access to this daemon (daemon/phone.ts). */
export interface PhoneDevice {
  id: string;
  /** Whatever the device called itself when it claimed its invite. */
  name: string;
  grantedAt: number;
  lastSeenAt?: number;
}

/** GET /api/phone/status: how a phone reaches this daemon, and which ones may. */
export interface PhoneStatus {
  /** Where the phone listener is bound, once it is up. `secure` is whether it is serving TLS,
   * which decides whether a phone on it has a microphone at all (see phone.tls). */
  listening?: { address: string; port: number; secure: boolean; certName?: string };
  /** Why it is not up (config off, no tailnet address, bind failed). */
  listenError?: string;
  /** What a granted phone opens. With TLS this is the certificate's name rather than an
   * address, since an address would not match the certificate. */
  url?: string;
  /** An open invite: the one-time code, when it expires, and the url to put in the QR. */
  invite?: { code: string; expiresAt: number; url: string };
  devices: PhoneDevice[];
}

/** GET /api/phone/me: whether this window had to be granted access at all (only the phone
 * listener asks for a token), and which device it is if so. */
export interface PhoneIdentity {
  required: boolean;
  device?: PhoneDevice;
}

/** GET /api/federation/status. */
export interface FederationStatus {
  name: string;
  fingerprint: string;
  /** Where inbound peers reach us, once the listener is up. */
  listening?: { address: string; port: number };
  /** Why the listener is not up (config off, no tailnet address, bind failed). */
  listenError?: string;
  /** An active pairing window: a one-time code another machine can use to pair with us. */
  pairing?: { code: string; expiresAt: number };
  peers: PeerStatus[];
}

export interface HenryConfig {
  port: number;
  /** Name stamped on sessions this daemon creates; default: short os.hostname(). */
  host?: string;
  /** Absolute after load (config.ts expands "~"). */
  reposRoot: string;
  /** Absolute after load. */
  defaultRepo: string;
  /** Days of events, flags and usage snapshots to keep; 0 keeps everything. */
  retentionDays: number;
  /** Start again the sessions that went down with the machine or sessiond (restore.ts). Default on. */
  restoreSessions?: boolean;
  /** A Claude session whose turn has been over this many minutes, with nothing open, is put to
   * sleep (sleep.ts); 0 never sleeps one. Default 60. */
  sleepAfterMinutes?: number;
  /** The model Henry asks on its own behalf (voice answers, spoken notices, PR summaries). */
  overseer: {
    backend: OverseerBackend;
    model: string;
    /** Optional; ANTHROPIC_API_KEY in the environment takes precedence. */
    apiKey?: string;
  };
  /** Henry's own MCP server (mcp.ts), which lets a session see what its neighbours are doing. */
  mcp: {
    /** Serve `POST /mcp` at all. Off means the endpoint 404s and sessions get no Henry tools. */
    enabled: boolean;
    /** List the server in `launch-settings.json`, so sessions Henry launches carry the one
     * session-facing tool. A tool definition costs context on every request of every session,
     * so this is the switch for "I want Henry quiet in my sessions". */
    sessions: boolean;
  };
  /** Sessions on other machines (federation.ts). The daemon dials paired peers and relays
   * their sessions; `listen` is where other machines reach this one. */
  federation: {
    /** "tailscale" binds the Tailscale (CGNAT 100.64/10) address only; "off" never listens; an
     * explicit address binds that (0.0.0.0 is accepted with a warning). Default "tailscale". */
    listen: "tailscale" | "off" | string;
    port: number;
  };
  /** Henry on a phone (daemon/phone.ts): a second listener serving the same UI to devices that
   * have been granted access by scanning a QR. Same `listen` vocabulary as federation. */
  phone: {
    listen: "tailscale" | "off" | string;
    port: number;
    /**
     * Serve the phone UI over HTTPS. Without it a browser treats the page as an insecure
     * origin, and an insecure origin has no microphone: `navigator.mediaDevices` is not
     * defined at all, so voice on a phone is not a feature that can be written — only a
     * certificate makes it possible.
     *
     * On a tailnet the certificate is free and real (no warnings, nothing to install on the
     * phone): `tailscale cert <machine>.<tailnet>.ts.net` writes the pair, and these are the
     * two files it wrote. Paths may use "~". The listener falls back to HTTP, loudly, if they
     * cannot be read, because an unreachable phone is worse than an insecure one.
     */
    tls?: { cert: string; key: string };
  };
  /** The files pane. Its roots are the active session's repos, automatically; `roots` is what
   * the user pinned on top of those — folders worth reading that no session has touched.
   * Config, not localStorage: a pinned folder is a preference, and follows you between windows. */
  files: {
    /** Absolute after load (config.ts expands "~"). */
    roots: string[];
  };
  /** Talking to Henry (daemon/voice.ts). Push-to-talk in the Voice panel: the browser records,
   * the daemon transcribes, answers from the same context the overseer sees, and speaks back. */
  voice: {
    /** Serve `/api/voice/*` at all. Off means the panel says so and nothing listens. */
    enabled: boolean;
    /** whisper.cpp binary, on PATH or absolute: `brew install whisper-cpp` on macOS, `whisper-cli.exe`
     * from the project's whisper-bin-x64.zip on Windows. */
    stt: string;
    /** ggml model for `stt`. Absent means voice input is off even when `enabled`. */
    sttModel?: string;
    /** Silero VAD model for `stt` (ggml-silero-*.bin). Set, whisper hears only the stretches of
     * a clip with speech in them, so background noise is not decoded into "Thanks for watching". */
    vadModel?: string;
    /** A command that reads text on stdin and writes a WAV to stdout. Absent uses the platform
     * voice (`say` on macOS, SAPI on Windows), which needs no install and sounds like it. */
    tts?: string;
    /** The same voice as a command that stays running while talk mode is on, so a reply does not
     * wait for a model to load (daemon/voice-warm.ts): a line of `{"text": "..."}` on stdin, a
     * line of base64 WAV on stdout. Absent, or failing, every answer goes through `tts`. */
    ttsServe?: string;
    /** Voice name for the platform speaker; ignored when `tts` is set. */
    ttsVoice?: string;
    /** Words you say that whisper has no way to guess — product names, tools, jargon
     * ("subsquid", "sessiond"). They go first in the bias and are never dropped, and a
     * transcript that spells one differently ("sub-squid") is put back to this spelling. */
    vocabulary?: string[];
    /** When a session finishes or needs you, a small model reads the end of its conversation and
     * Henry says in one line what it did or what it wants (daemon/announce.ts). Needs only the
     * overseer's backend and the speaker, not `enabled`. */
    announce?: boolean;
    /** The model for `announce`: small and fast, since it runs on every finished turn. */
    announceModel?: string;
  };
  /** What `#157` in a session's output points at (daemon/github.ts). */
  github: {
    /** Per GitHub repo ("owner/name"): the projects ("owner/number") whose items its sessions
     * name by number, besides the repo's own issues and PRs. Henry writes an entry the first
     * time a session works in a repo, from the projects the repo is linked to; an entry that is
     * already here is never rewritten, so an edit (or `[]`) sticks. */
    repos: Record<string, { projects: string[] }>;
    /** Picks which item a number means when several repos have one, from the text around it. */
    pickModel: string;
  };
  rules: {
    protectedBranches: string[];
    alarm: string[];
    notable: string[];
    crossRepoWrite: Severity;
    commitOnProtected: Severity;
    /** Severity for `git push` to a protected branch without --force (milestone 4). Default "notable". */
    pushToProtected?: Severity;
    /** SubagentStop events per session per 10 minutes before "subagent-storm" fires (milestone 4). Default 8. */
    maxSubagentsPer10m?: number;
    /** Per-repo overrides keyed by repo path ("~/code/off-chain"), applied on top of the keys
     * above for sessions whose home repo is that path (worktrees count). A key that is set
     * replaces the global value, so `notable: []` mutes the list rather than appending to it. */
    repos?: Record<string, RepoRuleOverrides>;
  };
}

export type RepoRuleOverrides = Partial<Omit<HenryConfig["rules"], "repos">>;

export const DEFAULT_CONFIG: HenryConfig = {
  port: 14711,
  reposRoot: "~/code",
  defaultRepo: "~/code",
  retentionDays: 30,
  overseer: { backend: "auto", model: "claude-opus-5" },
  mcp: { enabled: true, sessions: true },
  federation: { listen: "tailscale", port: 14712 },
  phone: { listen: "tailscale", port: 14714 },
  files: { roots: [] },
  voice: { enabled: false, stt: "whisper-cli" },
  github: { repos: {}, pickModel: "claude-haiku-5-5" },
  rules: {
    protectedBranches: ["main", "master"],
    alarm: ["git push --force", "git push -f", "git reset --hard", "rm -rf", "git branch -D", "git checkout -- ."],
    notable: ["git push", "git rebase", "git merge", "git checkout", "git switch", "git worktree", "git stash", "gh pr"],
    crossRepoWrite: "notable",
    commitOnProtected: "alarm",
    pushToProtected: "notable",
    maxSubagentsPer10m: 8,
  },
};

/** True when the rail should present this session as Claude Code (vs a plain terminal). */
export function isClaudeSession(s: Pick<Session, "kind" | "command" | "claudeActive">): boolean {
  // Rows from before `kind` existed: judge by the command (the smoke test's /bin/sh is a shell).
  const kind = s.kind ?? (s.command && s.command !== "external" && !/(^|[\\/])claude(\.(exe|cmd|bat))?$/i.test(s.command) ? "shell" : "claude");
  return kind === "shell" ? !!s.claudeActive : true;
}

/** One row of the new-tab repo picker (GET /api/repos). */
export interface RepoPickerEntry {
  path: string;
  name: string;
  isWorktree: boolean;
  worktreeOf?: string;
  /** A plain directory under reposRoot with no .git (scratch space); absent for repos. */
  folder?: true;
}

/** One file, read for a peek (GET /api/file). `content` is text, capped; see `truncated`. */
export interface FilePeek {
  /** Absolute, realpath'd. */
  path: string;
  /** Working-tree root and path within it, when the file sits in a known repo. */
  repoPath?: string;
  rel?: string;
  size: number;
  /** Modification time (ms). A save hands it back so a file changed since it was read is not overwritten. */
  mtime: number;
  truncated: boolean;
  binary: boolean;
  /** Set when the bytes are a picture (by signature, or `.svg`): its MIME type, and `content`
   * is the whole file base64-encoded rather than text. Empty with `truncated` when it is over
   * the image cap. Base64 in the JSON, not a bytes endpoint, so a relayed session's images
   * travel the same path as its text. */
  image?: string;
  /** The bytes start `%PDF-`. `content` is empty: a PDF is shown from `/raw`, never carried. */
  pdf?: boolean;
  content: string;
}

/** A file changed since the session's baseline (working tree vs baseline; `?` = untracked). */
export interface ChangedFile {
  /** Relative to the repo root. */
  path: string;
  /** Vs HEAD when the file is uncommitted, so it reads like `git status`; vs the baseline otherwise. */
  status: "M" | "A" | "D" | "R" | "?";
  from?: string;
  /** Clean vs HEAD: the session changed it and committed it. */
  committed?: true;
  /** Working-tree mtime, ms; absent for deleted files. */
  mtime?: number;
}

/** GET /api/session/writes: files the session's Write/Edit calls wrote, newest write first. */
export interface SessionWrites {
  sessionId: string;
  /** Your last prompt to the session, ms. A file written at or after it is that prompt's. */
  promptAt?: number;
  files: {
    /** Absolute. */
    path: string;
    /** Its latest write, ms. */
    at: number;
    /** The checkout it is in, and its path there with forward slashes. */
    repo?: string;
    rel?: string;
  }[];
}

/** GET /api/session/files: every repo the session touched (plus the one its cwd is in). */
export interface SessionFiles {
  sessionId: string;
  repos: {
    path: string;
    name: string;
    baseline: string;
    files: ChangedFile[];
    /** Last time the session's hooks named a path in it, ms. */
    touchedAt?: number;
    /** Not touched lately, or hidden since it was: the tree lists it only on request. */
    earlier?: true;
    /** The session's cwd is in it: always listed, never hidden. */
    here?: true;
  }[];
}

/** GET /api/repo/files?ignored=1: the tree's listing. Without `ignored=1` it is a bare string[]. */
export interface RepoFiles {
  /** The checkout's root as the daemon names it, which is what `files:changed` carries. */
  root: string;
  /** Tracked and untracked, relative, forward slashes. */
  files: string[];
  /** What .gitignore hides: files, and folders ending in "/" standing for everything in them. */
  ignored: string[];
  /** Folders with nothing in them (git lists none; an IDE shows them), relative, no "/". */
  empty?: string[];
}

/** GET /api/fs/list?path=: one folder's entries, by name, for opening a git-ignored folder. */
export interface DirListing {
  dirs: string[];
  files: string[];
}

/** GET /api/file/diff: one file, working tree vs the session baseline (unified diff, may be empty). */
export interface FileDiff {
  baseline: string;
  diff: string;
}

/** One `git grep` hit, for the explorer's text mode. */
export interface GrepHit {
  /** Absolute path of the repo the hit is in. */
  repo: string;
  /** Relative to the repo root. */
  rel: string;
  line: number;
  /** 1-based column of the match within `text`. */
  col: number;
  /** The matching line, cut to a window around the match when it is very long. */
  text: string;
}

/** How a text search is matched. All default off, which is the literal smart-case search
 *  Henry has always done, so a caller that passes nothing gets the old behaviour exactly. */
export interface GrepOptions {
  /** Match case exactly, instead of smart case (case-insensitive while the query is lowercase). */
  caseSensitive?: boolean;
  /** Treat the query as a POSIX extended regex rather than a literal string. */
  regex?: boolean;
  /** Only match whole words. */
  word?: boolean;
  /** Comma-separated globs limiting which files are searched; a `!` prefix excludes. */
  glob?: string;
}

/** GET /api/repo/grep?q=[&repo=…][&case=][&regex=][&word=][&glob=]: text search of the given
 *  repos (repeat `repo=`), or of every repo under the repos root when none is named. */
export interface GrepResult {
  hits: GrepHit[];
  /** Some hits were dropped: the per-search cap or the output cap was reached. */
  truncated: boolean;
  /** The search could not run — an invalid regex, in practice. Hits will be empty.
   *  Reported rather than thrown so a half-typed pattern reads as "bad regex", not "no matches". */
  error?: string;
}

/** GET /api/fs/tree?path=: a plain directory walked for the files pane, for roots that are not
 *  git repos (a repo uses /api/repo/files, which gets .gitignore for free). */
export interface DirIndex {
  /** Absolute, realpath'd root that was walked. */
  path: string;
  /** Paths relative to `path`, forward slashes, files only. */
  files: string[];
  /** The walk hit its entry or byte cap and stopped: `files` is not the whole tree. */
  truncated: boolean;
}

/** One piece of a turn. Prose, a tool Claude called, or what the tool answered. */
export interface HistoryBlock {
  kind: "text" | "thinking" | "tool" | "result";
  text: string;
  /** kind "tool": the tool's name. */
  name?: string;
  /** The text was cut to keep a page readable. */
  clipped?: boolean;
}

/** One message in the conversation, in the order the transcript wrote it. */
export interface HistoryTurn {
  /** The transcript line's uuid: stable across refetches, so React keys and scroll anchors hold. */
  uuid: string;
  at: number;
  role: "user" | "assistant";
  /** Written by a subagent, not the main chain. Folded away unless asked for. */
  sidechain?: boolean;
  model?: string;
  blocks: HistoryBlock[];
}

/** GET /api/history?sessionId=[&limit=]: the conversation behind a Claude session. */
export interface History {
  sessionId: string;
  turns: HistoryTurn[];
  /** False when older turns were left unread above the window. */
  complete: boolean;
  /** No transcript to read: not a Claude session, or it has not written one yet. */
  reason?: string;
}

/** What Henry does with the window after answering. The panel performs it; the daemon only says
 * which session, because only the UI knows what is on screen. */
export type VoiceAction =
  /** Bring that session forward. */
  | { kind: "switch"; sessionId: string; title: string }
  /** Put `text` in that session's prompt. Never submitted — the user presses Enter, which is
   * what keeps a relayed message something a person sent. `title` is the session's at the time,
   * for the panel to show without another lookup. */
  | { kind: "type"; sessionId: string; title: string; text: string }
  /** Start a Claude session in `cwd` (on `peer` when set), titled after the repo. `text`, when
   * present, is typed into its prompt once Claude is up, unsent, like a relay. */
  | { kind: "open"; cwd: string; title: string; peer?: string; text?: string };

/**
 * GET /api/voice/context: what one daemon knows about its own sessions, in the shape voice.ts
 * assembles a prompt from. A daemon answers it for itself and asks each paired daemon for
 * theirs, so a question asked here is answered about every machine. Text rather than rows:
 * the owner has the events and transcript, and the model reads prose anyway.
 */
export interface VoiceContextSlice {
  /** Running sessions, most recently active first, capped. `detail` is the per-session block
   * (summary, latest entries, flags, repos); `activity` the last few event lines. */
  sessions: { id: string; lastEventAt: number; detail: string; activity: string }[];
  /** The actual conversation tail of `sessions[0]`, if it has one. */
  tail?: { sessionId: string; text: string };
  /** Names of the repos (and plain folders) a new session can be opened in. */
  repos: { name: string; path: string }[];
}

/** One word whisper is told to expect, and why it is on the list. */
export interface VocabTerm {
  term: string;
  /** "you": `voice.vocabulary` in config.json. "said": a name from the conversation itself.
   * The rest are read off what is open. */
  source: "you" | "said" | "session" | "repo" | "branch" | "file";
}

/** GET /api/voice/vocabulary: what the ear has been primed with, so it is inspectable rather
 * than a black box. `dropped` is what did not fit in whisper's prompt budget. */
export interface VoiceVocabulary {
  prompt: string;
  used: VocabTerm[];
  dropped: VocabTerm[];
}

/** The spoken half of a push-to-talk exchange (POST /api/voice/answer). The question itself came
 * back from /api/voice/transcribe a moment earlier, so it is not repeated here. */
export interface VoiceReply {
  /** What Henry says. Written to be heard: a few sentences, no markup. */
  text: string;
  action?: VoiceAction;
  /** WAV bytes, base64. Absent when speech failed; the panel still shows `text`. */
  audio?: string;
  /** Why there is no audio, or no answer at all. */
  reason?: string;
}

/** A message from one session to another (daemon/mail.ts). It is kept until the recipient has
 * been given it; `waiting` is the only state Henry still owes anything to. */
export interface Mail {
  id: string;
  ts: number;
  from: string;
  fromTitle: string;
  /** Set when the sender runs on a paired machine. */
  fromMachine?: string;
  to: string;
  toTitle: string;
  /** Set when the recipient runs on a paired machine: this row is the sender's copy. */
  toMachine?: string;
  text: string;
  /** `handed`: the recipient's machine has it. `delivered`: the recipient was given it. */
  state: "waiting" | "handed" | "delivered" | "failed";
  /** When it left `waiting`. */
  doneAt?: number;
  /** How it was delivered, or why it was not. */
  note?: string;
  /** Henry telling a sender its message was not delivered, not something a session wrote. */
  notice?: boolean;
}

/** One piece of a session's reply read aloud in talk mode (daemon/talk.ts). A reply arrives as a
 * run of these under one `turn`, in `seq` order, so the voice starts on the first sentence. */
export interface TalkSay {
  sessionId: string;
  turn: string;
  seq: number;
  /** The reply's last piece. Its text is empty when there was nothing to say. */
  last: boolean;
  text: string;
  /** WAV bytes, base64. Absent when speech failed; the window shows `text`. */
  audio?: string;
  /** The reply goes on past what is spoken: a table, code, detail to read in the terminal. */
  more?: boolean;
}
