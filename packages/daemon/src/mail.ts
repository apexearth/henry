// The mailbox behind henry_message (messages.ts). A message is a row in the database from the
// moment it is sent, and it stays `waiting` until the recipient has been given it, so a daemon
// restart, a long turn or a lost keypress costs nothing: Henry tries again.
//
// A session is given its mail through Claude Code's hooks, not through its input, so what the
// user types there is not buried under what sessions say to each other:
//   - mid-turn, as context on its next tool call (PostToolUse);
//   - as its turn ends, by sending it back to work with the mail (Stop);
//   - with any prompt it is sent (UserPromptSubmit).
// Only an idle session needs anything typed, since something has to start a turn: one short line
// saying mail came, and the prompt hook that line fires carries the mail itself.
//
// What keeps two sessions from driving each other all night is a cap on what any one is given
// in an hour: past it, mail waits for a prompt of the user's.
//
// Mail for a session on a paired machine is kept here until that machine has taken it
// (/api/message); from then on it is that machine's to deliver. A message that cannot be
// delivered (the recipient ended, or a day went by) goes back to its sender as a notice.
import { isClaudeSession, type Mail, type ServerMessage, type Session } from "@henry/shared";
import * as db from "./db";
import * as federation from "./federation";
import { screens } from "./screen";
import { sessions } from "./sessions";
import * as topics from "./topics";
import { relaySafe } from "./voice";

/** Given to one session per hour without the user; past it, mail waits for a prompt of theirs. */
export const MESSAGES_PER_HOUR = 20;
/** Messages in one hook's context; the rest come with the next. */
const AT_ONCE = 5;
const HOUR = 60 * 60_000;
const timing = {
  sweepMs: 20_000,
  /** An idle session told it has mail is not told again sooner than this. */
  renudgeMs: 60_000,
  /** Unread this long, a message goes back to its sender. */
  unreadMs: 24 * HOUR,
  keepMs: 14 * 24 * HOUR,
  /** After a start, sessions are still being found: nobody is called gone before this. */
  graceMs: 2 * 60_000,
  /** Under Claude Code's 60 s for an MCP call. */
  peerMs: 15_000,
};
/** How the line typed into an idle session starts; hooks.ts and human.ts know it by this. */
export const NUDGE = "[mail";
const HELD = `${NUDGE} held`;

export interface Deps {
  local(): Session[];
  /** Type a line into the session when it is between turns and the user is not writing there. */
  type(to: Session, text: string, send: boolean): void;
  /** A line of ours still waits to be typed. */
  typing(id: string): boolean;
  untype(id: string): void;
  /** What sits unsent in the session's input. */
  input(id: string): string | undefined;
  enter(id: string): void;
  /** Start an asleep session again. */
  wake(id: string): void;
  /** POST /api/message to that machine, or undefined when it is not connected. */
  post(machine: string, body: unknown): Promise<Response> | undefined;
}

const real: Deps = {
  local: () => sessions.list(),
  type: (to, text, send) => void topics.queueText(to, text, send, 8),
  typing: (id) => topics.hasQueued(id, NUDGE),
  untype: (id) => topics.unqueue(id, NUDGE),
  input: (id) => screens.inputText(id),
  enter: (id) => sessions.write(id, "\r"),
  wake: (id) => sessions.want(id),
  post: (machine, body) => federation.linkNamed(machine)?.http("POST", "/api/message", JSON.stringify(body)),
};
let deps = real;
let emit: (msg: ServerMessage) => void = () => {};
let startedAt = Date.now();

/** Sessions here with mail waiting, so a tool call's hook costs no query when there is none. */
let owed: Set<string> | undefined;
const nudgedAt = new Map<string, number>();
/** When a hook of each session last reached Henry. */
const heard = new Map<string, number>();
/** Lines typed for a session that no hook followed: its hooks do not reach Henry (a Claude
 * started against an old port or hook script). Mail cannot get to it, so it goes back. */
