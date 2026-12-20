// Tails ~/.claude/projects/<slug>/<claude_session_id>.jsonl for per-session token totals
// (db.upsertSessionUsage -> {type:"usage:update"}) and subagent (sidechain) transitions.
// The transcript_path from a hook payload is authoritative; otherwise the path is derived
// from the session cwd the same way Claude Code does (every "/" and "." becomes "-").
//
// One API message is written as several JSONL lines (one per content block, same
// message.id, identical usage), so usage is counted once per message id.
import { closeSync, existsSync, openSync, readSync, realpathSync, statSync, watch, type FSWatcher } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { HenryEvent, Session, SessionUsage, Usage } from "@henry/shared";
import * as activity from "./activity";
import * as db from "./db";
import { broadcast } from "./server";
import { sessions } from "./sessions";

const POLL_MS = 2000;
const BROADCAST_THROTTLE_MS = 2000;
const MAX_SEEN_IDS = 5000;
/** Most a single tick reads; the rest follows through the event loop. */
const READ_CHUNK_BYTES = 1 << 20;

/** USD per million tokens: [input, output]. Cache read = 10% of input, cache write = 125% of input. */
const PRICES: Record<string, [number, number]> = {
  opus: [5, 25],
  sonnet: [2, 10],
  fable: [10, 50],
  haiku: [1, 5],
};

export function priceFor(model: string | undefined): [number, number] {
  const m = (model ?? "").toLowerCase();
  for (const key of Object.keys(PRICES)) if (m.includes(key)) return PRICES[key];
  return PRICES.opus;
}

export function estimateCost(u: Pick<SessionUsage, "inputTokens" | "outputTokens" | "cacheRead" | "cacheWrite">, model?: string): number {
  const [inP, outP] = priceFor(model);
  const perTok = 1 / 1_000_000;
  return (u.inputTokens * inP + u.outputTokens * outP + u.cacheRead * inP * 0.1 + u.cacheWrite * inP * 1.25) * perTok;
}

