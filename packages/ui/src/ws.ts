// WebSocket client + tiny store (useSyncExternalStore). PTY traffic bypasses React state:
// Terminal components subscribe per session via subscribePty.
import { useSyncExternalStore } from "react";
import { isInactive } from "./inactive";
import { baseName } from "./platform";
import { soloSessionId } from "./popout";
import { nameHue } from "./theme";
import { folderOf, folderPath, isClaudeSession, isInside, lineage, NO_FOLDERS, subfolders, type Attention, type ClientMessage, type Flag, type FolderTree, type HenryConfig, type HenryEvent, type NotesIndex, type Notice, type PeerStatus, type RepoState, type ServerMessage, type Session, type SessionKind, type TalkSay, type Topic, type Usage } from "@henry/shared";

export type PtyMessage = Extract<ServerMessage, { type: "pty:data" | "pty:scrollback" | "pty:exit" }>;

/** How the rail buckets sessions within a machine: not at all, by working directory, by every
 * repo touched, by who owes whom a move (your move first, longest-unanswered at the top), or by
 * the topic you put them in. Machines are split first, this one then each paired peer
 * (buildGroups), except under "folder": your folders hold sessions of any machine. */
export type GroupBy = "none" | "folder" | "cwd" | "repos" | "attention" | "topic";

export interface UiState {
  connected: boolean;
  /** Increments on every (re)connect; terminals re-attach when it changes. */
  connectionId: number;
  /** True once the first full state snapshot has arrived; the layout waits for it. */
  hydrated: boolean;
  sessions: Session[];
  repos: Record<string, RepoState[]>;
  flags: Flag[];
  /** Sessions asking for you (henry_attention), oldest first. Live ones only. */
  attention: Attention[];
  /** Every connected machine's open topics (daemon/topics.ts), a peer's tagged `peer`. */
  topics: Topic[];
  /** Your folders, kept by the daemon this window is attached to. */
  folders: FolderTree;
  /** Which pages of your notes have something on them, and the lines pinned there. */
  notes: NotesIndex;
  usage: Usage;
  config: HenryConfig | null;
  /** The daemon has no user-chosen reposRoot yet; the setup modal blocks until it does. */
  firstRun: boolean;
  /** This daemon's own name; sessions without `peer` live on it. */
  host: string | null;
  /** Paired machines and how their links are doing (federation). */
  peers: PeerStatus[];
  /** Persisted, so a refresh reopens the session (or at least the repo) you were in. */
  activeSessionId: string | null;
  /** Which rail row of the active session is "here": under "by repo" a session is listed
   * once per repo, and ⌘↑/↓ must step from the row you picked, not its first echo. Not
   * persisted; unknown (null) or stale means the first row. */
  activeGroup: string | null;
  /** The session this window's talk mode is on with (VoiceStrip): your voice goes there
   * whichever session is in view, so the rail marks it. */
  talkSessionId: string | null;
  /** Goes up whenever a message between sessions is stored or changes state; the mail view refetches. */
  mailSeq: number;
  /** Rail: list exited sessions below the running ones (default: hidden). Persisted. */
  showClosed: boolean;
  /** Rail: leave out running sessions nobody has touched for a day (inactive.ts). Persisted. */
  hideInactive: boolean;
  /** The time, to the minute: what `hideInactive` measures against, so a session can go quiet
   * with nothing else happening. */
  minute: number;
  /** Rail: grouping of the session list. Persisted. */
  groupBy: GroupBy;
  /** Rail: machines folded away, by name ("" for this one). Their header stays so they can be
   * unfolded; their rows leave the list and the ⌘1..9 order. Persisted. */
  hiddenMachines: string[];
  /** Rail: folders folded shut, by id. Persisted. */
  shutFolders: string[];
  /** Rail: sessions hidden by hand, by id. Nothing is killed; the rows just leave the list and
   * the ⌘1..9 order until "show all". Persisted, pruned to sessions that still exist. */
  hiddenSessions: string[];
  /** Raw event feed (capped), for the Flags/raw-events views. */
  events: HenryEvent[];
  /** Diffs by `${sessionId}\n${repoPath}`. */
  diffs: Record<string, { diff: string; baseline: string }>;
}

let state: UiState = {
  connected: false,
  connectionId: 0,
  hydrated: false,
  sessions: [],
  repos: {},
  flags: [],
  attention: [],
  topics: [],
  folders: NO_FOLDERS,
  notes: {},
  usage: { perSession: {}, updatedAt: 0 },
  config: null,
  firstRun: false,
  host: null,
  peers: [],
  activeSessionId: soloSessionId ?? readLastActive()?.id ?? null,
  activeGroup: null,
  talkSessionId: null,
  mailSeq: 0,
  showClosed: readShowClosed(),
  hideInactive: readHideInactive(),
  minute: Date.now(),
  groupBy: readGroupBy(),
  hiddenMachines: readIds("henry.hiddenMachines"),
  shutFolders: readIds("henry.shutFolders"),
  hiddenSessions: readIds("henry.hiddenSessions"),
  events: [],
  diffs: {},
};