const unheard = new Map<string, number>();
const DEAF_AFTER = 2;
export const DEAF =
  "nothing of it reached Henry after the last two lines Henry typed there to hand it over, so its Claude Code hooks are not reaching Henry or it is stuck on a question; restarting its Claude from Henry (right-click its row, Restart Claude) fixes the first";
/** Sessions told once that their mail is held by the cap. */
const heldTold = new Set<string>();
/** Sessions whose last Stop Henry answered with mail: the Stop that follows ends the real turn. */
const sentBack = new Set<string>();
const handing = new Set<string>();

export function setBroadcast(fn: (msg: ServerMessage) => void): void {
  emit = fn;
}

export function setDepsForTests(d: Partial<Deps> | null, t: Partial<typeof timing> = {}): void {
  deps = d ? { ...real, ...d } : real;
  Object.assign(timing, t);
  owed = undefined;
  nudgedAt.clear();
  heard.clear();
  unheard.clear();
  heldTold.clear();
  sentBack.clear();
  handing.clear();
  startedAt = Date.now();
  if (d) db.db.exec("DELETE FROM mail");
}

const owing = (): Set<string> => (owed ??= new Set(db.waitingMail().filter((m) => !m.toMachine).map((m) => m.to)));

const between = (s: Session) => s.status === "running" && (s.activity === "waiting" || s.activity === "idle");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const name = (title: string) => relaySafe(title, 60).replace(/["\]]/g, "'");
const who = (title: string, id: string, machine?: string) => `"${name(title)}" [${id.slice(0, 8)}]${machine ? ` on ${machine}` : ""}`;

function ago(ts: number, now: number): string {
  const m = Math.round((now - ts) / 60_000);
  return m < 1 ? "just now" : m < 60 ? `${m}m ago` : m < 48 * 60 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
}

function settle(m: Mail, state: Mail["state"], now: number, note?: string): void {
  db.setMailState(m.id, state, now, note);
  emit({ type: "mail", mail: { ...m, state, doneAt: now, note } });
}

// ---- sending ----

export interface Party {
  id: string;
  title: string;
  machine?: string;
}
/** Where a message stands the moment it is stored: the recipient is being woken with it, is
 * mid-turn and gets it at its next step, or has had its hour's worth. */
export type Placed = "waking" | "working" | "held" | "deaf";

function store(from: Party, to: Party, text: string, now: number, notice = false): Mail {
  const mail: Mail = { id: crypto.randomUUID(), ts: now, from: from.id, fromTitle: from.title, fromMachine: from.machine, to: to.id, toTitle: to.title, toMachine: to.machine, text, state: "waiting", notice: notice || undefined };
  db.insertMail(mail);
  emit({ type: "mail", mail });
  if (!to.machine) owing().add(to.id);
  return mail;
}

/** To a session on this machine. */
export function toLocal(from: Party, to: Session, text: string, now = Date.now()): Placed {
  store(from, { id: to.id, title: to.title }, text, now);
  console.log(`[mail] ${from.title} -> ${to.title} [${to.id.slice(0, 8)}]`);
  return reach(to, now);
}

/** To a session on a paired machine: kept here until that machine takes it. */
export async function toPeer(from: Party, to: Session, text: string, now = Date.now()): Promise<{ state: Mail["state"]; why?: string }> {
  const mail = store(from, { id: to.id, title: to.title, machine: to.peer }, text, now);
  return hand(mail, false, now);
}

async function hand(m: Mail, tell: boolean, now = Date.now()): Promise<{ state: Mail["state"]; why?: string }> {
  if (handing.has(m.id)) return { state: "waiting" };
  const pending = deps.post(m.toMachine!, { from: m.from, fromTitle: m.fromTitle, to: m.to, text: m.text });
  if (!pending) return { state: "waiting", why: `${m.toMachine} is not connected` };
  handing.add(m.id);
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const res = await Promise.race([pending, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("timeout")), timing.peerMs)))]);
    const out = (await res.json().catch(() => ({}))) as { outcome?: string; error?: string };
    if (res.ok && out.outcome) {
      settle(m, "handed", Date.now(), `${m.toMachine} has it`);
      return { state: "handed" };
    }
    // The machine answered and will not take it: asking again changes nothing.
    if (res.status === 409) {
      const why = out.error ?? "refused";
      if (tell) bounce(m, why, Date.now());
      else settle(m, "failed", Date.now(), why);
      return { state: "failed", why };
    }
    return { state: "waiting", why: `${m.toMachine} answered HTTP ${res.status}` };
  } catch {
    return { state: "waiting", why: `${m.toMachine} did not answer in ${timing.peerMs / 1000}s` };
  } finally {
    clearTimeout(timer);
    handing.delete(m.id);
  }
}

