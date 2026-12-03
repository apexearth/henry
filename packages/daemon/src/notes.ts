/**
 * Notes: what sessions need from you, on a list that does not scroll away.
 *
 * A session's terminal is a poor place to leave a question: in a coordinator, members' replies
 * land on top of it, and in any session the next message buries it. So a session puts what it is
 * waiting on, or what you must not forget, on this list with `henry_ask`, and it stays until it
 * is dealt with. You answer from the list (the answer is typed into the session between its
 * turns and the note closes) or in the session itself, which then withdraws the note; while it
 * has notes open, each prompt you send it reminds it which ones (`reminderFor`).
 *
 * Every paired machine holds the whole list, so a window anywhere shows the same notes even while
 * the machine one was written on is asleep. Machines compare notes whenever a link comes up and
 * pass on every change after that; of two copies of one note, the one changed later wins (a
 * removal is a change). An answer is such a change, and the machine of the session that asked is
 * the one that types it in, whichever window it was given in. Removed notes stay as tombstones
 * for TOMBSTONE_DAYS so a machine that was offline learns they are gone rather than bringing
 * them back.
 */
import type { Note, ServerMessage, Session } from "@henry/shared";
import * as db from "./db";
import type { CallContext, ToolDef } from "./mcp";

export const MAX_TEXT = 500;
export const MAX_ANSWER = 2_000;
const MAX_OPTIONS = 6;
const MAX_OPTION = 80;
/** Per session. A session with this many open has asked enough; it needs answers, not room. */
export const MAX_OPEN_PER_SESSION = 6;
/** Longer than any sensible absence; a machine away for longer may bring a removed note back. */
export const TOMBSTONE_DAYS = 90;

let emit: (msg: ServerMessage) => void = () => {};
let push: (notes: Note[]) => void = () => {};

/** server.ts injects its broadcast (windows and peers that dialed us) and the push to the peers
 * this daemon dialed; tests inject collectors. */
export function setOutputs(broadcast: (msg: ServerMessage) => void, toLinks: (notes: Note[]) => void): void {
  emit = broadcast;
  push = toLinks;
}

export interface Deps {
  /** This machine's name. */
  me(): string;
  /** A session running here, by id. */
  session(id: string): Session | undefined;
  /** How the list names a session: a coordinator by its topic. */
  title(s: Session): string;
  /** Type text into a session here between its turns, and submit it. */
  queue(to: Session, text: string): { ok: true } | { ok: false; reason: string };
  /** Whether you typed into the session's terminal at or after `since`. */
  typedSince(sessionId: string, since: number): boolean;
}

const none: Deps = {
  me: () => "",
  session: () => undefined,
  title: (s) => s.title,
  queue: () => ({ ok: false, reason: "not wired" }),
  typedSince: () => false,
};
let deps = none;

/** server.ts wires the sessions and the input queue; tests a fake. */
export function setDeps(d: Partial<Deps> | null): void {
  deps = d ? { ...none, ...d } : none;
}

/** Every note, removed ones included, in list order (the front of the queue first). */
export function list(): Note[] {
  return db.listNotes();
}

export function openFor(sessionId: string): Note[] {
  return list().filter((n) => !n.deleted && n.sessionId === sessionId);
}

function changed(notes: Note[]): void {
  if (!notes.length) return;
  emit({ type: "notes:update", notes });
  push(notes);
}

const oneLine = (s: string, max: number) => {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
  const t = s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max - 1) + "…" : t;
};

export interface AskInput {
  text: string;
  options?: string[];
  reminder?: boolean;
  /** Taken from the end of a turn (onStop), not asked with the tool. */
  auto?: boolean;
  /** What surrounds a taken question in its message. */
  detail?: string;
}

const MAX_DETAIL = 1_500;
/** Words too common to tell two questions apart. */
const STOP = new Set(
  "the and for you your this that with should would want will can not are was have has from what which whether about into than then there their our ours its i'll i'd yes now just still them they".split(" "),
);
const words = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9']+/g) ?? []).map((w) => w.replace(/'s$/, "")).filter((w) => (w.length >= 3 || /^\d+$/.test(w)) && !STOP.has(w)));
/** The same question in other words: most of the shorter one's words are in the longer. A
 * coordinator restating a member's question, or a session asking again, reads like this. */