function readShowClosed(): boolean {
  try {
    return localStorage.getItem("henry.showClosed") === "1";
  } catch {
    return false;
  }
}

function readHideInactive(): boolean {
  try {
    return localStorage.getItem("henry.hideInactive") === "1";
  } catch {
    return false;
  }
}

function readGroupBy(): GroupBy {
  try {
    const v = localStorage.getItem("henry.groupBy");
    return v === "folder" || v === "cwd" || v === "repos" || v === "attention" || v === "topic" ? v : "none";
  } catch {
    return "none";
  }
}

function readIds(key: string): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/** The session you last looked at, with its cwd so a gone session can fall back to its repo. */
interface LastActive {
  id: string;
  cwd: string;
}

function readLastActive(): LastActive | null {
  try {
    const raw = localStorage.getItem("henry.active");
    const v = raw ? (JSON.parse(raw) as Partial<LastActive>) : null;
    return v?.id ? { id: v.id, cwd: v.cwd ?? "" } : null;
  } catch {
    return null;
  }
}

let lastActive = readLastActive();

function rememberActive(id: string | null): void {
  // A session's own window is not where you were: the main window's memory stays its own.
  if (soloSessionId) return;
  // The cwd is only known once sessions have arrived; keep the stored one until then.
  const cwd = state.sessions.find((s) => s.id === id)?.cwd ?? (id === lastActive?.id ? lastActive.cwd : "");
  if (lastActive?.id === id && lastActive.cwd === cwd) return;
  lastActive = id ? { id, cwd } : null;
  try {
    if (lastActive) localStorage.setItem("henry.active", JSON.stringify(lastActive));
    else localStorage.removeItem("henry.active");
  } catch {}
}

const listeners = new Set<() => void>();
function setState(patch: Partial<UiState>) {
  state = { ...state, ...patch };
  if (patch.activeSessionId !== undefined || patch.sessions) rememberActive(state.activeSessionId);
  for (const l of listeners) l();
}
setInterval(() => setState({ minute: Date.now() }), 60_000);
export function getState() {
  return state;
}
export function useStore<T>(selector: (s: UiState) => T): T {
  return useSyncExternalStore((l) => (listeners.add(l), () => listeners.delete(l)), () => selector(state));
}

/** `notify` frames go to whoever shows them (notify.ts), not into state: a notice is a moment, not a fact. */
const noticeListeners = new Set<(n: Notice) => void>();
export function subscribeNotices(cb: (n: Notice) => void): () => void {
  noticeListeners.add(cb);
  return () => void noticeListeners.delete(cb);
}

export function setTalkSession(sessionId: string | null): void {
  if (state.talkSessionId !== sessionId) setState({ talkSessionId: sessionId });
}

/** `talk:say` frames: a session's reply to a spoken turn, for the strip in talk mode with it. */
const talkListeners = new Set<(s: TalkSay) => void>();
export function subscribeTalk(cb: (s: TalkSay) => void): () => void {
  talkListeners.add(cb);
  return () => void talkListeners.delete(cb);
}

/** `files:changed`: a folder some files pane shows moved on disk (FilesPane, ⌘K's index). */
const filesListeners = new Set<(root: string) => void>();
export function onFilesChanged(cb: (root: string) => void): () => void {
  filesListeners.add(cb);
  return () => void filesListeners.delete(cb);
}

const ptyListeners = new Map<string, Set<(m: PtyMessage) => void>>();
export function subscribePty(sessionId: string, cb: (m: PtyMessage) => void): () => void {
  let set = ptyListeners.get(sessionId);
  if (!set) ptyListeners.set(sessionId, (set = new Set()));
  set.add(cb);
  return () => {
    set!.delete(cb);
    if (!set!.size) ptyListeners.delete(sessionId);
  };
}

let ws: WebSocket | null = null;
let backoff = 500;
/** Creates this window asked for, by requestId; the resolver gets the session:update that answers. */
const pendingCreates = new Map<string, (s: Session) => void>();

export function send(msg: ClientMessage): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
}

export function connect(): void {
  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = () => {
    backoff = 500;
    setState({ connected: true, connectionId: state.connectionId + 1 });
  };
  ws.onmessage = (e) => handle(JSON.parse(String(e.data)) as ServerMessage);
  ws.onclose = () => {
    setState({ connected: false });
    setTimeout(connect, backoff);
    backoff = Math.min(backoff * 2, 5000);
  };
  ws.onerror = () => ws?.close();
}

// Served from the daemon (a build, not the Vite dev server): reload when ui/dist changes,
// including a change that happened while the daemon was down (state carries the build too).
let uiBuild: string | undefined;
function noteUiBuild(build: string | undefined): void {
  if (!build || import.meta.env.DEV) return;
  if (uiBuild === undefined) uiBuild = build;
  else if (uiBuild !== build) location.reload();
}

