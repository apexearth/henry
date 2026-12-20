// HTTP + WS on 127.0.0.1:<port>. Serves packages/ui/dist, /api/*, /hook, /statusline, /ws.
// Later milestones: import { broadcast } from "./server" to push ServerMessages to every window.
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import type { ServerWebSocket } from "bun";
import type { ClientMessage, HenryConfig, PresenceBeat, PresenceSource, ServerMessage, StateSnapshot, Usage } from "@henry/shared";
import { SOURCES } from "@henry/shared";
import * as activity from "./activity";
import * as attention from "./attention";
import { MAX_ATTACHMENT_BYTES, imageExt, pruneAttachments, saveAttachment } from "./attachments";
import { boundPort, config, expandHome, isFirstRun, onConfigReload, setConfig, setReposRoot, writePortFile } from "./config";
import * as db from "./db";
import * as diag from "./diag";
import * as engagement from "./engagement";
import * as federation from "./federation";
import type { Client } from "./federation";
import { RELAYED_SLICE_BYTES, type FedState, type PeerLink } from "./fed-peer";
import * as git from "./git";
import * as github from "./github";
import * as files from "./files";
import * as folders from "./folders";
import * as notes from "./notes";
import * as filewatch from "./filewatch";
import { readHistory } from "./history";
import { backfillPresence, humanStats, notePresence } from "./human";
import * as hooks from "./hooks";
import * as mcp from "./mcp";
import * as mail from "./mail";
import * as messages from "./messages";
import * as notify from "./notify";
import * as announce from "./announce";
import * as phone from "./phone";
import { clipboardSpec, revealSpec } from "./platform";
import * as seen from "./seen";
import { refusal } from "./origin";
import { localHost, sessions } from "./sessions";
import * as sleep from "./sleep";
import * as talk from "./talk";
import * as coordinator from "./coordinator";
import * as restore from "./restore";
import * as topics from "./topics";
import * as transcript from "./transcript";
import * as voice from "./voice";
import { cool, warmUp } from "./voice-warm";
import { sessionWrites } from "./written";

const uiDist = join(import.meta.dir, "../../ui/dist");
const ALL = "all";
const topic = (sessionId: string) => `session:${sessionId}`;

/** Who is asking for /api/*: this machine (a window, or a local process), a paired daemon
 * relaying for one of its windows, or a phone on the phone listener. */
export type ApiOrigin = "local" | "peer" | "phone";

interface WsData {
  client: Client;
}

type Ws = ServerWebSocket<WsData>;

type HenryServer = ReturnType<typeof Bun.serve<WsData>>;

/** Bun closes a connection after 10 s without a byte, and a request still waiting on its
 * handler counts. Whisper on a busy machine, or an answer's model, outlasts that, and the clip
 * was lost to a dropped socket. Voice requests wait for as long as their own timeouts allow. */
function unhurried(req: Request, pathname: string, srv: HenryServer): void {
  if (pathname.startsWith("/api/voice/")) srv.timeout(req, 0);
}

let server: HenryServer | undefined;
/** The phone listener, when phone.ts has one up. Windows attach here too, so it takes the
 * same broadcasts as the loopback server (see toWindows). */
let phoneServer: HenryServer | undefined;

/** Opens another listener with the running server's handlers; set once startServer has them. */
let openAlias: ((port: number) => HenryServer) | undefined;
const aliasServers = new Map<number, HenryServer>();

/**
 * Keep answering on the ports live sessions were launched against.
 *
 * A hook re-reads `<henry home>/port` on every call, so it follows the daemon wherever it
 * moves. An MCP client cannot: installer.ts bakes the port into launch-mcp.json, Claude Code
 * reads that once at session start, and a running process has no way to re-resolve the url.
 * So the daemon goes to the session instead — one extra loopback listener per port its live
 * sessions still name, closed as soon as the last of them exits.
 *
 * Best-effort on purpose. A port some other program has taken is logged and skipped, which
 * leaves that one session as stranded as it would have been anyway; it must never take the
 * daemon's boot down with it.
 */
function syncAliasListeners(): void {
  if (!openAlias) return;
  const wanted = new Set(db.livePorts().filter((p) => p !== boundPort()));
  for (const [port, alias] of aliasServers) {
    if (wanted.has(port)) continue;
    alias.stop(true);
    aliasServers.delete(port);
    console.log(`[henry] closed :${port}; no live session names it now`);
  }
  for (const port of wanted) {
    if (aliasServers.has(port)) continue;
    try {
      aliasServers.set(port, openAlias(port));
      console.log(`[henry] also answering on :${port}, for sessions launched against it`);
    } catch (e) {
      console.error(`[henry] could not re-open :${port}: ${(e as Error).message}`);
    }
  }
}

/** Send to every connected window, and on to the peers dialed in to us (local state only). */
export function broadcast(msg: ServerMessage): void {
  // A usage:update raised here carries this daemon's rows only, which is exactly what a peer
  // wants and not what a window wants: a window's table covers every session in its rail, so
  // replacing it with the local half blanks the context of every federated session until the
  // next update from that peer. Windows get the merged usage; peers get ours.
  // The topic list is the same: a window holds every machine's, a peer is sent ours.
  toWindows(
    msg.type === "usage:update" ? { type: "usage:update", usage: federation.mergeUsage(msg.usage) }
    : msg.type === "topics:update" ? { type: "topics:update", topics: federation.mergeTopics(msg.topics) }
    : msg,
  );
  federation.fanout(msg);
}

/** Windows only: what a peer relayed to us must not fan back out. */
export function toWindows(msg: ServerMessage): void {
  publish(ALL, msg);
}

/** Both listeners a window can be attached to: loopback, and the phone one when it is up. */
function publish(to: string, msg: ServerMessage): void {
  const frame = JSON.stringify(msg);
  server?.publish(to, frame);
  phoneServer?.publish(to, frame);
}

/** Windows attached right now, phones included. A session asking for the user is told when
 * there are none. */
export function windowCount(): number {
  return (server?.subscriberCount(ALL) ?? 0) + (phoneServer?.subscriberCount(ALL) ?? 0);
}

/** Send to windows (and peers) attached to one session (PTY traffic only). */
function publishSession(sessionId: string, msg: ServerMessage): void {
  publish(topic(sessionId), msg);
  federation.publishInbound(sessionId, msg);
}

/** A window as a Client: JSON frames, pub/sub topics per session. */
function windowClient(ws: Ws): Client {
  return {
    attached: new Set<string>(),
    fromPeer: false,
    get open() {
      return ws.readyState === 1;
    },
    send: (msg) => ws.send(JSON.stringify(msg)),
    subscribe: (id) => ws.subscribe(topic(id)),
    unsubscribe: (id) => ws.unsubscribe(topic(id)),
  };
}

/** Everything in the window's snapshot: this daemon's sessions plus each connected peer's. */
export function buildState(): StateSnapshot {
  return federation.merge(localState());
}

/** What a link has for the windows. A whole state is a machine coming or going: one that came may
 * have restarted, and needs our notes for its sessions again. */
function fromLink(msg: ServerMessage): void {
  toWindows(msg);
  if (msg.type === "state") notes.push(true);
}