export function claudeConfigDir(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

/** Claude Code's project slug: the absolute cwd with "/" and "." (and on Windows "\" and ":")
 * replaced by "-", so `C:\Users\me\code\app` is `C--Users-me-code-app`. */
export function projectSlug(cwd: string): string {
  return cwd.replace(/[/\\:.]/g, "-");
}

/** Claude Code names the project by the directory itself, so a cwd reached through a symlink is resolved first. */
export function transcriptPathFor(cwd: string, claudeSessionId: string): string {
  let real = cwd;
  try {
    real = realpathSync.native(cwd);
  } catch {
    // Gone: its transcript may still be there, under the name it had.
  }
  const at = (dir: string) => join(claudeConfigDir(), "projects", projectSlug(dir), `${claudeSessionId}.jsonl`);
  return real !== cwd && !existsSync(at(real)) && existsSync(at(cwd)) ? at(cwd) : at(real);
}

interface Tail {
  sessionId: string;
  path: string;
  offset: number;
  partial: string;
  watcher?: FSWatcher;
  timer: ReturnType<typeof setInterval>;
  /** Totals carried over from an earlier transcript of the same Henry session (e.g. after /clear). */
  base: Totals;
  totals: Totals;
  model?: string;
  /** Context occupancy after the latest main-chain assistant message (subagent lines excluded). */
  context?: number;
  seen: Set<string>;
  inSidechain: boolean;
  reading: boolean;
  /** The file has been read to its end at least once, or is not written yet. */
  current: boolean;
}

interface Totals {
  inputTokens: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
}

const zero = (): Totals => ({ inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 });

const tails = new Map<string, Tail>();

/** Values the statusline reported for a session; cost from Claude Code wins over our estimate. */
interface StatuslineHint {
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  model?: string;
  contextTokens?: number;
  contextWindow?: number;
}
const hints = new Map<string, StatuslineHint>();

/** Start (or switch) tailing for a session. `transcriptPath` from a hook payload wins over the derived path. */
export function startTailing(session: Session, transcriptPath?: string): void {
  const claudeId = session.claudeSessionId;
  const path = transcriptPath || (claudeId ? transcriptPathFor(session.cwd, claudeId) : undefined);
  if (!path) return;
  const existing = tails.get(session.id);
  // A path worked out from the cwd never replaces the one Claude Code gave for the same conversation.
  if (existing && (existing.path === path || (!transcriptPath && basename(existing.path) === `${claudeId}.jsonl`))) return;
  let base = zero();
  if (existing) {
    base = sum(existing.base, existing.totals);
    stopTailing(session.id);
  }
  const tail: Tail = {
    sessionId: session.id,
    path,
    offset: 0,
    partial: "",
    timer: setInterval(() => tick(tail), POLL_MS),
    base,
    totals: zero(),
    seen: new Set(),
    inSidechain: false,
    reading: false,
    current: false,
  };
  tails.set(session.id, tail);
  console.log(`[transcript] tailing ${path} for ${session.id.slice(0, 8)}`);
  tick(tail);
}

export function stopTailing(sessionId: string): void {
  const tail = tails.get(sessionId);
  if (!tail) return;
  tick(tail);
  clearInterval(tail.timer);
  tail.watcher?.close();
  tails.delete(sessionId);
}

/** Read what has been written so far. The Stop hook calls this first, so a task backgrounded
 * just before the turn ended is known when the turn's end is read (activity.ts). */
export function catchUp(sessionId: string): void {
  const tail = tails.get(sessionId);
  if (tail) tick(tail);
}

export function isTailing(sessionId: string): boolean {
  return tails.has(sessionId);
}

/** Whether what its transcript says about work left running is known (sleep.ts waits for it). */
export function readThrough(sessionId: string): boolean {
  return tails.get(sessionId)?.current === true;
}

/**
 * At boot: a session parked on a long test sends no hook until the test ends, so waiting for one
 * to start its tail would leave that test unknown, and the session looking safe to put to sleep.
 * The path is the one its last hook gave, as it would be for a tail a hook started.
 */
export function resume(): void {
  for (const s of sessions.list()) {
    if (s.peer || s.status !== "running" || s.asleepSince || !s.claudeSessionId) continue;
    let path: string | undefined;
    for (const e of db.listEvents({ sessionId: s.id, limit: 50 })) {
      const p = (e.payload as { transcript_path?: unknown } | undefined)?.transcript_path;
      if (typeof p === "string" && p) {
        path = p;
        break;
      }
    }
    try {
      startTailing(s, path);
    } catch (e) {
      console.error(`[transcript] could not tail ${s.id.slice(0, 8)}: ${(e as Error).message}`);
    }
  }
}

export function stats(): Record<string, number> {
  let seen = 0, watchers = 0;
  for (const t of tails.values()) {
    seen += t.seen.size;
    if (t.watcher) watchers++;
  }
  return { transcriptTails: tails.size, transcriptWatchers: watchers, transcriptSeenIds: seen, statuslineHints: hints.size };
}

/** Where this session's conversation is written (history.ts reads it). A hook-supplied path
 * wins, as it does for tailing; otherwise it is derived from the cwd the way Claude Code does. */
export function transcriptPathOf(session: Session): string | undefined {
  const tail = tails.get(session.id);
  if (tail) return tail.path;
  return session.claudeSessionId ? transcriptPathFor(session.cwd, session.claudeSessionId) : undefined;
}

/** Merge what the statusline knows about a session (its cost is authoritative). */
export function noteStatuslineUsage(sessionId: string, hint: StatuslineHint): void {
  hints.set(sessionId, { ...hints.get(sessionId), ...hint });
  writeUsage(sessionId);
}

/** When a row last changed, statusline or transcript. The snapshot row's own stamp lags now
 * that a statusline post only writes one when the windows move (hooks.ts). */
let lastUpdatedAt = 0;

/** The Usage object every window sees: latest statusline snapshot + per-session rows. */
export function currentUsage(): Usage {
  const snapshot = db.latestUsageSnapshot<Usage>();
  const usage: Usage = snapshot?.json ?? { perSession: {}, updatedAt: 0 };
  usage.perSession = db.listSessionUsage();
  usage.updatedAt = Math.max(usage.updatedAt, lastUpdatedAt);
  return usage;
}

// A window used to be sent the whole table every time any row moved: with dozens of sessions
// that was ~25 KB every two seconds, all day, to every window and phone, for one changed
// number. Now a changed row goes out on its own (usage:session), coalesced per throttle
// window; the table only travels with the 7d window, which moves rarely (broadcastWindows).
const dirty = new Set<string>();
let flushTimer: ReturnType<typeof setTimeout> | undefined;
let lastFlush = 0;

function noteRowChanged(sessionId: string): void {
  dirty.add(sessionId);
  if (flushTimer) return;
  const due = Math.max(0, lastFlush + BROADCAST_THROTTLE_MS - Date.now());
  flushTimer = setTimeout(flushRows, due);
}

function flushRows(): void {
  flushTimer = undefined;
  lastFlush = Date.now();
  const ids = [...dirty];
  dirty.clear();
  for (const sessionId of ids) {
    const usage = db.getSessionUsage(sessionId);
    if (usage) broadcast({ type: "usage:session", sessionId, usage, updatedAt: lastUpdatedAt });
  }
}

/** The 7d window moved: every window gets the table, rows included. */
export function broadcastWindows(): void {
  if (flushTimer) clearTimeout(flushTimer);
  flushTimer = undefined;
  dirty.clear();
  lastFlush = Date.now();
  broadcast({ type: "usage:update", usage: currentUsage() });
}

// ---- internals ----

function sum(a: Totals, b: Totals): Totals {
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheRead: a.cacheRead + b.cacheRead,
    cacheWrite: a.cacheWrite + b.cacheWrite,
  };
}