export function similar(a: string, b: string): boolean {
  const A = words(a);
  const B = words(b);
  const small = Math.min(A.size, B.size);
  if (small < 3) return a.trim().toLowerCase() === b.trim().toLowerCase();
  let both = 0;
  for (const w of A) if (B.has(w)) both++;
  return both / small >= 0.6;
}

export type AskResult = { ok: true; note: Note; already?: boolean } | { ok: false; reason: string };

/** A session puts something on your list. */
export function ask(s: Session, input: AskInput, now = Date.now()): AskResult {
  const text = oneLine(input.text, MAX_TEXT);
  if (!text) return { ok: false, reason: "text is required: the question, or what the user must not forget" };
  const options = input.reminder ? [] : [...new Set((input.options ?? []).map((o) => oneLine(String(o), MAX_OPTION)).filter(Boolean))].slice(0, MAX_OPTIONS);
  const detail = input.detail?.replace(/[^\S\n]+/g, " ").trim().slice(-MAX_DETAIL);
  // The same words twice is a retry, not a second note.
  const same = openFor(s.id).find((n) => n.text === text);
  if (same) return { ok: true, note: same, already: true };
  if (input.auto) {
    // Already on the list in other words: from another session in its topic (a coordinator
    // passing on a member's question), or one of its own you did not take from a turn.
    const open = list().filter((n) => !n.deleted && !n.reminder && similar(n.text, text));
    const kept = open.find((n) => (n.sessionId !== s.id && s.topicId && n.topicId === s.topicId) || (n.sessionId === s.id && !n.auto));
    if (kept) return { ok: true, note: kept, already: true };
    // Its own taken question asked again: the newer wording replaces it.
    for (const n of open) if (n.sessionId === s.id) touch({ ...n, deleted: true });
  }
  // Taken notes make room for themselves: the oldest taken one is the likeliest to be stale.
  const mine = openFor(s.id);
  const oldestAuto = mine.filter((n) => n.auto).sort((a, b) => a.createdAt - b.createdAt)[0];
  if (input.auto && mine.length >= MAX_OPEN_PER_SESSION && oldestAuto) touch({ ...oldestAuto, deleted: true });
  else if (mine.length >= MAX_OPEN_PER_SESSION) {
    return { ok: false, reason: `${mine.length} notes from this session are already open; withdraw one that is settled (done:"<id>") first` };
  }
  let id = crypto.randomUUID().slice(0, 6);
  while (db.getNote(id)) id = crypto.randomUUID().slice(0, 6);
  const note: Note = {
    id,
    text,
    host: deps.me(),
    sessionId: s.id,
    sessionTitle: deps.title(s),
    topicId: s.topicId ?? undefined,
    options: options.length ? options : undefined,
    reminder: input.reminder || undefined,
    auto: input.auto || undefined,
    detail: detail && detail !== text ? detail : undefined,
    createdAt: now,
    updatedAt: now,
  };
  db.putNote(note);
  changed([note]);
  return { ok: true, note };
}

/** The session says a note of its own is settled. */
export function withdraw(id: string, sessionId: string): Note | string {
  const prev = db.getNote(id);
  if (!prev || prev.deleted) return `no open note "${id}"; it was answered or removed already.`;
  if (prev.sessionId !== sessionId) return `"${id}" is another session's note; leave it alone.`;
  return touch({ ...prev, deleted: true });
}

/** You answered from the list: the note closes, and the asking session's machine types it in. */
export function answer(id: string, raw: string): Note | undefined {
  const prev = db.getNote(id);
  const text = oneLine(raw, MAX_ANSWER);
  if (!prev || prev.deleted || !text || !prev.sessionId) return undefined;
  const note = touch({ ...prev, answer: text, deleted: true });
  deliver(note);
  // The same question taken from another session in the topic is answered with it, so you are
  // not asked twice and the other session is not handed an answer to a question it relayed.
  for (const n of list()) {
    if (!n.deleted && n.auto && n.id !== id && prev.topicId && n.topicId === prev.topicId && similar(n.text, prev.text)) touch({ ...n, deleted: true });
  }
  return note;
}