function pickActive(sessions: Session[], current: string | null): string | null {
  if (soloSessionId) return soloSessionId;
  if (current && sessions.some((s) => s.id === current)) return current;
  // The remembered session is gone (killed while away, or a restart): stay in its repo if we can.
  const inRepo = lastActive?.cwd ? sessions.filter((s) => s.cwd === lastActive!.cwd) : [];
  return (
    inRepo.find((s) => s.status === "running")?.id ??
    sessions.find((s) => s.status === "running")?.id ??
    inRepo[0]?.id ??
    sessions[0]?.id ??
    null
  );
}

function handle(m: ServerMessage): void {
  switch (m.type) {
    case "state":
      noteUiBuild(m.uiBuild);
      setState({
        sessions: m.sessions,
        repos: m.repos,
        flags: m.flags,
        attention: m.attention ?? [],
        topics: m.topics ?? [],
        folders: m.folders ?? NO_FOLDERS,
        notes: m.notes ?? {},
        usage: m.usage,
        config: m.config,
        firstRun: m.firstRun,
        host: m.host ?? null,
        peers: m.peers ?? [],
        activeSessionId: pickActive(m.sessions, state.activeSessionId),
        hydrated: true,
      });
      return;
    case "pty:data":
    case "pty:scrollback":
    case "pty:exit":
      ptyListeners.get(m.sessionId)?.forEach((cb) => cb(m));
      return;
    case "session:update": {
      const sessions = state.sessions.some((s) => s.id === m.session.id)
        ? state.sessions.map((s) => (s.id === m.session.id ? m.session : s))
        : [...state.sessions, m.session].sort((a, b) => a.createdAt - b.createdAt);
      const mine = m.requestId !== undefined ? pendingCreates.get(m.requestId) : undefined;
      if (m.requestId !== undefined) pendingCreates.delete(m.requestId);
      setState({ sessions, activeSessionId: mine ? m.session.id : pickActive(sessions, state.activeSessionId) });
      mine?.(m.session);
      return;
    }
    case "event":
      setState({ events: [m.event, ...state.events].slice(0, 500) });
      return;
    case "flag":
      setState({ flags: [m.flag, ...state.flags.filter((f) => f.id !== m.flag.id)] });
      return;
    case "notify":
      noticeListeners.forEach((cb) => cb(m.notice));
      return;
    case "talk:say":
      talkListeners.forEach((cb) => cb(m.say));
      return;
    case "mail":
      setState({ mailSeq: state.mailSeq + 1 });
      return;
    case "attention:update": {
      const rest = state.attention.filter((a) => a.id !== m.attention.id);
      // A finished ask leaves the list: what is here is what is still waiting on you.
      setState({ attention: m.attention.done ? rest : [...rest, m.attention].sort((a, b) => a.ts - b.ts) });
      return;
    }
    case "repos:update":
      setState({ repos: { ...state.repos, [m.sessionId]: m.repos } });
      return;
    case "topics:update":
      setState({ topics: m.topics });
      return;
    case "folders:update":
      setState({ folders: m.folders });
      return;
    case "notes:update":
      setState({ notes: m.notes });
      if (m.page) window.dispatchEvent(new CustomEvent("henry:notes-changed"));
      return;
    case "usage:update":
      setState({ usage: m.usage });
      return;
    case "usage:session":
      setState({ usage: { ...state.usage, updatedAt: Math.max(state.usage.updatedAt, m.updatedAt), perSession: { ...state.usage.perSession, [m.sessionId]: m.usage } } });
      return;
    case "repo:diff":
      setState({ diffs: { ...state.diffs, [`${m.sessionId}\n${m.repoPath}`]: { diff: m.diff, baseline: m.baseline } } });
      return;
    case "ui:build":
      noteUiBuild(m.build);
      return;
    case "peers:update":
      setState({ peers: m.peers });
      return;
    case "files:changed":
      filesListeners.forEach((cb) => cb(m.root));
      return;
  }
}

/** The rail's order: running sessions oldest first, then (when shown) exited ones newest first.
 * The exited session you are looking at stays listed until you move on. ⌘1..9 and ⌘↑/↓ follow it. */
const byTitle = new Intl.Collator(undefined, { sensitivity: "base", numeric: true }).compare;

/** Inactive, and neither the session in view nor the one talk mode is on with. */
const setAside = (x: Session, s: UiState): boolean =>
  x.id !== s.activeSessionId && x.id !== s.talkSessionId && isInactive(x, s.attention.some((a) => a.sessionId === x.id), s.minute);

/** Exited, but you filed it: under "by folder" it stays where you put it, to resume. */
export const keepsPlace = (x: Session, s: UiState = state): boolean => s.groupBy === "folder" && x.status !== "running" && !!folderOf(s.folders, x.id);