const sameRow = (a: SessionUsage, b: SessionUsage): boolean =>
  a.inputTokens === b.inputTokens &&
  a.outputTokens === b.outputTokens &&
  a.cacheRead === b.cacheRead &&
  a.cacheWrite === b.cacheWrite &&
  a.costUsd === b.costUsd &&
  a.model === b.model &&
  a.contextTokens === b.contextTokens &&
  a.contextWindow === b.contextWindow;

/** Store the session's row and queue it for windows; a row that did not move is left alone. */
function writeUsage(sessionId: string): void {
  const tail = tails.get(sessionId);
  const hint = hints.get(sessionId);
  const totals = tail ? sum(tail.base, tail.totals) : undefined;
  const hasTranscript = !!totals && (totals.inputTokens || totals.outputTokens || totals.cacheRead || totals.cacheWrite);
  const prev = db.getSessionUsage(sessionId);
  const model = tail?.model ?? hint?.model ?? prev?.model;
  const row: SessionUsage = hasTranscript
    ? { ...totals!, costUsd: 0, model }
    : {
        inputTokens: hint?.inputTokens ?? 0,
        outputTokens: hint?.outputTokens ?? 0,
        cacheRead: 0,
        cacheWrite: 0,
        costUsd: 0,
        model,
      };
  row.costUsd = hint?.costUsd ?? estimateCost(row, model);
  // The transcript sees every turn; the statusline fills in until the first one lands (and after /clear).
  const context = tail?.context ?? hint?.contextTokens;
  if (context !== undefined) row.contextTokens = context;
  const window = hint?.contextWindow ?? prev?.contextWindow;
  if (window !== undefined) row.contextWindow = window;
  if (prev && sameRow(prev, row)) return;
  db.upsertSessionUsage(sessionId, row);
  lastUpdatedAt = Date.now();
  noteRowChanged(sessionId);
}

function ensureWatcher(tail: Tail): void {
  if (tail.watcher || !existsSync(tail.path)) return;
  try {
    tail.watcher = watch(tail.path, () => tick(tail));
    tail.watcher.on("error", () => {
      tail.watcher?.close();
      tail.watcher = undefined;
    });
  } catch {
    // poll fallback covers it
  }
}

