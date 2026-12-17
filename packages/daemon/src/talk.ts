// Talking with a session. In talk mode the window types what you say into one session's prompt
// and, when you stop talking, asks this module to send it. The turn is marked as spoken, so the
// UserPromptSubmit hook can tell the session it is being heard, and when the turn ends the
// opening prose of its reply is read back; tables, code and anything under a heading stay on
// screen. The session is the one talking: nothing here writes the words, except for a reply
// that opens with something only an eye can use.
import { isClaudeSession, type ServerMessage, type Session } from "@henry/shared";
import { config } from "./config";
import * as db from "./db";
import { readHistory } from "./history";
import { askBackend } from "./overseer";
import { speak } from "./voice";
import { warmUp } from "./voice-warm";

/** A send the session has not taken yet (it queues behind a running turn) still counts for this long. */
const PENDING_MS = 10 * 60_000;
/** How much of a turn's words must reappear at the end of the prompt for it to be that turn. */
const MATCH_CHARS = 60;
/** Well under a minute of speech; a reply with more to say than that says it on screen. */
const SPOKEN_CHARS = 700;
/** A short list reads as sentences; a long one is a thing to look at. */
const LIST_ITEMS = 5;
const LIST_ITEM_CHARS = 240;
/** After the first sentence, which goes alone so the voice starts early. */
const CHUNK_CHARS = 280;
/** The first piece: a "Sure." takes the next sentence with it, and a long sentence is cut short. */
const FIRST_MIN_CHARS = 12;
const FIRST_CHARS = 110;
/** Voices rendered at once: each is a process, and a local model is hundreds of MB. */
const VOICES = 2;
const REWRITE_CHARS = 6_000;
const REWRITE_TIMEOUT_MS = 20_000;
/** Without `last_assistant_message` the reply is read from the transcript, which the Stop hook can beat to disk. */
const SETTLE_MS = 1_500;
/** A transcript line older than this was not written just now. */
const FRESH_MS = 20_000;
/** How much of two messages must match for them to be the same message. */
const SAME_CHARS = 160;
/** How long after a reply is read out a notice for the same session would only repeat it. */
const SPOKE_MS = 20_000;

export const NOTE = `The user said this message aloud, through Henry's talk mode, and is listening rather than reading. Their words reached you as speech-to-text, so expect misheard names and identifiers; take the nearest name you know and carry on.

Everything you write to them during this turn is read aloud by a text-to-speech voice as you write it: the lines between your tool calls as well as your final message. So write only what you mean them to hear. Before work that will take more than a few seconds, say one short sentence about what you are going to do, then do it. While you work, speak only when there is something worth hearing: a finding that changes the plan, something you need from them, or a warning before you do anything that will interrupt them. Do not narrate your steps: every line you write is one they have to listen to. Finish with the answer, without repeating what you already said.

This is a conversation, so talk the way you would across a desk: casual, plain, and short. Give the answer first, in one to three sentences, then stop and let them reply. They can always ask for more, and they cannot skim or skip what you say, so a long answer costs them far more aloud than on a page. Leave out the background, the caveats that do not change what they do next, the list of everything you did, and the offers of what you could do next. If there is a lot they might want, say the one thing that matters and that the rest is on screen or theirs for the asking. No markdown, no code, no file paths or symbols: describe code, do not quote it.

Only the opening prose of each message is spoken. If there is material to read (a table, code, command output, a long list, detail they may want to check), say in a sentence that it is on screen, then put it after the spoken part, starting with a heading, a table or a code block. Everything from there on is shown and not spoken.`;

export const REWRITE_PROMPT = `A developer asked their coding agent something out loud and is listening for the answer. The agent's reply opens with material that cannot be read aloud. You are given the reply. Say what it tells them in two or three plain sentences, to be heard: the conclusion first, then the one or two things worth knowing, and that the detail is on screen. No markdown, no code, no file paths, no symbols.`;

