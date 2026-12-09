// Sessions messaging each other, on this machine or one paired with it: `henry_sessions` lists
// who can be reached, `henry_message` sends one a message and `henry_mail` is the caller's own
// mailbox. This file is who may talk to whom; keeping a message until it has been read, and
// getting it in front of its recipient, is mail.ts.
//
// A message to a session on a paired machine is a POST over the link (/api/message), checked by
// that machine: it delivers only to its own sessions, and it names the sender's machine from the
// link the request came in on, never from the request. Coordinators neither send nor receive:
// they speak for the user, and their own tools say when.
import { isClaudeSession, type Session } from "@henry/shared";
import * as federation from "./federation";
import * as mail from "./mail";
import { activityPhrase, type CallContext, type ToolDef } from "./mcp";
import { localHost, sessions } from "./sessions";
import type * as topics from "./topics";
import { relaySafe } from "./voice";

export const MAX_MESSAGE = 2_000;
const MAX_TITLE = 80;
const MAX_LISTED = 40;

export interface Deps {
  local(): Session[];
  peerSessions(): Session[];
  /** This machine's name as its own sessions are labelled. */
  me(): string;
}

const real: Deps = {
  local: () => sessions.list(),
  peerSessions: () => federation.peerSessions(),
  me: () => localHost(),
};
let deps = real;

export function setDepsForTests(d: Partial<Deps> | null): void {
  deps = d ? { ...real, ...d } : real;
}

const reachable = (s: Session) => s.status === "running" && isClaudeSession(s) && !s.coordinator;

function caller(ctx: CallContext): Session {
  const s = deps.local().find((x) => x.id === ctx.sessionId);
  if (!s) throw new Error("Henry could not tell which session is calling; messages are for sessions Henry started");
  if (s.coordinator) throw new Error("a coordinator reaches its members with henry_prompt");
  return s;
}

const tag = (s: Session) => `"${s.title}" [${s.id.slice(0, 8)}]`;

// ---- henry_sessions ----

export const sessionsTool: ToolDef = {
  name: "henry_sessions",
  description:
    "The Claude Code sessions you can message with henry_message, on this machine and on machines paired with it: title, id, machine, working directory and whether they are working or waiting.",
  inputSchema: {
    type: "object",
    properties: {
      filter: { type: "string", description: "Only sessions whose title, machine or folder contains this." },
    },
  },
  run: async (args, ctx) => directory(typeof args.filter === "string" ? args.filter : "", ctx),
};

export function directory(filter: string, ctx: CallContext, now = Date.now()): string {
  const me = caller(ctx);
  const here = deps.me();
  const want = filter.trim().toLowerCase();
  const all = [...deps.local().map((s) => ({ s, on: here })), ...deps.peerSessions().map((s) => ({ s, on: s.peer ?? "?" }))]
    .filter(({ s }) => s.id !== me.id && reachable(s))
    .filter(({ s, on }) => !want || [s.title, on, s.cwd].some((v) => v.toLowerCase().includes(want)));
  const head = `You are ${tag(me)} on ${here}.`;
  if (!all.length) return `${head} No other session ${want ? `matches "${filter.trim()}"` : "is running"}.`;
  const lines = all.slice(0, MAX_LISTED).map(({ s, on }) => `- ${tag(s)} on ${on}${on === here ? " (this machine)" : ""} · ${s.cwd} · ${activityPhrase(s, now)}`);
  if (all.length > MAX_LISTED) lines.push(`(${all.length - MAX_LISTED} more; narrow it with filter)`);
  return [head, ...lines].join("\n");
}

// ---- henry_message ----

export const messageTool: ToolDef = {
  name: "henry_message",
  description:
    "Send another Claude Code session a message, on this machine or a paired one (henry_sessions lists them). It reads it at once if idle, at its next step if working, and its answer reaches you the same way, added to your turn. For working together: a question, a handoff, where a file is. Do not answer just to acknowledge.",
  inputSchema: {
    type: "object",
    properties: {
      to: { type: "string", description: "The session's id (or its first 8 characters) or its exact title." },
      text: { type: "string", description: "The message; one paragraph, newlines become spaces." },
    },
    required: ["to", "text"],
  },
  run: (args, ctx) => send(args, ctx),
};