function baseOrder(s: UiState): Session[] {
  const shown = (x: Session) => !s.hiddenSessions.includes(x.id);
  // Alphabetical by title so a session is found by name; started-at breaks ties so two
  // untitled sessions in the same repo keep a fixed order.
  const running = s.sessions
    .filter((x) => x.status === "running" && shown(x) && !(s.hideInactive && setAside(x, s)))
    .sort((a, b) => byTitle(a.title, b.title) || a.createdAt - b.createdAt);
  const closed = s.sessions
    .filter((x) => x.status !== "running" && (s.showClosed || x.id === s.activeSessionId || keepsPlace(x, s)) && shown(x))
    .sort((a, b) => (b.endedAt ?? b.createdAt) - (a.endedAt ?? a.createdAt));
  return [...running, ...closed];
}

export interface RailGroup {
  /** Unique across the rail: the machine's name (empty for this one), a newline, the bucket. */
  key: string;
  /** Empty when the rail should list the rows with no header (groupBy "none"). */
  label: string;
  title: string;
  /** Set for identity groups (a folder, a repo) and left off semantic ones. */
  hue?: number;
  /** The paired machine whose sessions these are; unset for this machine's. */
  peer?: string;
  /** Under "by topic": the topic this group is. */
  topicId?: string;
  /** Under "by folder": the folder this group is (null for "unfiled"), how deep it sits, and how
   * many sessions it holds at any depth. */
  folderId?: string | null;
  depth?: number;
  count?: number;
  /** The machine or folder is folded: one group carrying all its sessions so the header still counts
   * them, but the rail draws no rows and they are out of the ⌘1..9 order. */
  hidden?: boolean;
  sessions: Session[];
}

const NO_REPO = "\u0000no-repo";

/** Machine first, grouping second: this machine's sessions, then each peer's by name, with the
 * chosen grouping applied inside each. The rail draws a delimiter where the machine changes.
 * Under "by topic" a session in a topic is listed on the topic's machine, with the rest of the
 * topic, wherever it runs; otherwise a remote's rows never mix with local ones. */
function buildGroups(order: Session[], s: UiState): RailGroup[] {
  if (s.groupBy === "folder") return folderGroups(order, s);
  const home = (x: Session) => {
    const t = s.groupBy === "topic" ? topicOf(x, s) : undefined;
    return t ? t.peer : x.peer;
  };
  const peers = [...new Set(order.map(home).filter((p): p is string => !!p))].sort();
  const out: RailGroup[] = [];
  for (const peer of [undefined, ...peers]) {
    const mine = order.filter((x) => home(x) === peer);
    if (s.hiddenMachines.includes(machineKey(peer))) {
      out.push({ key: `${peer ?? ""}\n hidden`, label: "", title: "", peer, hidden: true, sessions: mine });
      continue;
    }
    for (const g of machineGroups(mine, s, peer)) out.push({ ...g, key: `${peer ?? ""}\n${g.key}`, peer });
  }
  return out;
}

/** How a machine is keyed in `hiddenMachines`: its peer name, or "" for this one. */
export function machineKey(peer: string | undefined): string {
  return peer ?? "";
}

function machineGroups(order: Session[], s: UiState, peer: string | undefined): RailGroup[] {
  if (s.groupBy === "none") return [{ key: "all", label: "", title: "", sessions: order }];
  const groups = new Map<string, RailGroup>();
  const add = (key: string, label: string, title: string, session: Session) => {
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { key, label, title, hue: key === NO_REPO ? undefined : nameHue(label), sessions: [] }));
    g.sessions.push(session);
  };
  if (s.groupBy === "attention") return attentionGroups(order, s);
  if (s.groupBy === "topic") return topicGroups(order, s, peer);
  for (const session of order) {
    if (s.groupBy === "cwd") {
      add(session.cwd, basename(session.cwd), session.cwd, session);
      continue;
    }
    // "repos involved": a session is listed under every repo it has touched, so a session
    // working across two repos shows up in both. One that has touched none gets its own bucket.
    const repos = s.repos[session.id] ?? [];
    if (!repos.length) add(NO_REPO, "no repo", "no repo activity seen yet", session);
    else for (const r of repos) add(r.path, r.name, r.path, session);
  }
  // Alphabetical like the rows, except the catch-all which goes last.
  return [...groups.values()].sort((a, b) => Number(a.key === NO_REPO) - Number(b.key === NO_REPO) || byTitle(a.label, b.label));
}

/** Finished (or marked unread, or a reminder came due) and you have not looked since. Only a
 * running session: an exited row restored from an old run may still carry the mark. */
export const isUnseen = (s: Session): boolean => s.status === "running" && s.unseenSince !== undefined;

/** Not your move yet: a turn is running, or it ended waiting on work it left running. */
export const busy = (s: Session): boolean => s.activity === "working" || s.activity === "background";

/** Running Claude sessions split into "asking for you" (a session that raised an ask, which
 * beats everything), "not seen yet" (oldest finish first), "your move" (sorted by how long you
 * have left them: oldest input first) and "working", then terminals, then whatever closed rows
 * are shown. A terminal you marked unread is listed with the unseen ones. */