// ---- reaching a session that is not in a turn ----

const overCap = (id: string, now: number) => db.mailDeliveredSince(id, now - HOUR) >= MESSAGES_PER_HOUR;

function nudgeLine(waiting: Mail[]): string {
  const first = waiting[0]!;
  const same = waiting.every((m) => m.from === first.from);
  if (waiting.length === 1 || same) return `${NUDGE} from ${first.notice ? "Henry" : who(first.fromTitle, first.from, first.fromMachine)}${waiting.length > 1 ? `: ${waiting.length} messages` : ""}]`;
  return `${NUDGE}: ${waiting.length} messages]`;
}

/** Get a session's waiting mail moving. One that is working needs nothing: its hooks carry it. */
function reach(s: Session, now = Date.now()): Placed {
  if (overCap(s.id, now)) {
    if (!heldTold.has(s.id) && between(s)) {
      heldTold.add(s.id);
      deps.type(s, `${HELD}: this session has been given ${MESSAGES_PER_HOUR} messages in the last hour, so more wait for you; send this line to let it read them]`, false);
    }
    return "held";
  }
  heldTold.delete(s.id);
  if (!s.asleepSince && !between(s)) return "working";
  if (deps.typing(s.id)) {
    // Queuing the line asked for an asleep session back. Still asleep, that wake did not take
    // (a daemon restart, a start that failed), and nothing else would ask again.
    if (s.asleepSince && now - (nudgedAt.get(s.id) ?? 0) >= timing.renudgeMs) {
      nudgedAt.set(s.id, now);
      deps.wake(s.id);
    }
    return "waking";
  }
  // The line is in its input and the Enter did not take: press it again, do not type another.
  const input = deps.input(s.id)?.trim() ?? "";
  if (input.startsWith(NUDGE) && !input.startsWith(HELD) && input.endsWith("]")) {
    if (now - (nudgedAt.get(s.id) ?? 0) >= timing.renudgeMs) {
      nudgedAt.set(s.id, now);
      deps.enter(s.id);
    }
    return "waking";
  }
  const last = nudgedAt.get(s.id);
  const due = now - (last ?? 0) >= timing.renudgeMs;
  // The last line was submitted (it is no longer in the input) and no hook came of it.
  if (due && last !== undefined && (heard.get(s.id) ?? 0) < last) {
    unheard.set(s.id, (unheard.get(s.id) ?? 0) + 1);
    nudgedAt.delete(s.id);
  }
  if ((unheard.get(s.id) ?? 0) >= DEAF_AFTER) {
    owing().delete(s.id);
    for (const m of db.waitingMail(s.id)) bounce(m, DEAF, now);
    return "deaf";
  }
  if (!due) return "waking";
  const waiting = db.waitingMail(s.id);
  if (!waiting.length) return "waking";
  nudgedAt.set(s.id, now);
  deps.type(s, nudgeLine(waiting), true);
  return "waking";
}

// ---- handing it over ----

function take(sessionId: string, max: number, how: string, now: number): Mail[] {
  const waiting = db.waitingMail(sessionId);
  const mine = waiting.slice(0, max);
  for (const m of mine) settle(m, "delivered", now, how);
  if (mine.length === waiting.length) {
    owing().delete(sessionId);
    nudgedAt.delete(sessionId);
    deps.untype(sessionId);
  }
  if (mine.length) console.log(`[mail] ${mine.length} given to ${sessionId.slice(0, 8)} (${how})`);
  return mine;
}