/** Exact title or id prefix, never a guess: a message to the wrong session is worse than none. */
function recipient(raw: string, me: Session): { s: Session; on?: string } | string {
  const want = raw.trim().replace(/^\[(.*)\]$/, "$1").toLowerCase();
  const pool = [...deps.local(), ...deps.peerSessions()].filter((s) => s.id !== me.id && reachable(s));
  const byId = want.length >= 4 ? pool.filter((s) => s.id.toLowerCase().startsWith(want)) : [];
  const hits = byId.length ? byId : pool.filter((s) => s.title.toLowerCase() === want);
  if (hits.length === 1) return { s: hits[0]!, on: hits[0]!.peer };
  if (hits.length > 1) return `"${raw}" names ${hits.length} sessions (${hits.slice(0, 5).map((s) => `${tag(s)} on ${s.peer ?? deps.me()}`).join(", ")}); give the id`;
  return `no running session "${raw}" to message; henry_sessions lists them`;
}

const PLACED: Record<mail.Placed, string> = {
  waking: "is idle, so Henry is handing it over now",
  working: "is mid-turn and gets it at its next step",
  held: `has been given ${mail.MESSAGES_PER_HOUR} messages this hour, so this one waits for the user to prompt it`,
};

export async function send(args: Record<string, unknown>, ctx: CallContext): Promise<string> {
  const me = caller(ctx);
  const body = relaySafe(typeof args.text === "string" ? args.text : "", MAX_MESSAGE);
  const to = typeof args.to === "string" ? args.to : "";
  if (!to || !body) throw new Error("to and text are required");
  const r = recipient(to, me);
  if (typeof r === "string") throw new Error(r);
  const who = `${tag(r.s)}${r.on ? ` on ${r.on}` : ""}`;
  const after = "Its answer, if it has one, comes to you as mail; henry_mail shows whether this was read.";
  if (!r.on) {
    const placed = mail.toLocal(me, r.s, body);
    const how = placed === "waking" && r.s.asleepSince ? "is asleep, so Henry is waking it to hand this over" : PLACED[placed];
    return `in the mailbox of ${who}, which ${how}. ${after}`;
  }

  const out = await mail.toPeer(me, r.s, body);
  if (out.state === "failed") throw new Error(`${r.on}: ${out.why}`);
  if (out.state === "waiting") return `${out.why}, so Henry keeps this for ${who} and sends it when it can; you are told if a day goes by first. henry_mail shows where it stands.`;
  return `${r.on} has it for ${who}. ${after}`;
}

// ---- henry_mail ----

export const mailTool: ToolDef = {
  name: "henry_mail",
  description:
    "Your mailbox with other sessions: what you were sent, and what you sent with whether it was read. Mail reaches you by itself; use this to check on one you sent.",
  inputSchema: { type: "object", properties: {} },
  run: async (_args, ctx) => mail.mailbox(caller(ctx)),
};

/** A session on `machine` messages one here (/api/message). Only this daemon's own sessions take
 * one, and the sender is named by the link it came over: a title the peer sends is used only when
 * this machine has no view of that session. */
export function fromPeer(machine: string, b: { from?: unknown; fromTitle?: unknown; to?: unknown; text?: unknown }): topics.Result<topics.PromptOutcome> {
  const from = typeof b.from === "string" ? b.from.replace(/[^A-Za-z0-9-]/g, "").slice(0, 64) : "";
  if (!from || typeof b.to !== "string" || typeof b.text !== "string") return { ok: false, reason: "from, to and text" };
  const to = deps.local().find((s) => s.id === b.to);
  if (!to || !reachable(to)) return { ok: false, reason: "no such session running here to message" };
  const body = relaySafe(b.text, MAX_MESSAGE);
  if (!body) return { ok: false, reason: "nothing to say" };
  const seen = deps.peerSessions().find((s) => s.id === from && s.peer === machine);
  const title = seen?.title ?? (relaySafe(typeof b.fromTitle === "string" ? b.fromTitle : "", MAX_TITLE).replace(/"/g, "'") || "a session");
  // The outcome is in the words a machine running an older Henry reads back to its sender.
  const placed = mail.toLocal({ id: from, title, machine }, to, body);
  return { ok: true, value: placed === "waking" ? "sent" : placed === "held" ? "drafted" : "queued" };
}