function attentionGroups(order: Session[], s: UiState): RailGroup[] {
  const asking: Session[] = [];
  const fresh: Session[] = [];
  const yours: Session[] = [];
  const working: Session[] = [];
  const rest: Session[] = [];
  for (const x of order) {
    if (isUnseen(x) && !s.attention.some((a) => a.sessionId === x.id)) fresh.push(x);
    else if (x.status !== "running" || !isClaudeSession(x)) rest.push(x);
    else if (s.attention.some((a) => a.sessionId === x.id)) asking.push(x);
    else if (busy(x)) working.push(x);
    else yours.push(x);
  }
  fresh.sort((a, b) => a.unseenSince! - b.unseenSince!);
  yours.sort((a, b) => (a.lastInputAt ?? a.activitySince ?? a.createdAt) - (b.lastInputAt ?? b.activitySince ?? b.createdAt));
  const groups: RailGroup[] = [];
  if (asking.length) groups.push({ key: "asking", label: "asking for you", title: "these sessions asked you to come, and said why", sessions: asking });
  if (fresh.length) groups.push({ key: "unseen", label: "not seen yet", title: "finished since you last looked, marked unread, or a reminder came due; longest waiting first", sessions: fresh });
  if (yours.length) groups.push({ key: "yours", label: "your move", title: "the turn ended or Claude is asking; longest since you typed first", sessions: yours });
  if (working.length) groups.push({ key: "working", label: "working", title: "a turn is running, or Claude is waiting on work it left running", sessions: working });
  if (rest.length) groups.push({ key: "rest", label: "other", title: "terminals and closed sessions", sessions: rest });
  return groups;
}

const NO_TOPIC = "\u0000no-topic";

/** The topic a session is in, on its own machine or another one (ids are unique everywhere). */
export function topicOf(x: Session, s: UiState = state): Topic | undefined {
  return x.topicId ? s.topics.find((t) => t.id === x.topicId) : undefined;
}

/** One group per open topic on this machine (`peer`), its coordinator first, empty ones included
 * so a topic whose coordinator exited can still be opened, but not one whose members are all
 * hidden; then everything in no topic. Members on other machines are already among `order`
 * (buildGroups). */
function topicGroups(order: Session[], s: UiState, peer: string | undefined): RailGroup[] {
  const groups = new Map<string, RailGroup>();
  const group = (t: Topic) => ({ key: "topic:" + t.id, label: t.name, title: t.brief || "no brief yet", hue: nameHue(t.name), topicId: t.id, sessions: [] as Session[] });
  for (const t of s.topics.filter((x) => x.peer === peer)) groups.set(t.id, group(t));
  const rest: Session[] = [];
  for (const x of order) {
    const g = x.topicId ? groups.get(x.topicId) : undefined;
    if (g) g.sessions.push(x);
    else rest.push(x);
  }
  for (const g of groups.values()) g.sessions.sort((a, b) => Number(!!b.coordinator) - Number(!!a.coordinator));
  const tucked = new Set(s.sessions.filter((x) => hiddenByHand(x, s) || (s.hideInactive && setAside(x, s))).map((x) => x.topicId));
  const out = [...groups.values()].filter((g) => g.sessions.length || !tucked.has(g.topicId)).sort((a, b) => byTitle(a.label, b.label));
  if (rest.length) out.push({ key: NO_TOPIC, label: "no topic", title: "sessions you have not put in a topic", sessions: rest });
  return out;
}

/** Your folders as a flat list, each after the one it is in, its sessions in the order you put them;
 * then everything in none. Empty folders are listed: they are places to put things. */
function folderGroups(order: Session[], s: UiState): RailGroup[] {
  const tree = s.folders;
  const pos = (x: Session) => tree.filed[x.id]!.pos;
  const filed = order.filter((x) => folderOf(tree, x.id)).sort((a, b) => pos(a) - pos(b));
  const out: RailGroup[] = [];
  const walk = (parentId: string | undefined, depth: number) => {
    for (const f of subfolders(tree, parentId)) {
      const all = filed.filter((x) => isInside(tree, tree.filed[x.id]!.folderId, f.id));
      const hidden = s.shutFolders.includes(f.id);
      out.push({ key: "folder:" + f.id, label: f.name, title: folderPath(tree, f), hue: nameHue(f.name), folderId: f.id, depth, count: all.length, hidden, sessions: hidden ? all : all.filter((x) => tree.filed[x.id]!.folderId === f.id) });
      if (!hidden) walk(f.id, depth + 1);
    }
  };
  walk(undefined, 0);
  const rest = order.filter((x) => !folderOf(tree, x.id));
  out.push({ key: "unfiled", label: "unfiled", title: "sessions in no folder; drop one here to take it out of its folder", folderId: null, depth: 0, count: rest.length, sessions: rest });
  return out;
}

const basename = baseName;