/** What a peer is shown: our sessions, repos, flags, usage, topics. Never the config (keys). */
function peerState(): FedState {
  const { config: _config, uiBuild: _build, firstRun: _first, folders: _folders, notes: _notes, ...rest } = localState();
  // A much older daemon reads `playbook` without a guard and drops the link when it is
  // missing; an empty one keeps a not-yet-updated machine linked.
  const compat: FedState & { playbook: [] } = { ...rest, playbook: [] };
  return compat;
}

function localState(): StateSnapshot {
  const snapshot = db.latestUsageSnapshot<Usage>();
  const usage: Usage = snapshot?.json ?? { perSession: {}, updatedAt: 0 };
  usage.perSession = db.listSessionUsage();
  return {
    sessions: sessions.list(),
    repos: git.getAllSessionRepos(),
    flags: db.listFlags({ limit: federation.STATE_FLAGS }),
    attention: attention.open(),
    topics: topics.list(),
    folders: folders.tree(),
    notes: notes.index(),
    usage,
    config,
    firstRun: isFirstRun(),
    uiBuild,
  };
}

// The Vite dev server (:14713) has HMR; windows on the daemon's own port see ui/dist, which
// only changes on `bun run build`. Poll its index.html and tell every window to reload, so
// a build is enough and nobody has to remember to refresh. Polling, not fs.watch: dist may
// not exist yet, and vite empties and recreates it.
let uiBuild: string | undefined = readUiBuild();
function readUiBuild(): string | undefined {
  try {
    return String(Math.floor(statSync(join(uiDist, "index.html")).mtimeMs));
  } catch {
    return undefined;
  }
}
// Retention: history and attached images older than config.retentionDays go at startup and
// every 6h after. The interval reads the config at fire time, so changing the setting takes
// effect at the next sweep without a restart.
const SWEEP_MS = 6 * 60 * 60_000;
let sweepTimer: ReturnType<typeof setInterval> | undefined;
function sweepHistory(): void {
  try {
    const images = pruneAttachments(config.retentionDays);
    if (images) console.log(`[henry] removed ${images} attached images older than ${config.retentionDays}d`);
    const c = db.pruneHistory(config.retentionDays);
    if (c && c.events + c.flags + c.snapshots + c.presence) {
      console.log(`[henry] pruned history older than ${config.retentionDays}d: ${c.events} events, ${c.flags} flags, ${c.snapshots} usage snapshots, ${c.presence} presence minutes`);
      broadcast({ type: "state", ...buildState() });
    }
  } catch (e) {
    console.error("[henry] retention sweep failed:", e);
  }
}
function startRetention(): void {
  sweepHistory();
  sweepTimer = setInterval(sweepHistory, SWEEP_MS);
  sweepTimer.unref();
}

let uiBuildTimer: ReturnType<typeof setInterval> | undefined;
function watchUiBuild(): void {
  uiBuildTimer = setInterval(() => {
    const build = readUiBuild();
    if (!build || build === uiBuild) return;
    uiBuild = build;
    broadcast({ type: "ui:build", build });
  }, 1500);
}

sessions.on("data", (id, data) => publishSession(id, { type: "pty:data", sessionId: id, data }));
sessions.on("exit", (id, exitCode) => {
  publishSession(id, { type: "pty:exit", sessionId: id, exitCode });
  // The port that session named may have been the last reason to hold a listener open.
  syncAliasListeners();
});
sessions.on("update", (session) => broadcast({ type: "session:update", session }));

/** The size each window last reported per session. Every window shares one PTY and the latest
 * report wins, so a phone that took a session narrow kept it narrow on the desk until something
 * there changed size. Typing hands the size to the window typed in. */
const sizes = new WeakMap<Client, Map<string, { cols: number; rows: number }>>();

