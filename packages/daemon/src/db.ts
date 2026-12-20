// bun:sqlite at ~/.henry/henry.db. All tables for milestones 1-5 exist from day one;
// later milestones only add queries here.
import { Database } from "bun:sqlite";
import { join } from "node:path";
import { isSyntheticPrompt, type Attention, type Flag, type HenryEvent, type Mail, type Session, type SessionUsage } from "@henry/shared";
import { henryDir } from "./config";

export const dbPath = join(henryDir, "henry.db");
export const db = new Database(dbPath, { create: true });
db.exec("PRAGMA journal_mode = WAL");
db.exec("PRAGMA synchronous = NORMAL");

db.exec(`
CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  claude_session_id TEXT,
  cwd TEXT NOT NULL,
  title TEXT NOT NULL,
  command TEXT,
  pid INTEGER,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL,
  exit_code INTEGER,
  parent_session_id TEXT,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS sessions_claude ON sessions(claude_session_id);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  claude_session_id TEXT,
  ts INTEGER NOT NULL,
  kind TEXT NOT NULL,
  hook_event TEXT,
  tool_name TEXT,
  cwd TEXT,
  repo TEXT,
  payload TEXT NOT NULL,
  severity TEXT NOT NULL,
  rule TEXT,
  summary TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_session_ts ON events(session_id, ts);
-- Ordering and the retention sweep are both by ts alone, which (session_id, ts) cannot serve.
CREATE INDEX IF NOT EXISTS events_ts ON events(ts);
-- Your prompts alone (human.ts): the top bar asks for two weeks of them every minute, which
-- read through every event in those two weeks, payloads and all, ~300 ms on a 600 MB log.
CREATE INDEX IF NOT EXISTS events_prompts ON events(ts) WHERE hook_event = 'UserPromptSubmit';

CREATE TABLE IF NOT EXISTS flags (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  severity TEXT NOT NULL,
  rule TEXT NOT NULL,
  summary TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS flags_session_ts ON flags(session_id, ts);

-- A session asking for the human (mcp.ts henry_attention). Live rows have done IS NULL; the
-- rest stay as history until the retention sweep, which is why this is a table and not a Map.
CREATE TABLE IF NOT EXISTS attention (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  message TEXT NOT NULL,
  deadline INTEGER NOT NULL,
  done TEXT,
  done_at INTEGER
);
CREATE INDEX IF NOT EXISTS attention_session_ts ON attention(session_id, ts);

-- Topics (topics.ts): a named set of sessions with a brief. A closed topic keeps its row, so a
-- session that was in it still says what it was part of.
CREATE TABLE IF NOT EXISTS topics (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  brief TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE TABLE IF NOT EXISTS topic_notes (
  id TEXT PRIMARY KEY,
  topic_id TEXT NOT NULL,
  text TEXT NOT NULL,
  ts INTEGER NOT NULL,
  expires_at INTEGER
);
-- A dismissed suggestion keeps its row so the coordinator does not raise it again.
CREATE TABLE IF NOT EXISTS topic_suggestions (
  topic_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  reason TEXT NOT NULL,
  ts INTEGER NOT NULL,
  dismissed_at INTEGER,
  PRIMARY KEY (topic_id, session_id)
);

-- folders.ts: your folders, and which sessions (this machine's or a paired one's) are in which.
CREATE TABLE IF NOT EXISTS folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  parent_id TEXT,
  pos INTEGER NOT NULL,
  cwd TEXT,
  peer TEXT,
  private INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS filed (
  session_id TEXT PRIMARY KEY,
  folder_id TEXT NOT NULL,
  pos INTEGER NOT NULL
);

-- mail.ts: what sessions send each other, kept until the recipient has been given it.
CREATE TABLE IF NOT EXISTS mail (
  id TEXT PRIMARY KEY,
  ts INTEGER NOT NULL,
  from_id TEXT NOT NULL,
  from_title TEXT NOT NULL,
  from_machine TEXT,
  to_id TEXT NOT NULL,
  to_title TEXT NOT NULL,
  to_machine TEXT,
  text TEXT NOT NULL,
  state TEXT NOT NULL,
  done_at INTEGER,
  note TEXT,
  notice INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS mail_to ON mail (to_id, state);
CREATE INDEX IF NOT EXISTS mail_from ON mail (from_id, ts);

CREATE TABLE IF NOT EXISTS repo_baselines (
  session_id TEXT NOT NULL,
  repo_path TEXT NOT NULL,
  baseline_sha TEXT NOT NULL,
  first_seen INTEGER NOT NULL,
  PRIMARY KEY (session_id, repo_path)
);

CREATE TABLE IF NOT EXISTS usage_snapshots (
  ts INTEGER NOT NULL,
  json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_snapshots_ts ON usage_snapshots(ts);

-- One row per minute you were at the keyboard; mask says how Henry knows (shared/human.ts
-- SRC). Nothing about what you were doing in it: the minute is the whole record.
CREATE TABLE IF NOT EXISTS presence (
  minute INTEGER PRIMARY KEY,
  mask INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS session_usage (
  session_id TEXT PRIMARY KEY,
  input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read INTEGER NOT NULL DEFAULT 0,
  cache_write INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  model TEXT
);
`);

for (const col of ["context_tokens", "context_window"]) {
  if (!(db.prepare("PRAGMA table_info(session_usage)").all() as { name: string }[]).some((c) => c.name === col)) {
    db.exec(`ALTER TABLE session_usage ADD COLUMN ${col} INTEGER`);
  }
}