/** An answered note reached the machine of the session that asked: type the answer in. If that
 * cannot happen, the note opens again rather than the answer being lost. */
function deliver(n: Note): void {
  if (!n.answer || !n.deleted || !n.sessionId || n.host !== deps.me()) return;
  const s = deps.session(n.sessionId);
  const text = `[your answer to "${oneLine(n.text, 160)}"${n.auto ? "" : ` (henry_ask ${n.id})`}] ${n.answer}`;
  const r = s ? deps.queue(s, text) : { ok: false as const, reason: "that session is not running" };
  if (r.ok) return void console.log(`[notes] answer -> ${s!.title} [${s!.id.slice(0, 8)}]`);
  console.error(`[notes] answer to ${n.id} not delivered: ${r.reason}`);
  touch({ ...n, answer: undefined, deleted: undefined });
}

/** Not now: to the end of the list, behind everything already there. */
export function defer(id: string): Note | undefined {
  const prev = db.getNote(id);
  if (!prev || prev.deleted) return undefined;
  const last = Math.max(0, ...list().filter((n) => !n.deleted).map((n) => n.queuedAt ?? n.createdAt));
  return touch({ ...prev, queuedAt: Math.max(Date.now(), last + 1) });
}

/** You ticked it off (or took that back). */
export function remove(id: string, removed: boolean): Note | undefined {
  const prev = db.getNote(id);
  if (!prev || !!prev.deleted === removed) return undefined;
  return touch({ ...prev, deleted: removed || undefined, answer: undefined });
}

/** Clocks on two machines disagree a little; a change must still beat the copy it changed. */
function touch(n: Note): Note {
  const note = { ...n, updatedAt: Math.max(Date.now(), n.updatedAt + 1) };
  db.putNote(note);
  changed([note]);
  return note;
}

/** True when `a` should replace `b`. A tie is broken the same way on every machine. */
export function newer(a: Note, b: Note): boolean {
  if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt;
  if (!!a.deleted !== !!b.deleted) return !!a.deleted;
  return a.text > b.text;
}

/** Notes from a peer: keep each that is new here or changed later than ours, and pass those on.
 * What changed nothing goes nowhere, which is what stops two machines echoing a note forever.
 * An answer to one of this machine's sessions is typed in here. */
export function merge(incoming: unknown): Note[] {
  if (!Array.isArray(incoming)) return [];
  const taken: Note[] = [];
  for (const raw of incoming) {
    const n = sane(raw);
    if (!n) continue;
    const mine = db.getNote(n.id);
    if (mine && !newer(n, mine)) continue;
    db.putNote(n);
    taken.push(n);
  }
  changed(taken);
  for (const n of taken) deliver(n);
  return taken;
}

/** A peer is trusted, but its note still goes in a table and a window; keep it to the shape. */
function sane(v: unknown): Note | undefined {
  if (!v || typeof v !== "object") return undefined;
  const o = v as Record<string, unknown>;
  const str = (x: unknown, max: number) => (typeof x === "string" && x.length > 0 && x.length <= max ? x : undefined);
  const id = str(o.id, 100);
  const text = str(o.text, 2_000);
  const host = str(o.host, 200);
  if (!id || !text || !host || typeof o.createdAt !== "number" || typeof o.updatedAt !== "number") return undefined;
  const options = Array.isArray(o.options) ? o.options.map((x) => str(x, MAX_OPTION)).filter((x): x is string => !!x).slice(0, MAX_OPTIONS) : [];
  return {
    id,
    text,
    host,
    sessionId: str(o.sessionId, 100),
    sessionTitle: str(o.sessionTitle, 300),
    topicId: str(o.topicId, 100),
    options: options.length ? options : undefined,
    reminder: o.reminder === true || undefined,
    auto: o.auto === true || undefined,
    detail: str(o.detail, MAX_DETAIL),
    answer: str(o.answer, MAX_ANSWER),
    createdAt: o.createdAt,
    queuedAt: typeof o.queuedAt === "number" ? o.queuedAt : undefined,
    updatedAt: o.updatedAt,
    deleted: o.deleted === true || undefined,
  };
}

/** Tombstones past their time. Live notes are never swept: they are answered or removed. */
export function prune(now = Date.now()): number {
  return db.pruneNoteTombstones(now - TOMBSTONE_DAYS * 24 * 60 * 60_000);
}