async function handleMessage(client: Client, msg: ClientMessage): Promise<void> {
  // Every paired machine keeps the same tree: a peer sends its whole tree, and its windows change
  // folders through their own daemon, never through ours.
  if (msg.type === "folders:sync") {
    if (client.fromPeer) folders.merge(msg.replica);
    return;
  }
  if (isFolderMessage(msg)) {
    if (client.fromPeer) return console.error(`[fed] refused ${msg.type} from a peer`);
    return folderMessage(msg);
  }
  // A session relayed from a paired machine: its link answers, in the same shapes. Not for a
  // peer, though: pairing is between two machines, and a peer must not reach our other peers
  // through us (its own pairing with them is the only way).
  // A topic's machine is where its coordinator runs; a session named alongside it decides first.
  // A join goes to the session's machine alone, which records its own sessions' topics, whichever
  // machine the topic is on.
  const link =
    ("sessionId" in msg && msg.sessionId ? federation.linkOf(msg.sessionId) : undefined) ??
    (msg.type !== "topic:join" && "topicId" in msg && msg.topicId ? federation.linkOfTopic(msg.topicId) : undefined);
  const elsewhere = (msg.type === "session:create" || msg.type === "topic:create") && !!msg.peer;
  if (client.fromPeer && (link || elsewhere)) {
    console.error(`[fed] refused ${msg.type} from a peer aimed at another peer`);
    return;
  }
  if (link) return handleRemote(client, msg, link);
  switch (msg.type) {
    case "attach": {
      const id = msg.sessionId;
      if (!sessions.get(id)) return;
      client.attached.add(id);
      // Scrollback comes from sessiond. Subscribe to live output inside the callback, which
      // runs before any later data event is published, so the window never sees output
      // that is also in the scrollback, nor output from before it out of order.
      sessions.withScrollback(id, (data) => {
        if (!client.open || !client.attached.has(id)) return;
        client.subscribe(id);
        const s = sessions.get(id);
        const exitCode = s?.status === "exited" ? s.exitCode ?? 0 : undefined;
        // A daemon relaying for one of its windows (reqId) gets the exit in the same frame.
        if (msg.reqId !== undefined) client.send({ type: "pty:scrollback", sessionId: id, data, reqId: msg.reqId, exitCode });
        else {
          client.send({ type: "pty:scrollback", sessionId: id, data });
          if (exitCode !== undefined) client.send({ type: "pty:exit", sessionId: id, exitCode });
        }
      });
      return;
    }
    case "detach":
      client.attached.delete(msg.sessionId);
      client.unsubscribe(msg.sessionId);
      return;
    case "pty:input": {
      const want = sizes.get(client)?.get(msg.sessionId);
      if (want) sessions.claimSize(msg.sessionId, want.cols, want.rows);
      sessions.write(msg.sessionId, msg.data);
      engagement.input(msg.sessionId, msg.data);
      return;
    }
    case "pty:resize": {
      let mine = sizes.get(client);
      if (!mine) sizes.set(client, (mine = new Map()));
      mine.set(msg.sessionId, { cols: msg.cols, rows: msg.rows });
      sessions.resize(msg.sessionId, msg.cols, msg.rows, msg.redraw);
      return;
    }
    case "session:create": {
      if (msg.peer) {
        const remote = federation.linkNamed(msg.peer);
        if (!remote) return console.error(`[ws] session:create on ${msg.peer}: no such connected peer`);
        remote.create({ ...msg, folderId: undefined }, (session) => {
          fileNew(session.id, msg.folderId);
          client.send({ type: "session:update", session, requestId: msg.requestId });
        });
        return;
      }
      // The manager's "update" listener broadcasts too; this direct send carries the requestId
      // so the creating window can select the new tab.
      // A fork copies the conversation this daemon has on disk, so the source is looked up here.
      const source = msg.fork ? sessions.get(msg.fork) : undefined;
      if (msg.fork && !source?.claudeSessionId) return console.error(`[ws] session:create fork of ${msg.fork}: no Claude conversation to copy`);
      // Looked up before the new row exists, which would carry the same Claude id.
      const prior = msg.resume ? db.getSessionByClaudeId(msg.resume) : source;
      const session = await sessions.create({
        ...topics.inherit(prior, !!msg.resume),
        cwd: source?.cwd ?? msg.cwd,
        title: msg.title,
        kind: source ? "claude" : msg.kind,
        command: msg.command,
        args: msg.args,
        resume: msg.resume,
        fork: source?.claudeSessionId,
        parentSessionId: source?.id,
      });
      if (!client.fromPeer) fileNew(session.id, msg.folderId);
      client.send({ type: "session:update", session, requestId: msg.requestId });
      return;
    }
    case "session:kill":
      sessions.kill(msg.sessionId);
      if (!sessions.get(msg.sessionId)) {
        folders.file(msg.sessionId, null);
        broadcast({ type: "state", ...buildState() });
      }
      return;
    case "session:resume": {
      const s = sessions.get(msg.sessionId);
      if (!s || s.status !== "exited" || s.command === "external") return;
      const path = transcript.transcriptPathOf(s);
      await sessions.respawn(s, { ...topics.inherit(s, true), resume: !!path && existsSync(path) });
      return;
    }
    case "session:restart": {
      const refused = sleep.restart(msg.sessionId);
      if (refused) console.error(`[ws] restart ${msg.sessionId.slice(0, 8)}: ${refused}`);
      return;
    }
    case "flags:markRead":
      db.markFlagsRead(client.fromPeer ? msg.ids : federation.markFlagsRead(msg.ids));
      return;
    case "attention:answered":
      // A window may be answering an ask raised on a paired machine; the ask lives there.
      if (!client.fromPeer && federation.answerAttention(msg.id)) return;
      attention.finish(msg.id, "answered");
      return;
    case "session:seen":
      if (msg.seen) seen.viewed(msg.sessionId);
      else seen.unseen(msg.sessionId);
      return;
    case "session:remind":
      seen.remind(msg.sessionId, msg.at);
      return;
    case "topic:create":
    case "topic:join":
    case "topic:brief":
    case "topic:rename":
    case "topic:suggestion":
    case "topic:coordinator":
    case "topic:close": {
      if (msg.type === "topic:create" && msg.peer) {
        const remote = federation.linkNamed(msg.peer);
        if (!remote) return console.error(`[ws] topic:create on ${msg.peer}: no such connected peer`);
        remote.send({ ...msg, peer: undefined });
        return;
      }
      const r = await topicMessage(msg);
      if (!r.ok) console.error(`[ws] ${msg.type}: ${r.reason}`);
      return;
    }
    case "repo:diff": {
      const { diff, baseline } = await git.uncommittedDiff(msg.repoPath);
      client.send({ type: "repo:diff", sessionId: msg.sessionId, repoPath: msg.repoPath, diff, baseline });
      return;
    }
    case "state:request":
      // A peer gets what the link first gave it, never the config or another machine's rows.
      client.send({ type: "state", ...(client.fromPeer ? peerState() : buildState()) } as ServerMessage);
      return;
  }
}

type FolderMessage = Extract<ClientMessage, { type: `folder:${string}` }>;
const isFolderMessage = (msg: ClientMessage): msg is FolderMessage => msg.type.startsWith("folder:");

function folderMessage(msg: FolderMessage): void {
  try {
    applyFolder(msg);
    notes.changed();
  } catch (e) {
    console.error(`[ws] ${msg.type}: ${(e as Error).message}`);
  }
}

function applyFolder(msg: FolderMessage): void {
  switch (msg.type) {
    case "folder:create":
      return folders.create(msg.id, msg.name, msg.parentId);
    case "folder:update":
      folders.update(msg.folderId, msg);
      return notes.renamed(msg.folderId);
    case "folder:move":
      return folders.move(msg.folderId, msg.parentId, msg.before);
    case "folder:delete":
      notes.archive(msg.folderId);
      return folders.remove(msg.folderId);
    case "folder:file":
      return folders.file(msg.sessionId, msg.folderId, msg.before);
  }
}

async function notesApi(req: Request, url: URL): Promise<Response> {
  if (url.pathname === "/api/notes/earlier") {
    const text = notes.earlier(url.searchParams.get("id") ?? "", url.searchParams.get("day") ?? "");
    return text === undefined ? json({ error: "no copy from that day" }, 404) : json({ text });
  }
  if (req.method === "GET") return json({ pages: notes.pages() });
  const b = ((await readJson(req)) ?? {}) as { id?: unknown; text?: unknown; base?: unknown; keep?: unknown };
  if (req.method !== "POST" || typeof b.id !== "string" || typeof b.text !== "string" || typeof b.base !== "string") return json({ error: "POST id, text and base" }, 400);
  try {
    const r = notes.save(b.id, b.text, b.base, b.keep === true);
    return json(r, r.ok ? 200 : r.status);
  } catch (e) {
    return json({ error: (e as Error).message }, 500);
  }
}

/** A session started in a folder goes there; one whose folder went meanwhile is simply in none. */
function fileNew(sessionId: string, folderId: string | undefined): void {
  if (folderId) folderMessage({ type: "folder:file", sessionId, folderId });
}

async function topicMessage(msg: Extract<ClientMessage, { type: `topic:${string}` }>): Promise<topics.Result<unknown>> {
  switch (msg.type) {
    case "topic:create":
      return topics.create(msg.name, msg.sessionId);
    case "topic:join":
      return topics.join(msg.sessionId, msg.topicId);
    case "topic:brief":
      return topics.setBrief(msg.topicId, msg.brief);
    case "topic:rename":
      return topics.rename(msg.topicId, msg.name);
    case "topic:suggestion":
      return topics.answerSuggestion(msg.topicId, msg.sessionId, msg.accept);
    case "topic:coordinator":
      return topics.startCoordinator(msg.topicId);
    case "topic:close":
      return topics.close(msg.topicId);
  }
}

function handleRemote(client: Client, msg: ClientMessage, link: PeerLink): void {
  switch (msg.type) {
    case "attach": {
      const id = msg.sessionId;
      client.attached.add(id);
      link.attach(id, (data, exitCode) => {
        if (!client.open || !client.attached.has(id)) return;
        client.subscribe(id);
        client.send({ type: "pty:scrollback", sessionId: id, data });
        if (exitCode !== undefined) client.send({ type: "pty:exit", sessionId: id, exitCode });
      });
      return;
    }
    case "detach":
      if (client.attached.delete(msg.sessionId)) {
        client.unsubscribe(msg.sessionId);
        link.detach(msg.sessionId);
      }
      return;
    case "pty:input":
    case "pty:resize":
    case "session:kill":
    case "session:restart":
    case "repo:diff":
    case "session:seen":
    case "session:remind":
    case "topic:join":
    case "topic:brief":
    case "topic:rename":
    case "topic:suggestion":
    case "topic:coordinator":
    case "topic:close":
      link.send(msg);
      return;
    case "topic:create":
      // With a session of that machine's: the topic is made there, around it.
      link.send({ ...msg, peer: undefined });
      return;
  }
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

async function readJson(req: Request): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return {};
  }
}