let emit: (msg: ServerMessage) => void = () => {};
export function setBroadcast(fn: (msg: ServerMessage) => void): void {
  emit = fn;
}

const pending = new Map<string, { text: string; at: number }>();
/** Sessions in a spoken turn, and when its prompt went in. */
const awaiting = new Map<string, number>();
/** What a session is saying in its spoken turn: one message after another, never over each
 * other, and never the same one twice (the final message reaches here from the transcript and
 * from the Stop hook both). */
interface Voice {
  ctrl: AbortController;
  line: Promise<void>;
  said: string[];
}
const voices = new Map<string, Voice>();
const spokeAt = new Map<string, number>();
/** The prompt (by its event time) whose reply was last read out, per session. */
const answered = new Map<string, number>();

const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Why a spoken turn cannot be sent to this session right now. */
export function refusal(s: Session | undefined): string | undefined {
  if (!s || s.status !== "running") return "no such running session on this machine";
  // Enter in a shell runs whatever whisper heard.
  if (!isClaudeSession(s) || !s.claudeActive) return "talk mode needs a session with Claude running in it";
  // The words would land in a permission dialog, and the Enter would answer it.
  if (s.activity === "needsInput") return `${s.title} is waiting on a prompt of its own; answer that at the keyboard first`;
  return undefined;
}

/** The window is about to send `text`, which it typed into this session's prompt as you spoke.
 * Whatever is still being read out from the turn before is cut short: you have moved on. */
export function begin(sessionId: string, text: string, now = Date.now()): void {
  pending.set(sessionId, { text, at: now });
  voices.get(sessionId)?.ctrl.abort();
  voices.delete(sessionId);
  // The session's turn is the time the voice has to load in, if it is not loaded already.
  warmUp();
}

/** UserPromptSubmit: the note for a prompt that was spoken, and nothing for one that was typed.
 * A typed prompt can go in ahead of a spoken one waiting behind a running turn, so the prompt
 * has to end with the words that were said. */
export function contextFor(sessionId: string, prompt: string | undefined, now = Date.now()): string | undefined {
  const p = pending.get(sessionId);
  if (!p) return undefined;
  if (now - p.at > PENDING_MS) return void pending.delete(sessionId);
  const said = squash(p.text).slice(-MATCH_CHARS);
  if (prompt !== undefined && said && !squash(prompt).includes(said)) return undefined;
  pending.delete(sessionId);
  awaiting.set(sessionId, now);
  // A new turn may say again what the last one said.
  const voice = voices.get(sessionId);
  if (voice) voice.said = [];
  return NOTE;
}

/** Whether this session's turn is being answered aloud here, so a spoken notice for it would
 * say the same thing twice. */
export function answersAloud(sessionId: string, now = Date.now()): boolean {
  return awaiting.has(sessionId) || now - (spokeAt.get(sessionId) ?? 0) < SPOKE_MS;
}