// Memoised on its inputs: useSyncExternalStore needs the same array back until something
// changes, or React sees an ever-new snapshot and throws "maximum update depth exceeded".
let groupCache: { s: UiState; groups: RailGroup[]; flat: Session[]; rows: RailRow[] } | null = null;
function railCache(s: UiState): { groups: RailGroup[]; flat: Session[]; rows: RailRow[] } {
  const c = groupCache;
  if (
    c &&
    c.s.sessions === s.sessions &&
    c.s.showClosed === s.showClosed &&
    c.s.hideInactive === s.hideInactive &&
    (!s.hideInactive || (c.s.minute === s.minute && c.s.talkSessionId === s.talkSessionId)) &&
    c.s.activeSessionId === s.activeSessionId &&
    c.s.groupBy === s.groupBy &&
    c.s.hiddenMachines === s.hiddenMachines &&
    c.s.hiddenSessions === s.hiddenSessions &&
    c.s.folders === s.folders &&
    c.s.shutFolders === s.shutFolders &&
    c.s.repos === s.repos &&
    c.s.attention === s.attention &&
    c.s.topics === s.topics
  )
    return c;
  const groups = buildGroups(baseOrder(s), s);
  const shown = groups.filter((g) => !g.hidden);
  const flat = shown.length === 1 ? shown[0]!.sessions : shown.flatMap((g) => g.sessions);
  const rows = shown.flatMap((g) => g.sessions.map((session) => ({ group: g.key, session })));
  groupCache = { s, groups, flat, rows };
  return groupCache;
}

export function railGroups(s: UiState = state): RailGroup[] {
  return railCache(s).groups;
}

/** The rail's rows in display order. Under "repos" a session appears once per repo it touched,
 * so ⌘1..9 and ⌘↑/↓ walk exactly what is on screen. */
export function railOrder(s: UiState = state): Session[] {
  return railCache(s).flat;
}

export interface RailRow {
  group: string;
  session: Session;
}

/** Same rows, each with the group it sits in, for stepping and for telling the row you are on
 * from its echoes. */
export function railRows(s: UiState = state): RailRow[] {
  return railCache(s).rows;
}

/** Index of the row that is "here": the active session in its picked group, or its first
 * row when the group is unknown or no longer lists it. -1 with no active session. */
export function activeRowIndex(s: UiState = state): number {
  const rows = railCache(s).rows;
  const here = rows.findIndex((r) => r.session.id === s.activeSessionId && r.group === s.activeGroup);
  return here >= 0 ? here : rows.findIndex((r) => r.session.id === s.activeSessionId);
}

// ---- actions ----

export function toggleShowClosed(): void {
  const showClosed = !state.showClosed;
  try {
    localStorage.setItem("henry.showClosed", showClosed ? "1" : "0");
  } catch {}
  setState({ showClosed });
}

export function toggleHideInactive(): void {
  const hideInactive = !state.hideInactive;
  try {
    localStorage.setItem("henry.hideInactive", hideInactive ? "1" : "0");
  } catch {}
  setState({ hideInactive, minute: Date.now() });
}

/** How many rows the inactive toggle hides, or would. One hidden by hand is counted there instead. */
export function inactiveCount(s: UiState = state): number {
  return s.sessions.filter((x) => !s.hiddenSessions.includes(x.id) && setAside(x, s)).length;
}

/** Kept out of the list by a hide button. An exited one only counts where it would otherwise be
 * listed, or the "show all" line would claim rows the closed toggle is already holding back. */
const hiddenByHand = (x: Session, s: UiState): boolean =>
  s.hiddenSessions.includes(x.id) && (x.status === "running" || s.showClosed || keepsPlace(x, s));

export function hiddenCount(s: UiState = state): number {
  return s.sessions.filter((x) => hiddenByHand(x, s)).length;
}

/** Exited sessions the closed toggle lists or hides: all but those a folder keeps in view. */
export function closedCount(s: UiState = state): number {
  return s.sessions.filter((x) => x.status !== "running" && !keepsPlace(x, s)).length;
}

/** Take one session, or a whole group's worth, out of the rail. Nothing is killed or
 * disconnected: the rows leave the list, and the line above it brings them all back. */
export function hideSessions(ids: string[]): void {
  if (ids.some((id) => !state.hiddenSessions.includes(id))) writeHidden([...new Set([...state.hiddenSessions, ...ids])]);
}

export function showAllSessions(): void {
  if (state.hiddenSessions.length) writeHidden([]);
}

function writeHidden(ids: string[]): void {
  // Sessions the daemon has forgotten would otherwise pile up in storage for good.
  const hiddenSessions = ids.filter((id) => state.sessions.some((x) => x.id === id));
  try {
    localStorage.setItem("henry.hiddenSessions", JSON.stringify(hiddenSessions));
  } catch {}
  setState({ hiddenSessions });
}

/** Fold a machine's sessions away (or bring them back). Nothing is disconnected: the rows just
 * leave the rail, so a remote you are not working on stops taking up the list. */
export function toggleMachine(peer: string | undefined): void {
  const key = machineKey(peer);
  const hiddenMachines = state.hiddenMachines.includes(key) ? state.hiddenMachines.filter((k) => k !== key) : [...state.hiddenMachines, key];
  try {
    localStorage.setItem("henry.hiddenMachines", JSON.stringify(hiddenMachines));
  } catch {}
  setState({ hiddenMachines });
}