function render(mine: Mail[], lead: string, now: number): string {
  const body = mine.map((m) => (m.notice ? `Henry, ${ago(m.ts, now)}: ${m.text}` : `From ${who(m.fromTitle, m.from, m.fromMachine)}, ${ago(m.ts, now)}:\n${m.text}`));
  const answer = mine.some((m) => !m.notice) ? ["To answer one, henry_message to the id in its brackets, and only when an answer is needed: do not answer just to acknowledge."] : [];
  return [`[Henry] ${lead}`, ...body, ...answer].join("\n\n");
}

export interface HookAnswer {
  /** For Claude Code to add to what the session reads next. */
  context?: string;
  /** For a Stop: the turn carries on, with this as the reason. */
  block?: string;
  /** This Stop follows one Henry answered with mail, so it is the turn's own end. */
  resumed?: boolean;
}

/** What a hook from this session carries back. Marks what it carries as delivered. */
export function onHook(s: Session, hookEvent: string, payload: { prompt?: unknown; agent_id?: unknown }, now = Date.now()): HookAnswer {
  heard.set(s.id, now);
  unheard.delete(s.id);
  const resumed = hookEvent === "Stop" && sentBack.delete(s.id);
  if (hookEvent !== "UserPromptSubmit" && hookEvent !== "PostToolUse" && hookEvent !== "Stop") return {};
  const nudged = hookEvent === "UserPromptSubmit" && typeof payload.prompt === "string" && payload.prompt.trimStart().startsWith(NUDGE);
  if (!owing().has(s.id) || s.coordinator) {
    return nudged ? { context: "[Henry] That line was Henry saying mail had come for you. You have been given it already, so there is nothing to do: end the turn." } : { resumed };
  }
  if (hookEvent === "UserPromptSubmit") {
    const mine = take(s.id, AT_ONCE, "with a prompt", now);
    if (!mine.length) return {};
    const lead = nudged
      ? `Mail from ${mine.length > 1 ? "other sessions" : "another session"}, not from the user. The line you were sent is Henry telling you it came; this is it.`
      : `Mail from ${mine.length > 1 ? "other sessions" : "another session"} came while you were idle. It is not from the user: their prompt comes first.`;
    return { context: render(mine, lead, now) };
  }
  // A subagent's tool call: what is added there never reaches the session itself.
  if (hookEvent === "PostToolUse" && payload.agent_id) return {};
  const room = MESSAGES_PER_HOUR - db.mailDeliveredSince(s.id, now - HOUR);
  if (room <= 0) return { resumed };
  if (hookEvent === "PostToolUse") {
    const mine = take(s.id, Math.min(room, AT_ONCE), "mid-turn", now);
    if (!mine.length) return {};
    return { context: render(mine, `Mail from ${mine.length > 1 ? "other sessions" : "another session"} came while you work; it is not from the user. Take it into account if it bears on what you are doing, answer it if it needs one, and carry on.`, now) };
  }
  const mine = take(s.id, Math.min(room, AT_ONCE), "as its turn ended", now);
  if (!mine.length) return { resumed };
  sentBack.add(s.id);
  return { block: render(mine, `Mail from ${mine.length > 1 ? "other sessions" : "another session"} came as you were finishing; it is not from the user. Deal with it now, then end your turn: what you had to say to the user still stands.`, now) };
}

// ---- henry_mail ----

const STATE: Record<Mail["state"], string> = { waiting: "not read yet", handed: "with its machine", delivered: "read", failed: "not delivered" };

/** A session's own mailbox in words: anything it has not been given (given now), then what it
 * was sent and what it sent, newest first. */