async function serveStatic(pathname: string): Promise<Response> {
  if (!existsSync(join(uiDist, "index.html"))) {
    return new Response(
      `<!doctype html><meta charset=utf-8><title>Henry</title><body style="font:14px monospace;background:#111;color:#ddd;padding:2em">
<h2>Henry daemon is running on :${config.port}</h2><p>No UI build found. Run <code>bun run dev</code> and open
<a href="http://127.0.0.1:14713" style="color:#8cf">http://127.0.0.1:14713</a>, or <code>bun run build</code> then reload this page.</p>`,
      { headers: { "content-type": "text/html; charset=utf-8" } },
    );
  }
  const rel = normalize(decodeURIComponent(pathname)).replace(/^(\.\.[/\\])+/, "");
  const file = Bun.file(join(uiDist, rel === "/" || rel === "\\" ? "index.html" : rel));
  if (await file.exists()) return new Response(file);
  return new Response(Bun.file(join(uiDist, "index.html")));
}

/** Bun 1.2.19 on Windows kept ~1 KB of native memory per /hook and /statusline request the
 * daemon answered (JS heap flat, RSS in the gigabytes after a day of nine sessions); 1.4.2
 * holds flat under the same load (docs/config.md). Observe and flag: the daemon runs either way. */
const BUN_FLOOR = "1.4.2";
function warnOldBun(): void {
  const at = (v: string) => v.split(".").map(Number);
  const [a, b, c] = at(Bun.version), [x, y, z] = at(BUN_FLOOR);
  if (a! > x! || (a === x && (b! > y! || (b === y && c! >= z!)))) return;
  console.error(`[henry] running on Bun ${Bun.version}; this daemon leaks memory per request on Bun < ${BUN_FLOOR}. Run \`bun upgrade\` and restart.`);
}

export async function startServer(): Promise<void> {
  warnOldBun();
  // Reconcile with sessiond before answering anyone, so the first /api/state is right.
  await sessions.start();
  // Re-derives each running session's activity from its last hook, then ages it on a tick.
  activity.start();
  // Work a session left running is only in its transcript, and it sends no hook while it waits.
  transcript.resume();
  // After it: the replay walks each session through its old transitions, and none of those
  // are news.
  notify.setBroadcast((m) => {
    broadcast(m);
    if (m.type === "notify") announce.onNotice(m.notice);
  });
  announce.setBroadcast(broadcast);
  // Windows only: the audio is for the one in talk mode, and a peer has no use for megabytes of it.
  talk.setBroadcast(toWindows);
  mail.setBroadcast(toWindows);
  mail.start();
  transcript.onAssistantText(talk.onSaid);
  notify.start();
  engagement.start();
  seen.start();
  attention.setBroadcast((m) => {
    broadcast(m);
    if (m.type === "attention:update") notify.onAsk(m.attention);
  });
  attention.setWindowCount(windowCount);
  attention.start();
  topics.setBroadcast(broadcast);
  folders.setBroadcast(toWindows);
  notes.setBroadcast(toWindows);
  notes.start();
  topics.start();
  restore.start(broadcast);
  sleep.start();
  // Held apart from the port so the alias listeners can reuse them verbatim.
  const opts = {
    hostname: "127.0.0.1",
    async fetch(req: Request, srv: HenryServer) {
      const url = new URL(req.url);
      const { pathname } = url;
      unhurried(req, pathname, srv);
      if (refusal(req, true, pathname.startsWith(files.RAW_PREFIX))) return json({ error: "forbidden" }, 403);
      if (pathname.startsWith(files.RAW_PREFIX)) return files.serveRaw(pathname);
      if (pathname === "/ws") {
        return srv.upgrade(req, { data: { client: undefined as unknown as Client } }) ? undefined : new Response("upgrade failed", { status: 400 });
      }
      if (req.method === "POST" && pathname === "/hook") {
        try {
          // The script prints this for Claude Code (a prompt's topic context); anything else is ignored.
          const out = hooks.hookOutput(hooks.ingestHook(await readJson(req)));
          if (out) return json(out);
        } catch (e) {
          console.error("[hook] ingest failed:", e);
        }
        return json({ ok: true });
      }
      if (req.method === "POST" && pathname === "/statusline") {
        // Claude Code displays whatever the status command prints; the script echoes this body.
        const result = hooks.ingestStatusline(await readJson(req));
        return new Response(result?.text ?? "", { headers: { "content-type": "text/plain; charset=utf-8" } });
      }
      // Henry's own tools, for the sessions it hosts and for the overseer (mcp.ts).
      if (pathname === "/mcp") return mcp.handleMcp(req, url);
      if (pathname.startsWith("/api/")) return handleApi(req, url, "local");
      if (req.method !== "GET") return new Response("method not allowed", { status: 405 });
      return serveStatic(pathname);
    },
    websocket: {
      open(ws: Ws) {
        ws.data.client = windowClient(ws);
        ws.subscribe(ALL);
        ws.data.client.send({ type: "state", ...buildState() });
      },
      async message(ws: Ws, raw: string | Buffer) {
        let msg: ClientMessage;
        try {
          msg = JSON.parse(typeof raw === "string" ? raw : new TextDecoder().decode(raw));
        } catch {
          return;
        }
        try {
          await handleMessage(ws.data.client, msg);
        } catch (e) {
          console.error(`[ws] ${msg.type} failed:`, e);
        }
      },
      close(ws: Ws) {
        for (const id of ws.data.client.attached) {
          ws.unsubscribe(topic(id));
          federation.linkOf(id)?.detach(id);
        }
      },
    },
  };
  // The phone listener: the same UI, /api and /ws, off loopback and behind a granted token.
  // Its own fetch decides what a phone may ask for before any of the routing above runs.
  const phoneFetch = async (req: Request, srv: HenryServer): Promise<Response | undefined> => {
    const url = new URL(req.url);
    unhurried(req, url.pathname, srv);
    const verdict = phone.verdict(req, url);
    if (!verdict.allow) return json({ error: verdict.error }, verdict.status);
    if (refusal(req, false, url.pathname.startsWith(files.RAW_PREFIX))) return json({ error: "forbidden" }, 403);
    if (url.pathname === "/ws") {
      return srv.upgrade(req, { data: { client: undefined as unknown as Client } }) ? undefined : new Response("upgrade failed", { status: 400 });
    }
    if (url.pathname.startsWith("/api/")) return handleApi(req, url, "phone");
    return serveStatic(url.pathname);
  };
  server = Bun.serve<WsData>({ ...opts, port: config.port });
  openAlias = (port: number) => Bun.serve<WsData>({ ...opts, port });
  // Tell the hook scripts where we actually are: server.port is the bound port, which is what
  // HENRY_PORT=0 and a since-changed config.port both hide. Sessions older than this daemon
  // carry a stale HENRY_PORT and would otherwise post into nothing.
  writePortFile(server.port ?? config.port);
  // Sessions older than this daemon may name a port it no longer holds; go back and get them.
  syncAliasListeners();
  git.setBroadcast(broadcast);
  git.start();
  // A folder a files pane shows changed on disk: drop its listings and tell the windows.
  filewatch.setOnChange((root) => {
    git.filesChanged(root);
    files.forgetDir(root);
    broadcast({ type: "files:changed", root });
  });
  federation.init({
    handleMessage,
    localState: peerState,
    handleApi: (req, fromPeer) => handleApi(req, new URL(req.url), fromPeer ? "peer" : "local"),
    toWindows: fromLink,
    publishSession,
    buildState,
    greeting: () => ({ type: "folders:sync", replica: folders.replica() }),
    folders: folders.merge,
  });
  folders.init({
    machines: federation.machines,
    toPeers: federation.toPeers,
    gone: (id, into, merged) => (merged && into ? notes.mergeInto(id, into) : notes.archive(id)),
    renamed: notes.renamed,
  });
  federation.start();
  // After federation: the phone listener resolves the tailnet address the same way it does.
  phone.start((hostname, port, tls) => {
    // tls is what makes the phone UI a secure origin, and a secure origin is what gives it a
    // microphone at all; phone.ts decides whether there is a certificate to serve with.
    const s = Bun.serve<WsData>({ ...opts, hostname, port, fetch: phoneFetch, ...(tls ? { tls } : {}) });
    phoneServer = s;
    return {
      port: s.port,
      stop: (closeActive?: boolean) => {
        if (phoneServer === s) phoneServer = undefined;
        s.stop(closeActive);
      },
    };
  });
  watchUiBuild();
  startRetention();
  // Settings reach windows however they were changed: the settings modal, `henry` CLI, or an
  // editor saving ~/.henry/config.json (config.ts watches it).
  onConfigReload(() => broadcast({ type: "state", ...buildState() }));
  console.log(`[henry] listening on http://127.0.0.1:${config.port} (db: ${db.dbPath})`);
}