// Gone features. The `notes` table (the retired "Needs you" list) is left where it exists, unread,
// since it holds what was asked.
db.exec("DROP TABLE IF EXISTS playbook");
db.exec("DROP TABLE IF EXISTS note_checks");
// sessions.host: which machine's daemon owns the session (groundwork for multi-machine).
// sessions.kind / claude_active: plain terminals next to Claude sessions.
{
  const cols = new Set((db.prepare("PRAGMA table_info(sessions)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("host")) db.exec("ALTER TABLE sessions ADD COLUMN host TEXT");
  // folders.ts keeps the tree the same on paired machines: a clock per record, and deleted ones kept.
  const fcols = new Set((db.prepare("PRAGMA table_info(folders)").all() as { name: string }[]).map((c) => c.name));
  for (const c of ["stamp INTEGER NOT NULL DEFAULT 0", "placed INTEGER NOT NULL DEFAULT 0", "machine TEXT", "gone INTEGER NOT NULL DEFAULT 0", "gone_into TEXT"])
    if (!fcols.has(c.split(" ")[0]!)) db.exec(`ALTER TABLE folders ADD COLUMN ${c}`);
  if (!(db.prepare("PRAGMA table_info(filed)").all() as { name: string }[]).some((c) => c.name === "stamp")) db.exec("ALTER TABLE filed ADD COLUMN stamp INTEGER NOT NULL DEFAULT 0");
  if (!cols.has("kind")) db.exec("ALTER TABLE sessions ADD COLUMN kind TEXT");
  if (!cols.has("claude_active")) db.exec("ALTER TABLE sessions ADD COLUMN claude_active INTEGER");
  // Set when the user closes an exited session: it stays for its events but never returns to the rail.
  if (!cols.has("dismissed_at")) db.exec("ALTER TABLE sessions ADD COLUMN dismissed_at INTEGER");
  // The daemon port the session was launched against. Its MCP url bakes that port in at start
  // and a running Claude process cannot re-resolve it, so the daemon keeps answering on the
  // ports its live sessions still name (server.ts, syncAliasListeners).
  if (!cols.has("port")) db.exec("ALTER TABLE sessions ADD COLUMN port INTEGER");
  // Unseen and reminders (seen.ts) outlive a daemon restart, which replays no transitions.
  if (!cols.has("unseen_since")) db.exec("ALTER TABLE sessions ADD COLUMN unseen_since INTEGER");
  if (!cols.has("remind_at")) db.exec("ALTER TABLE sessions ADD COLUMN remind_at INTEGER");
  if (!cols.has("last_seen_at")) db.exec("ALTER TABLE sessions ADD COLUMN last_seen_at INTEGER");
  if (!cols.has("topic_id")) db.exec("ALTER TABLE sessions ADD COLUMN topic_id TEXT");
  if (!cols.has("coordinator")) db.exec("ALTER TABLE sessions ADD COLUMN coordinator INTEGER");
  // Set when you end a running session through Henry: a session you closed is not brought back.
  if (!cols.has("closed_at")) db.exec("ALTER TABLE sessions ADD COLUMN closed_at INTEGER");
  // Set while the session is asleep (sleep.ts): running, but with no process behind it.
  if (!cols.has("asleep_since")) db.exec("ALTER TABLE sessions ADD COLUMN asleep_since INTEGER");
}
db.exec("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");

// repo_baselines.touched_at / hidden_at: when the session last named a path in the repo, and
// when you hid it from that session's files tree. A repo touched since it was hidden comes back.
{
  const cols = new Set((db.prepare("PRAGMA table_info(repo_baselines)").all() as { name: string }[]).map((c) => c.name));
  if (!cols.has("touched_at")) db.exec("ALTER TABLE repo_baselines ADD COLUMN touched_at INTEGER");
  if (!cols.has("hidden_at")) db.exec("ALTER TABLE repo_baselines ADD COLUMN hidden_at INTEGER");
}

// ---- sessions ----

interface SessionRow {
  id: string;
  claude_session_id: string | null;
  cwd: string;
  title: string;
  command: string | null;
  pid: number | null;
  created_at: number;
  status: Session["status"];
  exit_code: number | null;
  ended_at: number | null;
  parent_session_id: string | null;
  host: string | null;
  kind: Session["kind"] | null;
  claude_active: number | null;
  unseen_since: number | null;
  remind_at: number | null;
  last_seen_at: number | null;
  topic_id: string | null;
  coordinator: number | null;
  asleep_since: number | null;
}

function rowToSession(r: SessionRow): Session {
  const s: Session = { id: r.id, cwd: r.cwd, title: r.title, createdAt: r.created_at, status: r.status };
  if (r.claude_session_id) s.claudeSessionId = r.claude_session_id;
  if (r.command) s.command = r.command;
  if (r.pid != null) s.pid = r.pid;
  if (r.exit_code != null) s.exitCode = r.exit_code;
  if (r.ended_at != null) s.endedAt = r.ended_at;
  if (r.parent_session_id) s.parentSessionId = r.parent_session_id;
  if (r.host) s.host = r.host;
  if (r.kind) s.kind = r.kind;
  if (r.claude_active != null) s.claudeActive = r.claude_active === 1;
  if (r.unseen_since != null) s.unseenSince = r.unseen_since;
  if (r.remind_at != null) s.remindAt = r.remind_at;
  if (r.last_seen_at != null) s.lastSeenAt = r.last_seen_at;
  if (r.topic_id) s.topicId = r.topic_id;
  if (r.coordinator === 1) s.coordinator = true;
  if (r.asleep_since != null) s.asleepSince = r.asleep_since;
  return s;
}

const qInsertSession = db.prepare(`
  INSERT INTO sessions (id, claude_session_id, cwd, title, command, pid, created_at, status, exit_code, parent_session_id, host, kind, claude_active, topic_id, coordinator)
  VALUES ($id, $claudeSessionId, $cwd, $title, $command, $pid, $createdAt, $status, $exitCode, $parentSessionId, $host, $kind, $claudeActive, $topicId, $coordinator)`);

export function insertSession(s: Session): void {
  qInsertSession.run({
    $id: s.id,
    $claudeSessionId: s.claudeSessionId ?? null,
    $cwd: s.cwd,
    $title: s.title,
    $command: s.command ?? null,
    $pid: s.pid ?? null,
    $createdAt: s.createdAt,
    $status: s.status,
    $exitCode: s.exitCode ?? null,
    $parentSessionId: s.parentSessionId ?? null,
    $host: s.host ?? null,
    $kind: s.kind ?? null,
    $claudeActive: s.claudeActive === undefined ? null : s.claudeActive ? 1 : 0,
    $topicId: s.topicId ?? null,
    $coordinator: s.coordinator ? 1 : null,
  });
}

const sessionColumns: Record<string, string> = {
  claudeSessionId: "claude_session_id",
  cwd: "cwd",
  title: "title",
  command: "command",
  pid: "pid",
  status: "status",
  exitCode: "exit_code",
  endedAt: "ended_at",
  parentSessionId: "parent_session_id",
  host: "host",
  kind: "kind",
  claudeActive: "claude_active",
  unseenSince: "unseen_since",
  remindAt: "remind_at",
  lastSeenAt: "last_seen_at",
  topicId: "topic_id",
  coordinator: "coordinator",
  asleepSince: "asleep_since",
};

export function updateSession(id: string, patch: Partial<Session>): void {
  const sets: string[] = [];
  const params: Record<string, unknown> = { $id: id };
  for (const [k, v] of Object.entries(patch)) {
    const col = sessionColumns[k];
    if (!col) continue;
    sets.push(`${col} = $${k}`);
    params[`$${k}`] = typeof v === "boolean" ? (v ? 1 : 0) : v ?? null;
  }
  if (patch.status === "exited" && patch.endedAt === undefined) {
    sets.push("ended_at = $endedAt");
    params.$endedAt = Date.now();
  }
  if (!sets.length) return;
  db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = $id`).run(params as any);
}

export function getSession(id: string): Session | undefined {
  const r = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as SessionRow | null;
  return r ? rowToSession(r) : undefined;
}

export function getSessionByClaudeId(claudeSessionId: string): Session | undefined {
  const r = db.prepare("SELECT * FROM sessions WHERE claude_session_id = ? ORDER BY created_at DESC").get(claudeSessionId) as SessionRow | null;
  return r ? rowToSession(r) : undefined;
}

/** Sessions the user has not dismissed, newest first. */
export function listSessions(opts: { status?: Session["status"]; limit?: number } = {}): Session[] {
  const rows = (opts.status
    ? db.prepare("SELECT * FROM sessions WHERE dismissed_at IS NULL AND status = ? ORDER BY created_at DESC LIMIT ?").all(opts.status, opts.limit ?? 1000)
    : db.prepare("SELECT * FROM sessions WHERE dismissed_at IS NULL ORDER BY created_at DESC LIMIT ?").all(opts.limit ?? 1000)) as SessionRow[];
  return rows.map(rowToSession);
}

/** Newest event timestamp per session. "Running" only says a PTY is alive; on a machine with
 * dozens of open sessions this is what says which ones are actually being worked in. */
export function lastEventTimes(): Map<string, number> {
  const rows = db.prepare("SELECT session_id, MAX(ts) AS ts FROM events GROUP BY session_id").all() as { session_id: string; ts: number }[];
  return new Map(rows.map((r) => [r.session_id, r.ts]));
}

export function dismissSession(id: string): void {
  db.prepare("UPDATE sessions SET dismissed_at = ? WHERE id = ?").run(Date.now(), id);
}

/** Record the daemon port a session was launched against, for livePorts(). */
export function setSessionPort(id: string, port: number): void {
  db.prepare("UPDATE sessions SET port = ? WHERE id = ?").run(port, id);
}

/**
 * Distinct daemon ports still named by running sessions. Dismissed sessions count: the rail
 * drops them but the PTY, and the Claude inside it, is still live and still calling.
 */
export function livePorts(): number[] {
  const rows = db.prepare("SELECT DISTINCT port FROM sessions WHERE status = 'running' AND port IS NOT NULL").all() as { port: number }[];
  return rows.map((r) => r.port).filter((p) => Number.isInteger(p) && p > 0 && p < 65536);
}

export function isDismissed(id: string): boolean {
  const r = db.prepare("SELECT dismissed_at FROM sessions WHERE id = ?").get(id) as { dismissed_at: number | null } | null;
  return r?.dismissed_at != null;
}

export function markClosed(id: string): void {
  db.prepare("UPDATE sessions SET closed_at = ? WHERE id = ?").run(Date.now(), id);
}

export function wasClosed(id: string): boolean {
  const r = db.prepare("SELECT closed_at FROM sessions WHERE id = ?").get(id) as { closed_at: number | null } | null;
  return r?.closed_at != null;
}

/** A session brought back: it is running again, under the same row. */
export function reopenSession(id: string): void {
  db.prepare("UPDATE sessions SET status = 'running', exit_code = NULL, ended_at = NULL, closed_at = NULL, pid = NULL WHERE id = ?").run(id);
}

export function getMeta(key: string): string | undefined {
  return (db.prepare("SELECT value FROM meta WHERE key = ?").get(key) as { value: string } | null)?.value;
}

export function setMeta(key: string, value: string): void {
  db.prepare("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

/** Sessions that ended within this stay visible in the rail across a daemon restart. */
export const SESSION_RESTORE_WINDOW_MS = 24 * 60 * 60_000;


// ---- events ----

interface EventRow {
  id: string; session_id: string; claude_session_id: string | null; ts: number; kind: HenryEvent["kind"];
  hook_event: string | null; tool_name: string | null; cwd: string | null; repo: string | null; payload: string;
  severity: HenryEvent["severity"]; rule: string | null; summary: string;
}

function rowToEvent(r: EventRow): HenryEvent {
  return {
    id: r.id, sessionId: r.session_id, claudeSessionId: r.claude_session_id ?? undefined, ts: r.ts, kind: r.kind,
    hookEvent: r.hook_event ?? undefined, toolName: r.tool_name ?? undefined, cwd: r.cwd ?? undefined, repo: r.repo ?? undefined,
    payload: JSON.parse(r.payload), severity: r.severity, rule: r.rule ?? undefined, summary: r.summary,
  };
}

const qInsertEvent = db.prepare(`
  INSERT INTO events (id, session_id, claude_session_id, ts, kind, hook_event, tool_name, cwd, repo, payload, severity, rule, summary)
  VALUES ($id, $sessionId, $claudeSessionId, $ts, $kind, $hookEvent, $toolName, $cwd, $repo, $payload, $severity, $rule, $summary)`);

export function insertEvent(e: HenryEvent): void {
  qInsertEvent.run({
    $id: e.id, $sessionId: e.sessionId, $claudeSessionId: e.claudeSessionId ?? null, $ts: e.ts, $kind: e.kind,
    $hookEvent: e.hookEvent ?? null, $toolName: e.toolName ?? null, $cwd: e.cwd ?? null, $repo: e.repo ?? null,
    $payload: JSON.stringify(e.payload ?? null), $severity: e.severity, $rule: e.rule ?? null, $summary: e.summary,
  });
}

export function listEvents(opts: { sessionId?: string; limit?: number } = {}): HenryEvent[] {
  const limit = opts.limit ?? 500;
  const rows = (opts.sessionId
    ? db.prepare("SELECT * FROM events WHERE session_id = ? ORDER BY ts DESC LIMIT ?").all(opts.sessionId, limit)
    : db.prepare("SELECT * FROM events ORDER BY ts DESC LIMIT ?").all(limit)) as EventRow[];
  return rows.map(rowToEvent);
}

/** A session's latest prompt: when it came, and whether it was spoken in talk mode (hooks.ts
 * marks it). What talk.ts reads at Stop when a restart has taken its own memory of the turn. */
export function lastPrompt(sessionId: string): { ts: number; spoken: boolean } | undefined {
  const row = db
    .prepare("SELECT ts, json_extract(payload, '$.henrySpoken') AS spoken FROM events WHERE session_id = ? AND kind = 'hook' AND hook_event = 'UserPromptSubmit' ORDER BY ts DESC LIMIT 1")
    .get(sessionId) as { ts: number; spoken: number | null } | null;
  return row ? { ts: row.ts, spoken: !!row.spoken } : undefined;
}

/** Every prompt *you* sent since `since`, ascending: the whole basis of human.ts. The ones
 *  Claude Code sent itself (a task finishing, a subagent handing back) are the same hook and
 *  stay in the log, but are not evidence of you; only the head of the text is read to tell. */
export function listPromptTimes(since: number, sessionId?: string): { ts: number; sessionId: string }[] {
  const rows = db
    .prepare(
      `SELECT ts, session_id, substr(json_extract(payload, '$.prompt'), 1, 24) AS head FROM events
       WHERE kind = 'hook' AND hook_event = 'UserPromptSubmit' AND ts >= ? AND (?2 IS NULL OR session_id = ?2) ORDER BY ts ASC`,
    )
    .all(since, sessionId ?? null) as { ts: number; session_id: string; head: string | null }[];
  return rows.filter((r) => !isSyntheticPrompt(r.head ?? undefined)).map((r) => ({ ts: r.ts, sessionId: r.session_id }));
}

/** A session's latest prompts from you, newest first, each cut to `chars`: what a coordinator
 * reads to know what a session was asked. Claude Code's own prompts are left out. */
export function listPrompts(sessionId: string, limit: number, chars = 300): { ts: number; prompt: string }[] {
  const rows = db
    .prepare(
      `SELECT ts, substr(json_extract(payload, '$.prompt'), 1, ?3) AS prompt FROM events
       WHERE session_id = ?1 AND hook_event = 'UserPromptSubmit' ORDER BY ts DESC LIMIT ?2`,
    )
    .all(sessionId, limit * 2, chars) as { ts: number; prompt: string | null }[];
  return rows.filter((r) => r.prompt && !isSyntheticPrompt(r.prompt)).slice(0, limit).map((r) => ({ ts: r.ts, prompt: r.prompt! }));
}

/** A session's last prompt from you, skipping the ones Claude Code sent itself. */
export function lastPromptAt(sessionId: string): number | undefined {
  const rows = db
    .prepare(
      `SELECT ts, substr(json_extract(payload, '$.prompt'), 1, 24) AS head FROM events
       WHERE session_id = ? AND hook_event = 'UserPromptSubmit' ORDER BY ts DESC LIMIT 50`,
    )
    .all(sessionId) as { ts: number; head: string | null }[];
  return rows.find((r) => !isSyntheticPrompt(r.head ?? undefined))?.ts;
}

/** A session's most recent completed calls of the named tools, newest first. */
export function listToolResults(sessionId: string, tools: string[], limit: number): HenryEvent[] {
  if (!tools.length) return [];
  const rows = db
    .prepare(
      `SELECT * FROM events WHERE session_id = ? AND hook_event = 'PostToolUse'
       AND tool_name IN (${tools.map(() => "?").join(",")}) ORDER BY ts DESC LIMIT ?`,
    )
    .all(sessionId, ...tools, limit) as EventRow[];
  return rows.map(rowToEvent);
}

/** Oldest event still in the log; how far back any history claim can honestly reach. */
export function oldestEventTs(): number | undefined {
  const row = db.prepare("SELECT MIN(ts) AS ts FROM events").get() as { ts: number | null } | undefined;
  return row?.ts ?? undefined;
}

// ---- presence: whole minutes you were here (human.ts) ----

const qMarkPresence = db.prepare("INSERT INTO presence (minute, mask) VALUES (?, ?) ON CONFLICT(minute) DO UPDATE SET mask = mask | excluded.mask");

export function markPresence(minutes: number[], mask: number): void {
  if (!minutes.length || !mask) return;
  db.transaction(() => {
    for (const m of minutes) qMarkPresence.run(m, mask);
  })();
}

export function listPresence(since: number): { minute: number; mask: number }[] {
  return db.prepare("SELECT minute, mask FROM presence WHERE minute >= ? ORDER BY minute ASC").all(since) as { minute: number; mask: number }[];
}

export function oldestPresenceMinute(): number | undefined {
  const row = db.prepare("SELECT MIN(minute) AS m FROM presence").get() as { m: number | null } | undefined;
  return row?.m ?? undefined;
}

// ---- flags ----

interface FlagRow { id: string; event_id: string; session_id: string; ts: number; severity: Flag["severity"]; rule: string; summary: string; read: number }

function rowToFlag(r: FlagRow): Flag {
  return { id: r.id, eventId: r.event_id, sessionId: r.session_id, ts: r.ts, severity: r.severity, rule: r.rule, summary: r.summary, read: !!r.read };
}

export function insertFlag(f: Flag): void {
  db.prepare("INSERT INTO flags (id, event_id, session_id, ts, severity, rule, summary, read) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
    .run(f.id, f.eventId, f.sessionId, f.ts, f.severity, f.rule, f.summary, f.read ? 1 : 0);
}

export function listFlags(opts: { sessionId?: string; unreadOnly?: boolean; limit?: number } = {}): Flag[] {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (opts.sessionId) { where.push("session_id = ?"); params.push(opts.sessionId); }
  if (opts.unreadOnly) where.push("read = 0");
  const sql = `SELECT * FROM flags ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC LIMIT ?`;
  return (db.prepare(sql).all(...params, opts.limit ?? 500) as FlagRow[]).map(rowToFlag);
}

export function markFlagsRead(ids: string[]): void {
  if (!ids.length) return;
  const q = db.prepare("UPDATE flags SET read = 1 WHERE id = ?");
  db.transaction(() => { for (const id of ids) q.run(id); })();
}

// ---- attention ----

interface AttentionRow { id: string; session_id: string; ts: number; message: string; deadline: number; done: Attention["done"] | null; done_at: number | null }

function rowToAttention(r: AttentionRow): Attention {
  return { id: r.id, sessionId: r.session_id, ts: r.ts, message: r.message, deadline: r.deadline, done: r.done ?? undefined, doneAt: r.done_at ?? undefined };
}

export function upsertAttention(a: Attention): void {
  db.prepare(`INSERT INTO attention (id, session_id, ts, message, deadline, done, done_at) VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET done = excluded.done, done_at = excluded.done_at, deadline = excluded.deadline`)
    .run(a.id, a.sessionId, a.ts, a.message, a.deadline, a.done ?? null, a.doneAt ?? null);
}

/** Live asks, oldest first: a daemon restart picks up where it left off. */
export function listOpenAttention(): Attention[] {
  return (db.prepare("SELECT * FROM attention WHERE done IS NULL ORDER BY ts ASC").all() as AttentionRow[]).map(rowToAttention);
}

// ---- folders ----

/** A folder as this daemon keeps it: `peer` is the machine by its name here, `machine` its key when
 * it came from elsewhere. Deleted ones stay, as `gone`. */
export interface FolderRow {
  id: string;
  name: string;
  parentId?: string;
  pos: number;
  cwd?: string;
  peer?: string;
  machine?: string;
  private?: boolean;
  gone?: boolean;
  into?: string;
  stamp: number;
  placed: number;
}

type FolderSql = { id: string; name: string; parent_id: string | null; pos: number; cwd: string | null; peer: string | null; machine: string | null; private: number; gone: number; gone_into: string | null; stamp: number; placed: number };

export function folderRows(): FolderRow[] {
  return (db.prepare("SELECT * FROM folders ORDER BY pos, id").all() as FolderSql[]).map((r) => ({
    id: r.id,
    name: r.name,
    parentId: r.parent_id ?? undefined,
    pos: r.pos,
    cwd: r.cwd ?? undefined,
    peer: r.peer ?? undefined,
    machine: r.machine ?? undefined,
    private: r.private === 1 || undefined,
    gone: r.gone === 1 || undefined,
    into: r.gone_into ?? undefined,
    stamp: r.stamp,
    placed: r.placed,
  }));
}

export function putFolder(f: FolderRow): void {
  db.prepare(
    `INSERT INTO folders (id, name, parent_id, pos, cwd, peer, machine, private, gone, gone_into, stamp, placed) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET name = excluded.name, parent_id = excluded.parent_id, pos = excluded.pos, cwd = excluded.cwd, peer = excluded.peer,
       machine = excluded.machine, private = excluded.private, gone = excluded.gone, gone_into = excluded.gone_into, stamp = excluded.stamp, placed = excluded.placed`,
  ).run(f.id, f.name, f.parentId ?? null, f.pos, f.cwd ?? null, f.peer ?? null, f.machine ?? null, f.private ? 1 : 0, f.gone ? 1 : 0, f.into ?? null, f.stamp, f.placed);
}

/** `folderId` "" is a session taken out of folders: kept, so that it stays out on every machine. */
export interface FiledRow {
  sessionId: string;
  folderId: string;
  pos: number;
  stamp: number;
}

export function filedRows(): FiledRow[] {
  return (db.prepare("SELECT * FROM filed").all() as { session_id: string; folder_id: string; pos: number; stamp: number }[]).map((r) => ({ sessionId: r.session_id, folderId: r.folder_id, pos: r.pos, stamp: r.stamp }));
}

export function putFiled(rows: FiledRow[]): void {
  const q = db.prepare("INSERT INTO filed (session_id, folder_id, pos, stamp) VALUES (?, ?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET folder_id = excluded.folder_id, pos = excluded.pos, stamp = excluded.stamp");
  db.transaction(() => rows.forEach((r) => q.run(r.sessionId, r.folderId, r.pos, r.stamp)))();
}

/** This machine's sessions in a folder that you have not closed for good. */
export function filedSessions(): Session[] {
  return (db.prepare("SELECT s.* FROM sessions s JOIN filed f ON f.session_id = s.id WHERE f.folder_id <> '' AND s.dismissed_at IS NULL").all() as SessionRow[]).map(rowToSession);
}

// ---- topics ----

export interface TopicRow{ id: string; name: string; brief: string; created_at: number; updated_at: number; closed_at: number | null }
export interface TopicNoteRow { id: string; topic_id: string; text: string; ts: number; expires_at: number | null }
export interface TopicSuggestionRow { topic_id: string; session_id: string; reason: string; ts: number; dismissed_at: number | null }

export function listOpenTopics(): TopicRow[] {
  return db.prepare("SELECT * FROM topics WHERE closed_at IS NULL ORDER BY created_at ASC").all() as TopicRow[];
}

export function insertTopic(t: { id: string; name: string; brief: string; createdAt: number }): void {
  db.prepare("INSERT INTO topics (id, name, brief, created_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(t.id, t.name, t.brief, t.createdAt, t.createdAt);
}

export function updateTopic(id: string, patch: { name?: string; brief?: string }, ts: number): void {
  if (patch.name !== undefined) db.prepare("UPDATE topics SET name = ?, updated_at = ? WHERE id = ?").run(patch.name, ts, id);
  if (patch.brief !== undefined) db.prepare("UPDATE topics SET brief = ?, updated_at = ? WHERE id = ?").run(patch.brief, ts, id);
}

export function closeTopic(id: string, ts: number): void {
  db.prepare("UPDATE topics SET closed_at = ? WHERE id = ?").run(ts, id);
}

/** Notes that have not expired, oldest first. */
export function listTopicNotes(now: number): TopicNoteRow[] {
  return db.prepare("SELECT * FROM topic_notes WHERE expires_at IS NULL OR expires_at > ? ORDER BY ts ASC").all(now) as TopicNoteRow[];
}

export function insertTopicNote(n: { id: string; topicId: string; text: string; ts: number; expiresAt?: number }): void {
  db.prepare("INSERT INTO topic_notes (id, topic_id, text, ts, expires_at) VALUES (?, ?, ?, ?, ?)").run(n.id, n.topicId, n.text, n.ts, n.expiresAt ?? null);
}

export function deleteTopicNote(id: string): void {
  db.prepare("DELETE FROM topic_notes WHERE id = ?").run(id);
}

export function listTopicSuggestions(): TopicSuggestionRow[] {
  return db.prepare("SELECT * FROM topic_suggestions ORDER BY ts ASC").all() as TopicSuggestionRow[];
}

/** A dismissed suggestion stays dismissed: raising it again changes nothing. */
export function upsertTopicSuggestion(s: { topicId: string; sessionId: string; reason: string; ts: number }): void {
  db.prepare(`INSERT INTO topic_suggestions (topic_id, session_id, reason, ts) VALUES (?, ?, ?, ?)
    ON CONFLICT(topic_id, session_id) DO UPDATE SET reason = excluded.reason, ts = excluded.ts WHERE dismissed_at IS NULL`)
    .run(s.topicId, s.sessionId, s.reason, s.ts);
}

export function dismissTopicSuggestion(topicId: string, sessionId: string, ts: number): void {
  db.prepare("UPDATE topic_suggestions SET dismissed_at = ? WHERE topic_id = ? AND session_id = ?").run(ts, topicId, sessionId);
}

/** Every open suggestion for a session: it joined a topic, so none of them is a question any more. */
export function clearTopicSuggestions(sessionId: string): void {
  db.prepare("DELETE FROM topic_suggestions WHERE session_id = ? AND dismissed_at IS NULL").run(sessionId);
}

// ---- mail ----

interface MailRow {
  id: string; ts: number; from_id: string; from_title: string; from_machine: string | null; to_id: string; to_title: string;
  to_machine: string | null; text: string; state: Mail["state"]; done_at: number | null; note: string | null; notice: number;
}

const rowToMail = (r: MailRow): Mail => ({
  id: r.id, ts: r.ts, from: r.from_id, fromTitle: r.from_title, fromMachine: r.from_machine ?? undefined, to: r.to_id, toTitle: r.to_title,
  toMachine: r.to_machine ?? undefined, text: r.text, state: r.state, doneAt: r.done_at ?? undefined, note: r.note ?? undefined, notice: r.notice ? true : undefined,
});

export function insertMail(m: Mail): void {
  db.prepare("INSERT INTO mail (id, ts, from_id, from_title, from_machine, to_id, to_title, to_machine, text, state, done_at, note, notice) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    m.id, m.ts, m.from, m.fromTitle, m.fromMachine ?? null, m.to, m.toTitle, m.toMachine ?? null, m.text, m.state, m.doneAt ?? null, m.note ?? null, m.notice ? 1 : 0,
  );
}

export function setMailState(id: string, state: Mail["state"], doneAt: number, note?: string): void {
  db.prepare("UPDATE mail SET state = ?, done_at = ?, note = ? WHERE id = ?").run(state, doneAt, note ?? null, id);
}

/** Everything Henry still owes someone, oldest first; one session's own when `to` is given. */
export function waitingMail(to?: string): Mail[] {
  return (db.prepare("SELECT * FROM mail WHERE state = 'waiting' AND (?1 IS NULL OR (to_id = ?1 AND to_machine IS NULL)) ORDER BY ts, rowid").all(to ?? null) as MailRow[]).map(rowToMail);
}

/** What a session here received and sent, newest first. */
export function mailOf(sessionId: string, limit: number): Mail[] {
  return (
    db
      .prepare("SELECT * FROM mail WHERE (to_id = ?1 AND to_machine IS NULL) OR (from_id = ?1 AND from_machine IS NULL) ORDER BY ts DESC, rowid DESC LIMIT ?2")
      .all(sessionId, limit) as MailRow[]
  ).map(rowToMail);
}

/** How many messages a session here was given since `since`. */
export function mailDeliveredSince(to: string, since: number): number {
  return (db.prepare("SELECT COUNT(*) AS n FROM mail WHERE to_id = ? AND to_machine IS NULL AND state = 'delivered' AND done_at >= ?").get(to, since) as { n: number }).n;
}

export function pruneMail(before: number): number {
  return db.prepare("DELETE FROM mail WHERE state != 'waiting' AND ts < ?").run(before).changes;
}

// ---- repo baselines ----

export interface RepoBaseline { sessionId: string; repoPath: string; baselineSha: string; firstSeen: number; touchedAt?: number; hiddenAt?: number }

interface BaselineRow { session_id: string; repo_path: string; baseline_sha: string; first_seen: number; touched_at: number | null; hidden_at: number | null }

function toBaseline(r: BaselineRow): RepoBaseline {
  const b: RepoBaseline = { sessionId: r.session_id, repoPath: r.repo_path, baselineSha: r.baseline_sha, firstSeen: r.first_seen };
  if (r.touched_at != null) b.touchedAt = r.touched_at;
  if (r.hidden_at != null) b.hiddenAt = r.hidden_at;
  return b;
}

export function upsertBaseline(b: RepoBaseline): void {
  db.prepare("INSERT OR IGNORE INTO repo_baselines (session_id, repo_path, baseline_sha, first_seen, touched_at) VALUES (?, ?, ?, ?, ?)")
    .run(b.sessionId, b.repoPath, b.baselineSha, b.firstSeen, b.touchedAt ?? b.firstSeen);
}

export function getBaseline(sessionId: string, repoPath: string): RepoBaseline | undefined {
  const r = db.prepare("SELECT * FROM repo_baselines WHERE session_id = ? AND repo_path = ?").get(sessionId, repoPath) as BaselineRow | null;
  return r ? toBaseline(r) : undefined;
}

/** The session named a path in this repo at `ts`. */
export function touchBaseline(sessionId: string, repoPath: string, ts: number): void {
  db.prepare("UPDATE repo_baselines SET touched_at = ? WHERE session_id = ? AND repo_path = ?").run(ts, sessionId, repoPath);
}

/** Hide the repo from this session's files tree until the session touches it again. */
export function hideBaseline(sessionId: string, repoPath: string, ts: number): void {
  db.prepare("UPDATE repo_baselines SET hidden_at = ? WHERE session_id = ? AND repo_path = ?").run(ts, sessionId, repoPath);
}

export function listBaselines(sessionId: string): RepoBaseline[] {
  const rows = db.prepare("SELECT * FROM repo_baselines WHERE session_id = ? ORDER BY first_seen").all(sessionId) as BaselineRow[];
  return rows.map(toBaseline);
}

/**
 * Baselines of the sessions still worth watching: the rail's restore set (not dismissed, and
 * either alive or young enough to come back exited). git.start() rebuilds its in-memory
 * session→repo map from these, so a daemon restart does not zero "repos touched"; every
 * older session is left out rather than attaching watchers to repos nobody is in.
 */
export function listLiveBaselines(): RepoBaseline[] {
  const rows = db
    .prepare(`SELECT b.* FROM repo_baselines b JOIN sessions s ON s.id = b.session_id
              WHERE s.dismissed_at IS NULL AND (s.status != 'exited' OR COALESCE(s.ended_at, s.created_at) >= ?)
              ORDER BY b.first_seen`)
    .all(Date.now() - SESSION_RESTORE_WINDOW_MS) as BaselineRow[];
  return rows.map(toBaseline);
}

// ---- usage ----

export function insertUsageSnapshot(json: unknown, ts = Date.now()): void {
  db.prepare("INSERT INTO usage_snapshots (ts, json) VALUES (?, ?)").run(ts, JSON.stringify(json));
}

export function latestUsageSnapshot<T = unknown>(): { ts: number; json: T } | undefined {
  const r = db.prepare("SELECT ts, json FROM usage_snapshots ORDER BY ts DESC LIMIT 1").get() as { ts: number; json: string } | null;
  return r ? { ts: r.ts, json: JSON.parse(r.json) as T } : undefined;
}

export function upsertSessionUsage(sessionId: string, u: SessionUsage): void {
  db.prepare(`INSERT INTO session_usage (session_id, input_tokens, output_tokens, cache_read, cache_write, cost_usd, model, context_tokens, context_window)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(session_id) DO UPDATE SET input_tokens = excluded.input_tokens, output_tokens = excluded.output_tokens,
      cache_read = excluded.cache_read, cache_write = excluded.cache_write, cost_usd = excluded.cost_usd, model = excluded.model,
      context_tokens = excluded.context_tokens, context_window = excluded.context_window`)
    .run(sessionId, u.inputTokens, u.outputTokens, u.cacheRead, u.cacheWrite, u.costUsd, u.model ?? null, u.contextTokens ?? null, u.contextWindow ?? null);
}

// ---- retention ----

export interface PruneCounts {
  events: number;
  flags: number;
  snapshots: number;
  presence: number;
  attention: number;
}

/**
 * Drop history older than `days` (0 keeps everything). Sessions are never swept: the rail owns
 * their lifetime, and an old session with no events still costs one row. Deleted pages go on
 * the freelist and get reused; the file only shrinks when a quarter of it is free, which the
 * caller pays for at most once per sweep.
 */
export function pruneHistory(days: number): PruneCounts | undefined {
  if (!Number.isFinite(days) || days <= 0) return undefined;
  const cutoff = Date.now() - days * 24 * 60 * 60_000;
  const del = (table: string) => db.prepare(`DELETE FROM ${table} WHERE ts < ?`).run(cutoff).changes;
  const counts = db.transaction((): PruneCounts => ({
    events: del("events"),
    flags: del("flags"),
    // A live ask outlives the window by its deadline, never by its age.
    attention: db.prepare("DELETE FROM attention WHERE ts < ? AND done IS NOT NULL").run(cutoff).changes,
    // The newest snapshot is the live 7d usage; keep it however old it is.
    snapshots: db.prepare("DELETE FROM usage_snapshots WHERE ts < ? AND ts <> (SELECT MAX(ts) FROM usage_snapshots)").run(cutoff).changes,
    presence: db.prepare("DELETE FROM presence WHERE minute < ?").run(cutoff).changes,
  }))();
  const total = counts.events + counts.flags + counts.snapshots + counts.presence + counts.attention;
  if (total) {
    try {
      const free = (db.prepare("PRAGMA freelist_count").get() as { freelist_count: number }).freelist_count;
      const pages = (db.prepare("PRAGMA page_count").get() as { page_count: number }).page_count;
      if (pages > 0 && free / pages > 0.25) db.exec("VACUUM");
    } catch (e) {
      console.error("[db] vacuum failed:", e);
    }
  }
  return counts;
}

interface SessionUsageRow {
  session_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read: number;
  cache_write: number;
  cost_usd: number;
  model: string | null;
  context_tokens: number | null;
  context_window: number | null;
}

function rowToUsage(r: SessionUsageRow): SessionUsage {
  const u: SessionUsage = { inputTokens: r.input_tokens, outputTokens: r.output_tokens, cacheRead: r.cache_read, cacheWrite: r.cache_write, costUsd: r.cost_usd, model: r.model ?? undefined };
  if (r.context_tokens != null) u.contextTokens = r.context_tokens;
  if (r.context_window != null) u.contextWindow = r.context_window;
  return u;
}

export function listSessionUsage(): Record<string, SessionUsage> {
  const out: Record<string, SessionUsage> = {};
  for (const r of db.prepare("SELECT * FROM session_usage").all() as SessionUsageRow[]) out[r.session_id] = rowToUsage(r);
  return out;
}

export function getSessionUsage(sessionId: string): SessionUsage | undefined {
  const r = db.prepare("SELECT * FROM session_usage WHERE session_id = ?").get(sessionId) as SessionUsageRow | null;
  return r ? rowToUsage(r) : undefined;
}