export function mailbox(s: Session, now = Date.now()): string {
  const fresh = take(s.id, AT_ONCE * 2, "from its mailbox", now);
  const all = db.mailOf(s.id, 30);
  const got = all.filter((m) => m.to === s.id && !m.toMachine && !fresh.some((f) => f.id === m.id)).slice(0, 8);
  const sent = all.filter((m) => m.from === s.id && !m.fromMachine).slice(0, 12);
  const out: string[] = [fresh.length ? render(fresh, "New mail, not from the user:", now) : "No new mail."];
  if (got.length) out.push(`Read earlier:\n${got.map((m) => `- ${m.notice ? "Henry" : who(m.fromTitle, m.from, m.fromMachine)}, ${ago(m.ts, now)}: ${clip(m.text, 200)}`).join("\n")}`);
  out.push(
    sent.length
      ? `Sent by you:\n${sent.map((m) => `- to ${who(m.toTitle, m.to, m.toMachine)}, ${ago(m.ts, now)}, ${STATE[m.state]}${m.state === "failed" && m.note ? ` (${m.note})` : ""}: ${clip(m.text, 120)}`).join("\n")}`
      : "You have sent nothing.",
  );
  return out.join("\n\n");
}

/** For the window: a session's mail, newest first. */
export const list = (sessionId: string): Mail[] => db.mailOf(sessionId, 100);

// ---- what cannot be delivered ----

/** Mark it failed and tell its sender, in the sender's own mailbox. A notice that fails is dropped. */
function bounce(m: Mail, why: string, now: number): void {
  settle(m, "failed", now, why);
  console.log(`[mail] not delivered to ${m.toTitle} [${m.to.slice(0, 8)}]: ${why}`);
  if (m.notice) return;
  const text = `your message to ${who(m.toTitle, m.to, m.toMachine)} was not delivered: ${why}. It said: "${clip(m.text, 300)}"`;
  if (m.fromMachine) {
    deps.post(m.fromMachine, { from: m.to, fromTitle: m.toTitle, to: m.from, text: `(from Henry) ${text}` })?.catch(() => {});
    return;
  }
  const sender = deps.local().find((s) => s.id === m.from && s.status === "running");
  if (!sender) return;
  store({ id: m.to, title: m.toTitle, machine: m.toMachine }, { id: sender.id, title: sender.title }, text, now, true);
  reach(sender, now);
}

let lastPrune = 0;

/** Everything still waiting gets another look: nothing else would retry a lost Enter, find a
 * recipient that ended, or notice a paired machine is back. */
export function sweep(now = Date.now()): void {
  const local = deps.local();
  const seen = new Set<string>();
  for (const m of db.waitingMail()) {
    if (m.toMachine) {
      if (now - m.ts > timing.unreadMs) bounce(m, `${m.toMachine} was not reachable for a day`, now);
      else void hand(m, true, now);
      continue;
    }
    const s = local.find((x) => x.id === m.to);
    if (s ? s.status !== "running" : now - startedAt > timing.graceMs) bounce(m, "that session ended before reading it", now);
    else if (now - m.ts > timing.unreadMs) bounce(m, `it was not read in ${timing.unreadMs / HOUR} hours`, now);
    else if (s && !seen.has(s.id)) {
      seen.add(s.id);
      if (isClaudeSession(s)) reach(s, now);
    }
  }
  owed = undefined;
  if (now - lastPrune > HOUR) {
    lastPrune = now;
    db.pruneMail(now - timing.keepMs);
  }
}

let timer: ReturnType<typeof setInterval> | undefined;

export function start(): void {
  if (timer) return;
  startedAt = Date.now();
  timer = setInterval(() => {
    try {
      sweep();
    } catch (e) {
      console.error("[mail] sweep failed:", e);
    }
  }, timing.sweepMs);
  // A session that woke, came back from background work or had its Claude restarted is idle now.
  sessions.on("update", (s) => {
    if (owed?.has(s.id) && s.status === "running" && isClaudeSession(s) && between(s)) reach(s);
  });
}

export function stop(): void {
  clearInterval(timer);
  timer = undefined;
}