function tick(tail: Tail): void {
  if (tail.reading) return;
  tail.reading = true;
  // Set when this pass stopped at the chunk cap with more file behind it.
  let more = false;
  try {
    let size: number;
    try {
      size = statSync(tail.path).size;
    } catch {
      tail.current = true;
      return; // not written yet
    }
    ensureWatcher(tail);
    if (size < tail.offset) {
      // truncated / rewritten: start over
      tail.offset = 0;
      tail.partial = "";
      tail.totals = zero();
      tail.context = undefined;
      tail.seen.clear();
    }
    if (size === tail.offset) {
      tail.current = true;
      return;
    }
    const fd = openSync(tail.path, "r");
    let changed = false;
    try {
      // A cold start reads from byte 0, and transcripts reach tens of MB: one allocation and
      // a JSON.parse per line would stall the daemon (hooks and the WS with it) for as long
      // as that takes. Take a chunk per pass and come back through the event loop.
      const want = Math.min(size - tail.offset, READ_CHUNK_BYTES);
      more = want < size - tail.offset;
      const buf = Buffer.alloc(want);
      const n = readSync(fd, buf, 0, want, tail.offset);
      tail.offset += n;
      const text = tail.partial + buf.toString("utf8", 0, n);
      const lines = text.split("\n");
      tail.partial = lines.pop() ?? "";
      for (const line of lines) if (line.trim() && handleLine(tail, line)) changed = true;
    } finally {
      closeSync(fd);
    }
    if (!more) tail.current = true;
    if (changed) writeUsage(tail.sessionId);
  } catch (e) {
    console.error(`[transcript] ${basename(tail.path)}: ${(e as Error).message}`);
  } finally {
    tail.reading = false;
    // Checked at fire time, not now: stopTailing() flushes with a final tick before it drops
    // the tail, so a follow-up scheduled here must not outlive it.
    if (more) setTimeout(() => tails.get(tail.sessionId) === tail && tick(tail), 0);
  }
}

interface TranscriptLine {
  type?: string;
  uuid?: string;
  requestId?: string;
  isSidechain?: boolean;
  agentId?: string;
  /** `/rename` writes {type:"custom-title", customTitle}. */
  customTitle?: string;
  /** `/bg` ends a transcript with {type:"continued-in", continuedInSessionId}: the conversation
   * goes on as that Claude session, run by Claude Code itself, while this terminal shows it. */
  continuedInSessionId?: string;
  /** {type:"system"} lines carry a subtype; "compact_boundary" is the one that matters here. */
  subtype?: string;
  compactMetadata?: { postTokens?: number };
  timestamp?: string;
  /** {type:"queue-operation"} lines: what Claude Code queued for the model, task notifications included. */
  operation?: string;
  content?: unknown;
  /** Claude Code's own account of a tool call, beside the tool_result. */
  toolUseResult?: { backgroundTaskId?: unknown; status?: unknown };
  message?: {
    id?: string;
    model?: string;
    /** Blocks; a "user" line carries the tool_result answering each tool_use. */
    content?: unknown;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
    };
  };
}

/** Whoever wants a session's own words as they are written (talk.ts reads them out). Injected,
 * so this module stays clear of the voice. */
let said: ((sessionId: string, text: string, at: number) => void) | undefined;
export function onAssistantText(cb: typeof said): void {
  said = cb;
}

/**
 * The conversation moved to Claude Code's background host (`/bg`) as another Claude session. Its
 * hooks carry that id and no HENRY_SESSION, so without this they would make an "external" row of
 * their own while this one went quiet, and mail for it never arrived. This row is still where it is
 * shown and typed into: it takes the new id, the external row goes, and the new transcript is read.
 */
function continued(tail: Tail, claudeId: string): void {
  if (!/^[\w-]{8,64}$/.test(claudeId)) return;
  const s = sessions.get(tail.sessionId);
  if (!s || s.claudeSessionId === claudeId) return;
  sessions.bindClaudeSession(s.id, claudeId);
  for (const x of sessions.list()) {
    if (x.id === s.id || x.peer || x.command !== "external" || x.claudeSessionId !== claudeId) continue;
    sessions.kill(x.id); // ends it
    sessions.kill(x.id); // and takes its row away
  }
  console.log(`[transcript] ${s.id.slice(0, 8)} continued as ${claudeId.slice(0, 8)} (/bg)`);
  // Not from inside this read of the old file.
  const next = join(dirname(tail.path), `${claudeId}.jsonl`);
  setTimeout(() => {
    const now = sessions.get(s.id);
    if (now?.claudeSessionId === claudeId) startTailing(now, next);
  }, 0);
}