/**
 * /api/*. A request for a peer's session (`sessionId` of a relayed session, or an explicit
 * `peer=` query) is forwarded over the link and answered by that daemon's copy of this
 * function. Peers may never reach /api/federation/*, so `fromPeer` requests are refused there.
 */
export async function handleApi(req: Request, url: URL, origin: ApiOrigin): Promise<Response> {
  const { pathname } = url;
  const fromPeer = origin === "peer";
  // What this process holds. For the person at this machine only: never proxied, never a
  // peer's or a phone's business, and a heap snapshot has every secret in memory in it.
  if (pathname.startsWith("/api/debug/")) return origin === "local" ? debugApi(req, pathname) : json({ error: "forbidden" }, 403);
  // A folder opened, or a file selected, in this machine's file manager, so only a window at
  // this machine may ask. JSON only, so a page on another site cannot send it without a
  // preflight the daemon never answers.
  if (pathname === "/api/reveal") {
    if (origin !== "local" || req.method !== "POST" || !req.headers.get("content-type")?.startsWith("application/json")) return json({ error: "forbidden" }, 403);
    // `~/…` and, given the session's cwd, a relative path too: a path clicked in a terminal.
    // `dir` asks for a folder only, so a click on a file goes on to its peek.
    const body = (await readJson(req)) as { path?: unknown; cwd?: unknown; dir?: unknown };
    const raw = typeof body?.path === "string" ? expandHome(body.path.trim()) : "";
    const cwd = typeof body?.cwd === "string" && body.cwd ? expandHome(body.cwd) : "";
    const path = !raw ? "" : isAbsolute(raw) ? normalize(raw) : cwd && isAbsolute(cwd) ? join(cwd, raw) : "";
    const st = path ? statSync(path, { throwIfNoEntry: false }) : undefined;
    if (!st || (!st.isDirectory() && !st.isFile()) || (body.dir === true && !st.isDirectory())) return json({ error: "not found" }, 404);
    const { command, args, verbatim } = revealSpec(path, st.isFile());
    Bun.spawn([command, ...args], { stdio: ["ignore", "ignore", "ignore"], windowsVerbatimArguments: verbatim });
    return json({ ok: true });
  }
  // Text for this machine's clipboard, from a window whose webview refuses to write it itself.
  // The same limits as a reveal: a window at this machine only, JSON only.
  if (pathname === "/api/clipboard") {
    if (origin !== "local" || req.method !== "POST" || !req.headers.get("content-type")?.startsWith("application/json")) return json({ error: "forbidden" }, 403);
    const body = (await readJson(req)) as { text?: unknown };
    if (typeof body?.text !== "string" || !body.text) return json({ error: "no text" }, 400);
    const { command, args, env } = clipboardSpec();
    try {
      const p = Bun.spawn([command, ...args], { stdin: new Blob([body.text]), stdout: "ignore", stderr: "ignore", windowsHide: true, env: { ...process.env, ...env } });
      return (await p.exited) === 0 ? json({ ok: true }) : json({ error: "clipboard refused" }, 500);
    } catch {
      return json({ error: "no clipboard tool" }, 500);
    }
  }
  if (pathname.startsWith("/api/federation/")) return fromPeer ? json({ error: "forbidden" }, 403) : federationApi(req, url);
  // Phone access is machine business like pairing: never proxied, never served to a peer.
  // phone.verdict has already refused everything but claim and me on the phone listener.
  if (pathname.startsWith("/api/phone/")) return fromPeer ? json({ error: "forbidden" }, 403) : phoneApi(req, url, origin);
  // An image for a session, from a phone that cannot paste into it. A peer may send one: it can
  // already type into the session, which is more than putting a file where only Claude reads it.
  // An image type is never a simple CORS request, so another site's page cannot send one
  // without a preflight the daemon never answers.
  if (pathname === "/api/attach") {
    if (req.method !== "POST") return json({ error: "POST an image" }, 405);
    const sessionId = url.searchParams.get("session") ?? "";
    const contentType = req.headers.get("content-type") ?? "";
    const ext = imageExt(contentType);
    if (!ext) return json({ error: "send a JPEG, PNG, WebP or GIF" }, 415);
    const bytes = new Uint8Array(await req.arrayBuffer());
    if (!bytes.byteLength) return json({ error: "empty image" }, 400);
    if (bytes.byteLength > MAX_ATTACHMENT_BYTES) return json({ error: "image too large" }, 413);
    const link = federation.linkOf(sessionId);
    // Trust is not transitive: a peer's image never goes on to a third machine.
    if (link) return fromPeer ? json({ error: "forbidden" }, 403) : link.http("POST", `/api/attach?session=${encodeURIComponent(sessionId)}`, { bytes, contentType });
    if (!sessions.get(sessionId)) return json({ error: "no such session" }, 404);
    return json({ path: saveAttachment(sessionId, ext, bytes) });
  }
  // A topic's coordinator and its members on another machine talk through these, and nobody
  // else does: a prompt from a coordinator on a peer, and a member's reply going back to one.
  if (pathname === "/api/topic/deliver" || pathname === "/api/topic/reply") {
    if (!fromPeer || req.method !== "POST") return json({ error: "forbidden" }, 403);
    const b = (await readJson(req)) as { topicId?: unknown; sessionId?: unknown; text?: unknown; send?: unknown };
    if (typeof b.topicId !== "string" || typeof b.sessionId !== "string" || typeof b.text !== "string") return json({ error: "topicId, sessionId and text" }, 400);
    const r = pathname === "/api/topic/deliver" ? topics.deliverFromPeer(b.topicId, b.sessionId, b.text, b.send === true) : topics.replyFromPeer(b.topicId, b.sessionId, b.text);
    return r.ok ? json({ outcome: r.value }) : json({ error: r.reason }, 409);
  }
  // A session on a peer messages one here (messages.ts): the link it came over names the sender's
  // machine, and federation.ts sets that header, not the peer.
  if (pathname === "/api/message") {
    if (!fromPeer || req.method !== "POST") return json({ error: "forbidden" }, 403);
    const r = messages.fromPeer(req.headers.get("x-henry-peer") ?? "", ((await readJson(req)) ?? {}) as Record<string, unknown>);
    return r.ok ? json({ outcome: r.value }) : json({ error: r.reason }, 409);
  }
  // The user's notes: for windows here. A peer only hands over what its own say to sessions here.
  if (pathname === "/api/notes/context") {
    if (!fromPeer || req.method !== "POST") return json({ error: "forbidden" }, 403);
    return notes.fromPeer(req.headers.get("x-henry-peer") ?? "", await readJson(req)) ? json({ ok: true }) : json({ error: "notes by session" }, 400);
  }
  if (pathname === "/api/notes" || pathname === "/api/notes/earlier") return fromPeer ? json({ error: "forbidden" }, 403) : notesApi(req, url);
  // Peers read; they never change this daemon's setup.
  if (fromPeer && req.method !== "GET") return json({ error: "forbidden" }, 403);
  if (!fromPeer) {
    const peerName = url.searchParams.get("peer") ?? federation.linkOf(url.searchParams.get("sessionId"))?.rec.name;
    if (peerName) {
      const link = federation.linkNamed(peerName);
      if (!link) return json({ error: `${peerName} is not a connected peer` }, 502);
      url.searchParams.delete("peer");
      if (pathname === "/api/file/bytes" && req.method === "GET") return link.bytes(url.searchParams.get("path") ?? "");
      return link.http(req.method, url.pathname + url.search, req.method === "GET" ? undefined : await req.text());
    }
  }
  if (pathname === "/api/state") return json(fromPeer ? peerState() : buildState());
  // A member of a topic a peer holds, as that topic's coordinator reads it: the same summary a
  // local member gets, built where the transcript and git state are.
  if (pathname === "/api/topic/member") {
    const s = sessions.get(url.searchParams.get("session") ?? "");
    if (!s) return json({ error: "no such session" }, 404);
    const prompts = Math.min(Math.max(Number(url.searchParams.get("prompts")) || 1, 1), 6);
    return json({ lines: coordinator.sessionBrief(s, Date.now(), prompts), reply: coordinator.lastReply(s) });
  }
      if (pathname === "/api/voice/status") return json(voice.status());
      // What this machine knows about its own sessions, for a question asked on a paired one.
      // Not gated on voice.enabled: the machine answering it is not the one speaking.
      if (pathname === "/api/voice/context") return json(await voice.contextSlice());
      // What whisper has been primed with. The panel shows it so the ear is inspectable.
      if (pathname === "/api/voice/vocabulary") return json(await voice.vocabularyView(url.searchParams.get("session") ?? undefined));
      // The second half of a push-to-talk turn: the text the panel already showed you, in;
      // the spoken answer (and maybe a switch), out. Transcription is its own call above so
      // the panel can show what it heard without waiting for the model.
      if (req.method === "POST" && pathname === "/api/voice/answer") {
        const why = voice.unavailable();
        if (why) return json({ error: why }, 503);
        const body = (await readJson(req)) as { text?: string };
        if (!body?.text?.trim()) return json({ error: "text required" }, 400);
        try {
          return json(await voice.answer(body.text.trim()));
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        }
      }
      // Dictation: the same ear, no answer and no voice. What comes back is typed into a
      // session by the panel, so this is the user speaking rather than Henry saying anything.
      if (req.method === "POST" && pathname === "/api/voice/transcribe") {
        const why = voice.unavailable();
        if (why) return json({ error: why }, 503);
        const wav = new Uint8Array(await req.arrayBuffer());
        if (!wav.byteLength) return json({ error: "no audio" }, 400);
        if (wav.byteLength > voice.MAX_CLIP_BYTES) return json({ error: "clip too long" }, 413);
        try {
          return json({ text: await voice.transcribe(wav, url.searchParams.get("session") ?? undefined, url.searchParams.get("after") ?? undefined) });
        } catch (e) {
          return json({ error: e instanceof Error ? e.message : String(e) }, 502);
        }
      }
      // A dictated turn, whole, before it goes anywhere: read once as a turn and given back
      // cleaned up, or as it was heard when that cannot be done.
      if (req.method === "POST" && pathname === "/api/voice/tidy") {
        const body = (await readJson(req)) as { sessionId?: string; text?: string };
        if (!body?.text?.trim()) return json({ error: "text required" }, 400);
        return json({ text: await voice.tidy(body.text, body.sessionId) });
      }
      // Talk mode: you have stopped talking. With `type`, what you said is still in the window:
      // it is tidied and typed here; without, the window typed it already. The turn is marked as
      // spoken before the Enter, so the prompt hook that follows finds it. The one place Henry
      // presses Enter, on words that are yours, in a mode you turned on for this session.
      if (req.method === "POST" && pathname === "/api/voice/talk") {
        const why = voice.unavailable();
        if (why) return json({ error: why }, 503);
        const body = (await readJson(req)) as { sessionId?: string; text?: string; type?: boolean };
        if (!body?.sessionId || !body.text?.trim()) return json({ error: "sessionId and text required" }, 400);
        const refused = talk.refusal(sessions.get(body.sessionId));
        if (refused) return json({ error: refused }, 409);
        let text = body.text;
        if (body.type) {
          text = await voice.tidy(body.text, body.sessionId);
          // Tidying takes seconds, and the session may have put up a prompt of its own since.
          const late = talk.refusal(sessions.get(body.sessionId));
          if (late) return json({ error: late }, 409);
          sessions.write(body.sessionId, text);
          engagement.input(body.sessionId, text);
        }
        talk.begin(body.sessionId, text);
        // Apart from the words: an Enter in the same burst is taken as a pasted newline.
        if (body.type) await Bun.sleep(150);
        sessions.write(body.sessionId, "\r");
        engagement.input(body.sessionId, "\r");
        return json({ ok: true, text });
      }
      // A window turned talk mode on or off: the voice loads while you say your first words,
      // and is let go when you are done.
      if (req.method === "POST" && pathname === "/api/voice/talk/mode") {
        const body = (await readJson(req)) as { on?: boolean };
        if (body?.on && !voice.unavailable()) warmUp();
        else if (!body?.on) cool();
        return json({ ok: true });
      }
      // Your hours, not Claude's: the topbar's activity strip polls this.
      if (pathname === "/api/human") return json(humanStats(Number(url.searchParams.get("days")) || undefined));
      // A window saying you are here: reading, scrolling, moving around. One minute per beat.
      if (req.method === "POST" && pathname === "/api/presence") {
        const body = (await readJson(req)) as Partial<PresenceBeat>;
        const source = SOURCES.includes(body?.source as PresenceSource) ? (body!.source as PresenceSource) : "reading";
        notePresence(source);
        if (Array.isArray(body?.backfill)) backfillPresence(source, body.backfill.filter((n) => typeof n === "number"));
        return json({ ok: true });
      }
      // The conversation behind a Claude session. Its TUI owns the alternate screen, so the
      // terminal has no scrollback to hold this; the transcript does.
      if (pathname === "/api/history") {
        return json(readHistory(url.searchParams.get("sessionId") ?? "", Number(url.searchParams.get("limit")) || undefined));
      }
      if (pathname === "/api/mail") {
        return json(mail.list(url.searchParams.get("sessionId") ?? ""));
      }
      if (pathname === "/api/events") {
        return json(db.listEvents({ sessionId: url.searchParams.get("session") ?? undefined, limit: Number(url.searchParams.get("limit")) || 200 }));
      }
      // Settings, and the first-run repos folder. Folder paths are validated here, not in the
      // UI, because only the daemon can see the filesystem. A body carrying just `reposRoot`
      // is the first-run/change-folder case and also seeds defaultRepo.
      if (req.method === "POST" && pathname === "/api/config") {
        const body = (await readJson(req)) as Partial<HenryConfig>;
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "object required" }, 400);
        if (!Object.keys(body).length) return json({ error: "nothing to change" }, 400);
        const onlyRoot = Object.keys(body).length === 1 && typeof body.reposRoot === "string";
        for (const key of ["reposRoot", "defaultRepo"] as const) {
          const raw = body[key];
          if (raw === undefined) continue;
          const typed = String(raw).trim().replace(/(.)[\\/]+$/, "$1");
          if (!typed) return json({ error: `${key} required` }, 400);
          let isDir = false;
          try {
            isDir = statSync(expandHome(typed)).isDirectory();
          } catch {}
          if (!isDir) return json({ error: `${expandHome(typed)} is not a folder` }, 400);
          body[key] = typed;
        }
        if (typeof body.retentionDays === "number" && (!Number.isFinite(body.retentionDays) || body.retentionDays < 0)) {
          return json({ error: "retentionDays must be 0 or more" }, 400);
        }
        if (onlyRoot) setReposRoot(body.reposRoot as string);
        else setConfig(body);
        // A shorter retention applies now rather than at the next 6h sweep.
        sweepHistory();
        broadcast({ type: "state", ...buildState() });
        return json({ ok: true, config });
      }
      if (pathname === "/api/repos") {
        // `root` previews another folder (first-run setup) without changing config.
        const root = url.searchParams.get("root");
        return json(await git.listRepos(root ? expandHome(root.trim()) : config.reposRoot));
      }
      if (pathname === "/api/repos/state") return json(await git.allRepoStates(config.reposRoot));
      // Uncommitted changes of one repo (vs HEAD: no session, so no baseline), for the explorer.
      if (pathname === "/api/repo/changes") return json(await git.changedFiles("", url.searchParams.get("repo") ?? ""));
      if (pathname === "/api/repo/log") {
        const sessionId = url.searchParams.get("sessionId") ?? "";
        const repoPath = url.searchParams.get("repoPath") ?? "";
        return json(await git.logSinceBaseline(sessionId, repoPath));
      }
      // Open PRs: one checkout, or every touched checkout (topbar). `sessionId` only routes.
      if (pathname === "/api/repo/prs") {
        return json(await git.pullRequests(url.searchParams.get("repoPath") ?? "", url.searchParams.get("refresh") === "1"));
      }
      if (pathname === "/api/prs") return json({ repos: await git.allPullRequests() });
      // What `#157` in a session's output means (github.ts). `context` is the terminal text
      // around the mention; `pick=1` lets a model settle a number more than one repo has.
      if (pathname === "/api/github/ref") {
        const n = Number(url.searchParams.get("n"));
        if (!Number.isInteger(n) || n < 1) return json({ error: "n must be a positive number" }, 400);
        const sessionId = url.searchParams.get("sessionId") ?? "";
        return json(await github.resolveRef(sessionId, n, url.searchParams.get("context") ?? "", url.searchParams.get("pick") === "1"));
      }
      // Commit graph of one repo, every branch. `sessionId` only routes it to the right machine.
      if (pathname === "/api/repo/tree") return json(await git.commitGraph(url.searchParams.get("repoPath") ?? "", Number(url.searchParams.get("limit")) || undefined));
      if (pathname === "/api/repo/commit") {
        const c = await git.commitDetail(url.searchParams.get("repoPath") ?? "", url.searchParams.get("sha") ?? "");
        return c ? json(c) : json({ error: "no such commit" }, 404);
      }
      if (pathname === "/api/session/files") return json(await git.sessionFiles(url.searchParams.get("sessionId") ?? ""));
      if (pathname === "/api/session/writes") return json(sessionWrites(url.searchParams.get("sessionId") ?? ""));
      // A bare list for ⌘K; with `ignored=1` the tree's listing, which also keeps the folder
      // watched while a window keeps asking (filewatch.ts).
      if (pathname === "/api/repo/files") {
        const repo = url.searchParams.get("repo") ?? "";
        if (url.searchParams.get("ignored") !== "1") return json(await git.listFiles(repo));
        return json((await git.repoFiles(repo)) ?? { root: repo, files: [], ignored: [] });
      }
      // "Hide from this session" on a root of the files tree: it stays listed under "earlier".
      if (req.method === "POST" && pathname === "/api/session/repo/hide") {
        const body = (await readJson(req)) as { sessionId?: unknown; repoPath?: unknown };
        if (typeof body?.sessionId !== "string" || typeof body.repoPath !== "string") return json({ error: "sessionId and repoPath required" }, 400);
        return git.hideSessionRepo(body.sessionId, body.repoPath) ? json({ ok: true }) : json({ error: "not a repo of that session" }, 404);
      }
      // Text search for the files pane: the named roots (repeat `repo=`), or every checkout
      // under the repos root when none is named. The flags are the pane's Aa / .* / ab| / glob.
      if (pathname === "/api/repo/grep") {
        const q = url.searchParams.get("q") ?? "";
        const repos = url.searchParams.getAll("repo").filter(Boolean);
        const opts = {
          caseSensitive: url.searchParams.get("case") === "1",
          regex: url.searchParams.get("regex") === "1",
          word: url.searchParams.get("word") === "1",
          glob: url.searchParams.get("glob") || undefined,
        };
        return json(repos.length ? await git.grepMany(repos, q, opts) : await git.grepRepos(config.reposRoot, q, opts));
      }
      // One folder's entries: how the tree opens a folder .gitignore hides.
      if (pathname === "/api/fs/list") {
        const l = files.listDir(url.searchParams.get("path") ?? "");
        return l ? json(l) : json({ error: "not a directory" }, 404);
      }
      // The tree's right-click menu. Like a save, never a peer's: the method check above.
      if (req.method === "POST" && (pathname === "/api/fs/mkdir" || pathname === "/api/fs/move" || pathname === "/api/fs/trash")) {
        const body = (await readJson(req)) as { path?: unknown; from?: unknown; to?: unknown };
        const r = pathname === "/api/fs/move"
          ? typeof body?.from === "string" && typeof body.to === "string" ? files.movePath(body.from, body.to) : { error: "from and to required", status: 400 }
          : typeof body?.path !== "string" ? { error: "path required", status: 400 }
            : pathname === "/api/fs/mkdir" ? files.makeDir(body.path) : await files.trashPath(body.path);
        return "ok" in r ? json(r) : json({ error: r.error }, r.status);
      }
      // The files pane's tree for a pinned root that holds no repo; a repo uses /api/repo/files.
      if (pathname === "/api/fs/tree") {
        const idx = files.readDirIndex(url.searchParams.get("path") ?? "");
        return idx ? json(idx) : json({ error: "not a directory" }, 404);
      }
      if (pathname === "/api/file/bytes") {
        const offset = url.searchParams.get("offset");
        const length = url.searchParams.get("length");
        const slice = offset !== null && length !== null ? { offset: Number(offset), length: Number(length) } : undefined;
        return files.serveBytes(url.searchParams.get("path") ?? "", fromPeer ? (slice ? RELAYED_SLICE_BYTES : files.RELAYED_BYTES_CAP) : undefined, slice);
      }
      if (pathname === "/api/file/diff") {
        const d = await git.fileDiff(url.searchParams.get("path") ?? "");
        return d ? json(d) : json({ error: "not in a repo" }, 404);
      }
      // A peek edited in the UI, saved; or a new file from the tree. Loopback and phones only:
      // a peer's request never gets past the method check above.
      if (req.method === "POST" && pathname === "/api/file") {
        const body = (await readJson(req)) as { path?: unknown; content?: unknown; create?: unknown; ifMtime?: unknown };
        if (typeof body?.path !== "string" || typeof body.content !== "string") return json({ error: "path and content required" }, 400);
        const r = files.writeFile(body.path, body.content, { create: body.create === true, ifMtime: typeof body.ifMtime === "number" ? body.ifMtime : undefined });
        return "peek" in r ? json(r.peek) : json({ error: r.error }, r.status);
      }
      if (pathname === "/api/file") {
        const peek = files.readPeek(url.searchParams.get("path") ?? "", url.searchParams.get("cwd") ?? undefined, fromPeer ? files.RELAYED_IMAGE_CAP_BYTES : files.IMAGE_CAP_BYTES);
        return peek ? json(peek) : json({ error: "not found" }, 404);
      }
  return json({ error: "not found" }, 404);
}