/** Added to each prompt you send a session that has notes open, so an answer typed in the chat
 * still clears the note it answers. */
export function reminderFor(sessionId: string): string | undefined {
  const open = openFor(sessionId).filter((n) => !n.auto);
  if (!open.length) return undefined;
  const lines = open.map((n) => `- [${n.id}] ${n.reminder ? "(to keep in mind) " : ""}${n.text}${n.options ? ` (options: ${n.options.join(" / ")})` : ""}`);
  return [
    "Henry: these are still open on the user's list from your henry_ask calls:",
    ...lines,
    'If this message answers or settles one, act on it and call henry_ask with done:"<id>" for it. Otherwise leave them; do not mention this list unless asked.',
  ].join("\n");
}

// ---- taken from the end of a turn ----
//
// Sessions rarely call henry_ask on their own: they end the turn with "Your call: should I…?" and
// stop. So Henry reads how each turn ends, and a closing question goes on the list by itself. You
// typing into that session afterwards is you answering there, and closes what was taken from it;
// a message from another session landing in it does not.

/** Words that end a turn on something only you can settle, with or without a question mark. */
const ASKING =
  /\b(your call|for you to decide|you to decide|decision needed|needs? from you|want me to|should I|shall I|do you want|would you like|which (one|do you)|let me know|tell me (if|whether|which|what)|say the word|if you agree|needs your|your (ok|okay|go-ahead|sign-off)|ok to|okay to|go ahead)\b/i;
/** …and words that say there is nothing to settle. */
const NOT_ASKING = /\b(nothing (else |new |more )?(for you|to decide|needed from you|from you)|for you to decide: nothing|no (decision|action) (is )?needed)\b/i;
const YES_NO = /^(should|shall|can|may) (i|we)\b|^(do you want|want (me|this|that|it|these)\b|would you like|go ahead|ok(ay)? to|is it ok)/i;
const MAX_TAKEN = 4;
/** The closing section of a turn, past which nothing is read. */
const TAIL_CHARS = 1_500;