export function setGroupBy(groupBy: GroupBy): void {
  try {
    localStorage.setItem("henry.groupBy", groupBy);
  } catch {}
  setState({ groupBy });
}

/** `group` is the rail row that was picked; callers that only know the session (a terminal
 * panel getting focus) leave it, and the row falls back to the picked group if it still lists
 * the session, else the first one. */
export function setActive(sessionId: string | null, group?: string): void {
  const activeGroup = group ?? (sessionId === state.activeSessionId ? state.activeGroup : null);
  if (sessionId !== state.activeSessionId || activeGroup !== state.activeGroup) setState({ activeSessionId: sessionId, activeGroup });
}

/** Resolves with the new session once the daemon reports it (never rejects: a create that goes
 * nowhere — the peer is down, the socket dropped — simply never answers). Most callers ignore it. */
export function createSession(cwd: string, title?: string, kind: SessionKind = "claude", peer?: string, folderId?: string): Promise<Session> {
  const requestId = crypto.randomUUID();
  if (folderId) openFolder(folderId);
  return new Promise((resolve) => {
    pendingCreates.set(requestId, resolve);
    send({ type: "session:create", cwd, title: title || undefined, kind, requestId, peer, folderId });
  });
}

/** Where what comes out of a session (a duplicate, a fork, a terminal beside it) is kept. */
const besideFolder = (s: Session): string | undefined => folderOf(state.folders, s.id)?.id;

// ---- folders ----

function setShut(shutFolders: string[]): void {
  try {
    localStorage.setItem("henry.shutFolders", JSON.stringify(shutFolders));
  } catch {}
  setState({ shutFolders });
}

export function toggleFolder(id: string): void {
  setShut(state.shutFolders.includes(id) ? state.shutFolders.filter((x) => x !== id) : [...state.shutFolders, id]);
}

/** Open the folder and those it is in, so what was just put there is in view. */
function openFolder(id: string): void {
  const path = lineage(state.folders, state.folders.folders.find((f) => f.id === id)).map((f) => f.id);
  if (path.some((x) => state.shutFolders.includes(x))) setShut(state.shutFolders.filter((x) => !path.includes(x)));
}

/** Returns the new folder's id, for naming it as it appears. */
export function createFolder(name: string, parentId?: string, sessionId?: string): string {
  const id = crypto.randomUUID();
  if (parentId) openFolder(parentId);
  send({ type: "folder:create", id, name, parentId });
  if (sessionId) fileSession(sessionId, id);
  return id;
}

export function updateFolder(folderId: string, patch: { name?: string; private?: boolean; cwd?: string | null; peer?: string }): void {
  send({ type: "folder:update", folderId, ...patch });
}

export function moveFolder(folderId: string, parentId: string | null, before?: string): void {
  send({ type: "folder:move", folderId, parentId, before });
}

export function deleteFolder(folderId: string): void {
  send({ type: "folder:delete", folderId });
}

export function fileSession(sessionId: string, folderId: string | null, before?: string): void {
  send({ type: "folder:file", sessionId, folderId, before });
}

/**
 * Resolves when the session satisfies `ready`, or with false at the timeout. For typing into a
 * session Henry just opened: Claude's first hook flips `claudeActive`, which is the moment its
 * prompt exists to type into. Hooks that never reach Henry look the same as a Claude that never
 * started, so the wait has an end.
 */
export function whenSession(sessionId: string, ready: (s: Session) => boolean, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const check = () => {
      const s = state.sessions.find((x) => x.id === sessionId);
      if (s && ready(s)) done(true);
      else if (s && s.status !== "running") done(false);
    };
    const done = (ok: boolean) => {
      listeners.delete(check);
      clearTimeout(timer);
      resolve(ok);
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    listeners.add(check);
    check();
  });
}

/** Another tab of the same kind in the active session's folder, on the same machine. Nothing happens with no active tab. */
export function duplicateSession(): void {
  const s = state.sessions.find((x) => x.id === state.activeSessionId);
  if (s) createSession(s.cwd, undefined, s.kind ?? "claude", s.peer, besideFolder(s));
}

/** A terminal in the folder of the session in view, on its machine — whatever kind that session
 * is. Nothing happens with no active tab: there is no folder to open one in. */
export function terminalHere(): void {
  const s = state.sessions.find((x) => x.id === state.activeSessionId);
  if (s) createSession(s.cwd, undefined, "shell", s.peer, besideFolder(s));
}

/** A Claude session whose conversation can be copied into a new tab (forkSession). */
export function canFork(s: Session): boolean {
  return !!s.claudeSessionId && isClaudeSession(s);
}

/** A new tab that starts from a copy of this session's conversation, for a tangent; the original
 * keeps going untouched. No session, or one with no conversation yet, opens nothing. */
export function forkSession(s: Session | undefined = state.sessions.find((x) => x.id === state.activeSessionId)): void {
  if (!s || !canFork(s)) return;
  const requestId = crypto.randomUUID();
  pendingCreates.set(requestId, () => {});
  send({ type: "session:create", cwd: s.cwd, title: s.title, fork: s.id, requestId, peer: s.peer, folderId: besideFolder(s) });
}