/** Returns true when usage totals changed. */
function handleLine(tail: Tail, raw: string): boolean {
  let line: TranscriptLine;
  try {
    line = JSON.parse(raw);
  } catch {
    return false;
  }
  if (!line || typeof line !== "object") return false;
  noteSidechain(tail, line);
  if (line.type === "custom-title" && typeof line.customTitle === "string") sessions.setTitle(tail.sessionId, line.customTitle);
  if (line.type === "continued-in" && typeof line.continuedInSessionId === "string") continued(tail, line.continuedInSessionId);
  if (line.type === "user") noteToolResults(tail, line);
  if (line.type === "queue-operation" && line.operation === "enqueue" && typeof line.content === "string") noteTaskEnded(tail, line);
  // A compaction rewrites the window without making an API call, so the reading below would
  // stay at the pre-compact high until the next turn. postTokens is the size afterwards.
  if (line.type === "system" && line.subtype === "compact_boundary" && line.isSidechain !== true) {
    const post = line.compactMetadata?.postTokens;
    if (typeof post !== "number") return false;
    tail.context = post;
    return true;
  }
  if (line.type !== "assistant") return false;
  if (line.isSidechain !== true && Array.isArray(line.message?.content)) {
    for (const block of line.message.content as { type?: unknown; text?: unknown; name?: unknown }[]) {
      if (block?.type === "text" && typeof block.text === "string") said?.(tail.sessionId, block.text, lineTime(line));
      // Also said by its PreToolUse, which a restart replays only if it is among the last few hooks.
      if (block?.type === "tool_use" && typeof block.name === "string") activity.toolCalled(tail.sessionId, block.name, lineTime(line));
    }
  }
  const usage = line.message?.usage;
  if (!usage) return false;
  if (line.isSidechain !== true) {
    tail.context = (usage.input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0);
  }
  const key = line.message?.id ?? line.requestId ?? line.uuid;
  if (key) {
    if (tail.seen.has(key)) return false;
    tail.seen.add(key);
    if (tail.seen.size > MAX_SEEN_IDS) tail.seen.delete(tail.seen.values().next().value as string);
  }
  tail.totals.inputTokens += usage.input_tokens ?? 0;
  tail.totals.outputTokens += usage.output_tokens ?? 0;
  tail.totals.cacheRead += usage.cache_read_input_tokens ?? 0;
  tail.totals.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  if (line.message?.model) tail.model = line.message.model;
  return true;
}

const lineTime = (line: TranscriptLine): number => Date.parse(line.timestamp ?? "") || Date.now();

/**
 * A denied tool call fires no PostToolUse; its tool_result here is the only word that it is over.
 * A call that left work running (a backgrounded or moved-to-background command, an async agent
 * or workflow) says so beside its result, and Claude Code wakes the main thread when it ends.
 */
function noteToolResults(tail: Tail, line: TranscriptLine): void {
  const content = line.message?.content;
  if (!Array.isArray(content)) return;
  const r = line.toolUseResult;
  const backgrounded = line.isSidechain !== true && !!r && (typeof r.backgroundTaskId === "string" || r.status === "async_launched");
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "tool_result" && typeof block.tool_use_id === "string") {
      activity.toolResult(tail.sessionId, block.tool_use_id);
      if (backgrounded) activity.backgroundStarted(tail.sessionId, block.tool_use_id, lineTime(line));
    }
  }
}

const TASK_END = /<tool-use-id>([^<]+)<\/tool-use-id>[\s\S]*?<status>([a-z_]+)<\/status>/g;

/** `<task-notification>` queued for the model: completed, failed, killed or stopped. */
function noteTaskEnded(tail: Tail, line: TranscriptLine): void {
  const text = line.content as string;
  if (!text.includes("<task-notification>")) return;
  for (const [, id, status] of text.matchAll(TASK_END)) {
    if (status !== "running") activity.backgroundEnded(tail.sessionId, id!, lineTime(line));
  }
}

function noteSidechain(tail: Tail, line: TranscriptLine): void {
  if (typeof line.isSidechain !== "boolean") return;
  if (line.isSidechain === tail.inSidechain) return;
  tail.inSidechain = line.isSidechain;
  const event: HenryEvent = {
    id: crypto.randomUUID(),
    sessionId: tail.sessionId,
    ts: Date.now(),
    kind: "transcript",
    payload: { agentId: line.agentId, uuid: line.uuid },
    severity: "info",
    summary: line.isSidechain ? "subagent started" : "subagent finished",
  };
  try {
    db.insertEvent(event);
    broadcast({ type: "event", event });
  } catch (e) {
    console.error("[transcript] event insert failed:", e);
  }
}

sessions.on("exit", (id) => stopTailing(id));