const plain = (s: string) => s.replace(/\*\*|__|`/g, "").trim();
/** A question that ran long keeps its end, where the question is. */
const keepEnd = (s: string) => {
  const t = oneLine(s, Number.MAX_SAFE_INTEGER);
  if (t.length <= MAX_TEXT) return t;
  const cut = t.slice(-(MAX_TEXT - 1));
  return `…${cut.slice(cut.indexOf(" ") + 1)}`;
};
const asks = (raw: string) => {
  const s = plain(raw);
  return !NOT_ASKING.test(s) && (ASKING.test(s) || /\?(?=[\s_)]|$)/.test(s.replace(/https?:\/\/\S+/g, "")));
};
/** Yes / No when the question is one, once a leading label ("Chart fix:") is off. */
function yesNo(s: string): string[] | undefined {
  const q = s.split(/(?<=[.!:])\s+/).find((x) => x.includes("?")) ?? s;
  return YES_NO.test(q.replace(/^[^:?]{1,40}:\s*/, "").replace(/^(your call|for you to decide)[:\s]*/i, "")) ? ["Yes", "No"] : undefined;
}

/** What a turn's last message asks of you: its closing section, one note per listed question. */
export function questionsIn(message: string): AskInput[] {
  const text = message.replace(/```[\s\S]*?```/g, "").trimEnd();
  if (!text) return [];
  const lines = text.split("\n");
  // From the last rule or heading, if that is the closing section; otherwise the last two paragraphs.
  let from = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/^\s*(-{3,}|\*{3,}|_{3,}|#{1,6}\s)\s*/.test(lines[i]!)) {
      from = i;
      break;
    }
  }
  let tail = from >= 0 ? lines.slice(from).join("\n") : "";
  if (!tail || tail.length > TAIL_CHARS) tail = text.split(/\n\s*\n/).slice(-2).join("\n\n");
  tail = tail.replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, "").trim();
  if (tail.length > TAIL_CHARS) tail = tail.slice(-TAIL_CHARS);
  if (!asks(tail)) return [];

  // The end of the message goes with each question: the options it names, what led up to it.
  const detail = plain(text).slice(-MAX_DETAIL);
  const items = tail.split("\n").filter((l) => /^\s*(\d+[.)]|[-*•])\s+/.test(l)).map((l) => plain(l.replace(/^\s*(\d+[.)]|[-*•])\s+/, "")));
  const questions = items.filter(asks);
  if (questions.length >= 2) return questions.slice(0, MAX_TAKEN).map((q) => ({ text: keepEnd(q), options: yesNo(q), auto: true, detail }));
  // The paragraph that asks, not the whole section around it; a bare "Which one?" keeps the one before.
  const paras = text
    .split(/\n\s*\n/)
    .map((p) => plain(p.replace(/^#{1,6}\s+/gm, "").replace(/^\s*(-{3,}|\*{3,}|_{3,})\s*$/gm, "")))
    .filter(Boolean);
  let at = paras.length - 1;
  while (at > 0 && !asks(paras[at]!)) at--;
  const para = paras[at]!.length < 60 && at > 0 ? `${paras[at - 1]} ${paras[at]}` : paras[at]!;
  return [{ text: keepEnd(para), options: yesNo(paras[at]!), auto: true, detail }];
}

/** When each session's current turn began, and when it last called henry_ask. */
const turnFrom = new Map<string, number>();
const askedAt = new Map<string, number>();

/** A prompt went into a session (UserPromptSubmit). If you typed it, what Henry took from that
 * session's earlier turns is answered. */
export function onPrompt(sessionId: string, now = Date.now()): void {
  turnFrom.set(sessionId, now);
  for (const n of openFor(sessionId)) {
    if (n.auto && deps.typedSince(sessionId, n.createdAt)) touch({ ...n, deleted: true });
  }
}

/** A turn ended (Stop): a closing question goes on the list, unless the session put what it needs
 * there itself this turn. */
export function onStop(s: Session, lastMessage: string | undefined, now = Date.now()): Note[] {
  if (!lastMessage) return [];
  if ((askedAt.get(s.id) ?? -1) >= (turnFrom.get(s.id) ?? 0)) return [];
  const taken: Note[] = [];
  for (const q of questionsIn(lastMessage)) {
    const r = ask(s, q, now);
    if (r.ok && !r.already) taken.push(r.note);
  }
  return taken;
}

// ---- henry_ask ----

export const askTool: ToolDef = {
  name: "henry_ask",
  description:
    "Put a question or decision you are waiting on on the user's list in Henry, where other messages cannot bury it; or, with fyi, something they must not forget. Use it whenever you end a turn needing their decision. Their answer arrives as a prompt; if they answer in the chat instead, call again with done.",
  inputSchema: {
    type: "object",
    properties: {
      text: { type: "string", description: "Readable without your terminal in view." },
      options: { type: "array", items: { type: "string" }, description: "A few short choices, if any." },
      fyi: { type: "boolean" },
      done: { type: "string", description: "Id of a note now answered or moot." },
    },
  },
  run: async (args, ctx) => askCall(args, ctx),
};

export function askCall(args: Record<string, unknown>, ctx: CallContext): string {
  const s = ctx.sessionId ? deps.session(ctx.sessionId) : undefined;
  if (!s) return "henry: Henry could not tell which session is calling; the list is for sessions Henry started.";
  if (typeof args.done === "string" && args.done.trim()) {
    const r = withdraw(args.done.trim(), s.id);
    return typeof r === "string" ? `henry: ${r}` : `removed "${r.text}" from the user's list.`;
  }
  const options = Array.isArray(args.options) ? args.options.filter((o): o is string => typeof o === "string") : undefined;
  askedAt.set(s.id, Date.now());
  const r = ask(s, { text: typeof args.text === "string" ? args.text : "", options, reminder: args.fyi === true });
  if (!r.ok) return `henry: ${r.reason}`;
  const n = r.note;
  const head = `${r.already ? "already on" : "on"} the user's list as ${n.id}: "${n.text}"`;
  if (n.reminder) return `${head}. They tick it off; call again with done:"${n.id}" if it stops mattering.`;
  return `${head}. Their answer comes to you as a prompt starting [your answer to …]; if they answer in the chat instead, call again with done:"${n.id}". End your turn as usual.`;
}