/** An exited session with a conversation to go back to, or a terminal you keep in a folder. */
export function canResume(s: Session): boolean {
  return s.status !== "running" && s.command !== "external" && (!!s.claudeSessionId || (s.kind === "shell" && !s.peer && !!besideFolder(s)));
}

/** Bring an exited session back in its own row: its conversation, or a fresh shell. On a paired
 * machine, or for a Claude that ran inside a terminal, that is a new session in the same folder. */
export function resumeSession(s: Session): void {
  if (!canResume(s)) return;
  if (!s.peer && (s.kind !== "shell" || !s.claudeSessionId)) {
    setActive(s.id);
    return send({ type: "session:resume", sessionId: s.id });
  }
  const requestId = crypto.randomUUID();
  pendingCreates.set(requestId, () => {});
  send({ type: "session:create", cwd: s.cwd, title: s.title, resume: s.claudeSessionId, requestId, peer: s.peer, folderId: besideFolder(s) });
  killSession(s.id);
}

export function killSession(sessionId: string): void {
  // Closing an ended one lets go of its place. Only said for a paired machine's, whose daemon has
  // no say in our folders; ours sees to its own.
  const s = state.sessions.find((x) => x.id === sessionId);
  if (s?.peer && s.status !== "running" && besideFolder(s)) fileSession(s.id, null);
  send({ type: "session:kill", sessionId });
}

/** Its Claude ends and starts again on the same conversation, in the same tab and mode. */
export function restartSession(sessionId: string): void {
  send({ type: "session:restart", sessionId });
}

export function markFlagsRead(ids: string[]): void {
  if (!ids.length) return;
  send({ type: "flags:markRead", ids });
  setState({ flags: state.flags.map((f) => (ids.includes(f.id) ? { ...f, read: true } : f)) });
}

/**
 * You have seen a session's ask. It stops showing everywhere, and the session hears it — a
 * `henry_attention` call holding for you returns. Answering is the one thing looking does
 * count for: the message is right there in the chip you clicked.
 */
export function answerAttention(ids: string[]): void {
  if (!ids.length) return;
  for (const id of ids) send({ type: "attention:answered", id });
  setState({ attention: state.attention.filter((a) => !ids.includes(a.id)) });
}

/** You looked at a session, or (seen false) want it back in the unread pile. The daemon owning
 * the session keeps the mark, so every window and machine agrees. */
export function markSeen(sessionId: string, seen: boolean): void {
  send({ type: "session:seen", sessionId, seen });
}

/** Come back to this session at `at` (null cancels). Setting one also marks it seen. */
export function remindSession(sessionId: string, at: number | null): void {
  send({ type: "session:remind", sessionId, at });
}

/** The unseen rows on screen, longest waiting first: what ⌘J walks. A session listed under
 * several repos is one stop, at its first row. */
export function unseenRows(s: UiState = state): RailRow[] {
  const seen = new Set<string>();
  return railRows(s)
    .filter((r) => isUnseen(r.session) && !seen.has(r.session.id) && seen.add(r.session.id))
    .sort((a, b) => a.session.unseenSince! - b.session.unseenSince!);
}

/** The asks a session has open, oldest first. */
export function asksFor(sessionId: string, s: UiState = state): Attention[] {
  return s.attention.filter((a) => a.sessionId === sessionId);
}

// ---- topics ----

/** Made on the session's machine when there is one, else on `peer`, else here. */
export function createTopic(name: string, sessionId?: string, peer?: string): void {
  send({ type: "topic:create", name, sessionId, peer: sessionId ? undefined : peer });
}

export function joinTopic(sessionId: string, topicId: string | null): void {
  send({ type: "topic:join", sessionId, topicId });
}

export function setTopicBrief(topicId: string, brief: string): void {
  send({ type: "topic:brief", topicId, brief });
}

export function renameTopic(topicId: string, name: string): void {
  send({ type: "topic:rename", topicId, name });
}

export function answerSuggestion(topicId: string, sessionId: string, accept: boolean): void {
  send({ type: "topic:suggestion", topicId, sessionId, accept });
}

export function startCoordinator(topicId: string): void {
  send({ type: "topic:coordinator", topicId });
}

export function closeTopic(topicId: string): void {
  send({ type: "topic:close", topicId });
}

/** Coordinators' open suggestions that this session joins their topic. */
export function suggestionsFor(sessionId: string, s: UiState = state): { topic: Topic; reason: string }[] {
  return s.topics.flatMap((t) => t.suggestions.filter((x) => x.sessionId === sessionId).map((x) => ({ topic: t, reason: x.reason })));
}

export function requestDiff(sessionId: string, repoPath: string): void {
  send({ type: "repo:diff", sessionId, repoPath });
}

export const diffKey = (sessionId: string, repoPath: string) => `${sessionId}\n${repoPath}`;