/**
 * Phone access: the QR the desktop shows, the claim the phone makes with it, and the list of
 * devices that hold a token. Everything but `claim` and `me` is loopback business — a phone
 * drives sessions, it does not grant access to more phones.
 */
async function phoneApi(req: Request, url: URL, origin: ApiOrigin): Promise<Response> {
  const { pathname } = url;
  // A window asking "do I need to have been let in?". Only the phone listener says yes.
  if (pathname === "/api/phone/me") {
    if (origin !== "phone") return json({ required: false });
    const device = phone.authorize(req);
    return device ? json({ required: true, device }) : json({ error: "this device has not been granted access" }, 401);
  }
  if (pathname === "/api/phone/status") return json(phone.status());
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  if (pathname === "/api/phone/claim") {
    const body = (await readJson(req)) as { code?: unknown; name?: unknown };
    const result = phone.claim(body?.code, body?.name);
    if ("error" in result) return json({ error: result.error }, 403);
    return new Response(JSON.stringify({ device: result.device }), {
      headers: { "content-type": "application/json", "set-cookie": phone.cookieHeader(result.token) },
    });
  }
  if (pathname === "/api/phone/invite") {
    if (!phone.phoneUrl()) return json({ error: phone.status().listenError ?? "the phone listener is not up" }, 409);
    return json(phone.startInvite());
  }
  if (pathname === "/api/phone/invite/stop") {
    phone.stopInvite();
    return json({ ok: true });
  }
  if (pathname === "/api/phone/forget") {
    const body = (await readJson(req)) as { id?: string };
    return phone.forget(body?.id) ? json({ ok: true }) : json({ error: "no such device" }, 404);
  }
  return json({ error: "not found" }, 404);
}