const BREAK = /^(```|~~~|#{1,6}\s|\||<(details|table|pre)\b)|^([-*_])(\s*\3){2,}$/i;
const ITEM = /^(?:[-*+]|\d+[.)])\s+(.*)$/;

/** Markdown marks out of a line of prose, leaving what a voice should say. */
function plain(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/(^|[\s(])\*([^*\s][^*]*)\*/g, "$1$2")
    .replace(/^>\s?/, "")
    .replace(/\s+/g, " ")
    .trim();
}

const sentences = (text: string) => text.split(/(?<=[.!?])\s+/).filter(Boolean);

/**
 * The part of a reply that is said, and whether there is more to look at. The opening prose is
 * said, up to the first thing that only works on a screen: a code block, a table, a heading, a
 * rule, a long list. Decided from the shape of the message, not from a marker the session would
 * have to remember, so a reply that ignores the note still never has a table read out.
 */
export function spokenPart(reply: string, max = SPOKEN_CHARS): { spoken: string; more: boolean } {
  const lines = reply.replace(/\r/g, "").split("\n");
  const out: string[] = [];
  let i = 0;
  for (; i < lines.length; i++) {
    const line = lines[i]!.trim();
    if (!line) continue;
    if (BREAK.test(line)) break;
    if (ITEM.test(line)) {
      const items: string[] = [];
      let end = i;
      for (; end < lines.length; end++) {
        const item = lines[end]!.trim().match(ITEM);
        if (!item) break;
        items.push(plain(item[1]!));
      }
      if (items.length > LIST_ITEMS || items.some((t) => t.length > LIST_ITEM_CHARS)) break;
      for (const t of items) if (t) out.push(/[.!?:]$/.test(t) ? t : `${t}.`);
      i = end - 1;
      continue;
    }
    const said = plain(line);
    if (said) out.push(said);
  }
  let more = lines.slice(i).some((l) => l.trim());
  let spoken = "";
  for (const s of sentences(out.join(" "))) {
    if (spoken && spoken.length + s.length + 1 > max) {
      more = true;
      break;
    }
    spoken = spoken ? `${spoken} ${s}` : s;
  }
  return { spoken: spoken.slice(0, max * 2), more };
}

/** What is said, in the pieces it is rendered in: the first sentence alone, because a voice
 * takes seconds to start and should start on as little as it can, then a few sentences at a time. */
export function chunks(spoken: string): string[] {
  const all = sentences(spoken);
  if (all.length > 1 && all[0]!.length < FIRST_MIN_CHARS) all.splice(0, 2, `${all[0]} ${all[1]}`);
  // A long opening is cut at a comma: rendering takes a share of the audio's length, and the
  // wait before the first word is the one that is felt.
  const head = all[0] ?? "";
  if (head.length > FIRST_CHARS) {
    const cut = head.slice(0, FIRST_CHARS).search(/[,;:][^,;:]*$/);
    if (cut >= FIRST_MIN_CHARS) all.splice(0, 1, head.slice(0, cut + 1), head.slice(cut + 1).trim());
  }
  const out: string[] = [];
  let at = "";
  for (const s of all) {
    if (at && (out.length === 0 || at.length + s.length + 1 > CHUNK_CHARS)) {
      out.push(at);
      at = s;
    } else at = at ? `${at} ${s}` : s;
  }
  if (at) out.push(at);
  return out;
}

function lastReply(s: Session): string | undefined {
  try {
    const turns = readHistory(s.id, 40).turns.filter((t) => t.role === "assistant" && !t.sidechain);
    for (let i = turns.length - 1; i >= 0; i--) {
      const text = turns[i]!.blocks.filter((b) => b.kind === "text").map((b) => b.text).join("\n\n");
      if (text.trim()) return text;
    }
  } catch {
    // no transcript yet
  }
  return undefined;
}

async function rewrite(reply: string, signal: AbortSignal): Promise<string | undefined> {
  try {
    const line = await askBackend(REWRITE_PROMPT, reply.slice(0, REWRITE_CHARS), signal, config.voice.announceModel ?? "claude-haiku-5-5");
    return line ? spokenPart(line).spoken : undefined;
  } catch (e) {
    if (!signal.aborted) console.warn(`[talk] no rewrite: ${e instanceof Error ? e.message : e}`);
    return undefined;
  }
}

/** Stop: read the reply to a spoken turn back. Does nothing for a turn that was typed. */
export async function onStop(s: Session, lastMessage: string | undefined, now = Date.now()): Promise<void> {
  // The daemon restarts freely, and a restart mid-turn forgets the turn was spoken; the prompt's
  // own event remembers. `answered` keeps a second Stop on the same prompt from repeating it.
  const prompt = db.lastPrompt(s.id);
  const marked = !!prompt?.spoken && answered.get(s.id) !== prompt.ts;
  if (!awaiting.delete(s.id) && !marked) return;
  if (prompt) answered.set(s.id, prompt.ts);
  spokeAt.set(s.id, now);
  let reply = lastMessage;
  if (!reply?.trim()) {
    await Bun.sleep(SETTLE_MS);
    reply = lastReply(s);
  }
  await queue(s.id, reply ?? "", true);
  spokeAt.set(s.id, Date.now());
}

/**
 * The session wrote something to the user mid-turn (transcript.ts, as the line lands). In a
 * spoken turn that is said too, so "let me check" is heard before the checking and not after.
 * Only a line written just now: a daemon that has just started reads each transcript from the
 * top, and none of that is news.
 */
export function onSaid(sessionId: string, text: string, at: number, now = Date.now()): void {
  if (now - at > FRESH_MS || !text.trim()) return;
  // Since the spoken prompt: the tail can deliver the turn before's last line after it.
  let since = awaiting.get(sessionId);
  if (since === undefined) {
    const prompt = db.lastPrompt(sessionId);
    if (prompt?.spoken && answered.get(sessionId) !== prompt.ts) since = prompt.ts;
  }
  if (since === undefined || at < since) return;
  void queue(sessionId, text, false);
}

function queue(sessionId: string, text: string, final: boolean): Promise<void> {
  let voice = voices.get(sessionId);
  if (!voice) voices.set(sessionId, (voice = { ctrl: new AbortController(), line: Promise.resolve(), said: [] }));
  const key = squash(text).slice(0, SAME_CHARS);
  if (key && voice.said.includes(key)) return voice.line;
  // A mid-turn message with nothing to say is left for the Stop, which may put it into words.
  if (!final && !spokenPart(text).spoken) return voice.line;
  if (key) voice.said.push(key);
  const { ctrl } = voice;
  voice.line = voice.line
    .then(() => utter(sessionId, text, final, ctrl))
    .catch((e) => console.warn(`[talk] ${e instanceof Error ? e.message : e}`));
  return voice.line;
}

async function utter(sessionId: string, text: string, final: boolean, ctrl: AbortController): Promise<void> {
  if (ctrl.signal.aborted) return;
  // Each message is a turn of its own to the window: talking over one stops that one only.
  const turn = crypto.randomUUID();
  const say = (seq: number, last: boolean, text: string, audio?: string, more?: boolean) =>
    emit({ type: "talk:say", say: { sessionId, turn, seq, last, text, ...(audio ? { audio } : {}), ...(more ? { more } : {}) } });
  let { spoken, more } = spokenPart(text);
  if (!spoken && more) {
    const timer = setTimeout(() => ctrl.abort(), REWRITE_TIMEOUT_MS);
    spoken = (await rewrite(text, ctrl.signal)) ?? "";
    clearTimeout(timer);
    if (!spoken && !ctrl.signal.aborted) spoken = "The answer is on screen.";
  }
  if (ctrl.signal.aborted) return;
  const parts = chunks(spoken);
  if (!parts.length) return final ? say(0, true, "") : undefined;
  const rendered: Promise<string | undefined>[] = [];
  const render = (i: number) =>
    (rendered[i] ??= (async () => {
      if (i >= VOICES) await rendered[i - VOICES];
      if (ctrl.signal.aborted) return undefined;
      try {
        return Buffer.from(await speak(parts[i]!)).toString("base64");
      } catch (e) {
        console.warn(`[talk] no voice: ${e instanceof Error ? e.message : e}`);
        return undefined;
      }
    })());
  for (let i = 0; i < parts.length; i++) render(i);
  for (let i = 0; i < parts.length; i++) {
    const audio = await rendered[i];
    if (ctrl.signal.aborted) return;
    const last = i === parts.length - 1;
    say(i, last, parts[i]!, audio, last && more);
  }
}

export function resetForTests(): void {
  pending.clear();
  awaiting.clear();
  spokeAt.clear();
  answered.clear();
  for (const v of voices.values()) v.ctrl.abort();
  voices.clear();
}