/** Memory diagnostics (diag.ts). `?gc=1` collects first, so the numbers are what is retained. */
async function debugApi(req: Request, pathname: string): Promise<Response> {
  if (pathname === "/api/debug/memory") {
    if (new URL(req.url).searchParams.get("gc") === "1") diag.collectGarbage();
    return json(diag.memoryReport({ windows: windowCount(), aliasListeners: aliasServers.size }));
  }
  if (req.method === "POST" && pathname === "/api/debug/heap-snapshot") {
    diag.collectGarbage();
    return json(diag.writeHeapSnapshot());
  }
  if (req.method === "POST" && pathname === "/api/debug/profile") {
    return json(await diag.profile(Number(new URL(req.url).searchParams.get("seconds")) || 20));
  }
  return json({ error: "not found" }, 404);
}

/** Pairing and peer management. Loopback only: never proxied, never served to a peer. */
async function federationApi(req: Request, url: URL): Promise<Response> {
  const { pathname } = url;
  if (pathname === "/api/federation/status") return json(federation.status());
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  if (pathname === "/api/federation/pairing/start") return json(federation.startPairing());
  if (pathname === "/api/federation/pairing/stop") {
    federation.stopPairing();
    return json({ ok: true });
  }
  const body = (await readJson(req)) as { address?: string; code?: string; name?: string; enabled?: boolean };
  if (pathname === "/api/federation/peer/url") {
    try {
      return body.name && federation.setPeerUrl(body.name, body.address ?? "") ? json({ ok: true }) : json({ error: "no such peer" }, 404);
    } catch (e) {
      return json({ error: (e as Error).message }, 400);
    }
  }
  if (pathname === "/api/federation/pair") {
    if (!body.address || !body.code) return json({ error: "address and code required" }, 400);
    try {
      return json({ peer: await federation.pair(body.address, body.code) });
    } catch (e) {
      return json({ error: (e as Error).message }, 502);
    }
  }
  if (pathname === "/api/federation/peer/forget") return body.name && federation.forgetPeer(body.name) ? json({ ok: true }) : json({ error: "no such peer" }, 404);
  if (pathname === "/api/federation/peer/enable") {
    return body.name && federation.enablePeer(body.name, body.enabled !== false) ? json({ ok: true }) : json({ error: "no such peer" }, 404);
  }
  return json({ error: "not found" }, 404);
}

/** Stops the daemon's own listeners. sessiond and the sessions in it keep running. */
export function stopServer(): void {
  clearInterval(uiBuildTimer);
  clearInterval(sweepTimer);
  phone.stop();
  federation.stop();
  activity.stop();
  engagement.stop();
  seen.stop();
  attention.stop();
  notify.stop();
  git.stop();
  filewatch.stop();
  sessions.shutdown();
  server?.stop(true);
}
