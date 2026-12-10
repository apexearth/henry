// Talking to Henry. The panel records while a key is held, posts the clip here, and this
// module runs the round trip: whisper.cpp transcribes it, the overseer's backend answers it
// over the overseer's own context, and the platform voice (or a configured command) speaks
// the answer back as a WAV.
//
// Two things make the transcription better than a generic assistant's. Henry already knows
// what its sessions and repos are called, so those names go in as whisper's initial prompt
// and bias the decode toward them; and whatever still comes back mangled is matched against
// the same list rather than trusted literally. "Dune versus squid" survives both ways.
//
// Push-to-talk on purpose: the key release ends the utterance, so there is no voice activity
// detection to tune. The panel keeps the capture device open for a minute between holds, with
// its tracks disabled, because opening one costs the first words of whatever you were saying.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { RepoState, Session, VocabTerm, VoiceAction, VoiceContextSlice, VoiceReply, VoiceVocabulary } from "@henry/shared";
import { config } from "./config";
import * as db from "./db";
import * as federation from "./federation";
import * as git from "./git";
import * as notes from "./notes";
import { readHistory } from "./history";
import { askBackend, eventLine, liveSessions, oneLine, safeRepos, sessionDetail, sessionHeader } from "./overseer";
import { STT_INSTALL_HINT, speakSpec } from "./platform";
import { speakWarm } from "./voice-warm";

/** Long enough for a held key, short enough that a stuck one cannot fill the disk. */
export const MAX_CLIP_BYTES = 8 << 20;
/** Speech gate: a 20 ms frame counts as voiced above -40 dBFS RMS, and a clip needs 120 ms of
 * voiced frames before whisper hears it. The browser's noise suppression puts a held-but-silent
 * mic well under that; a quiet word still clears it. */
const WAV_HEADER_BYTES = 44;
const FRAME_SAMPLES = 320;
const VOICED_RMS = 0.01;
const VOICED_FRAMES = 6;
/** Generous: whisper on a machine busy building something can take many times its usual
 * second, and a clip killed for being slow is words you have to say again. */
const STT_TIMEOUT_MS = 120_000;
const TTS_TIMEOUT_MS = 30_000;
const ANSWER_TIMEOUT_MS = 30_000;
/** whisper takes n_text_ctx/2 tokens of initial prompt; this stays well inside it. */
const BIAS_CHARS = 700;
/** Continuous dictation's last words, carried into the next clip's prompt. Taken out of the
 * bias budget rather than added to it: whisper keeps the *end* of an overlong prompt, so an
 * overflow would cut your own vocabulary, which leads the list. */
const AFTER_CHARS = 200;
/** Names lifted from the conversation (conversationNames): from this many of its last turns,
 * and at most this many of them, so they cannot crowd out the open sessions and repos. */
const SAID_TURNS = 30;
const SAID_TERMS = 24;
/** A relayed message is a sentence, not a payload. */
const MAX_RELAY_CHARS = 1_000;
/** Sessions described in detail in one answer's context, across every machine. Each machine
 * offers up to this many of its own and the merge keeps the most recently active. */
const SESSIONS_IN_CONTEXT = 8;
/** How much of the live session's actual conversation rides along (conversationTail). */
const TAIL_TURNS = 8;
const TAIL_BLOCK_CHARS = 1_500;
const TAIL_CHARS = 6_000;
/** A paired daemon that has not answered by then is described from what this one already
 * holds about it (the roster) rather than holding the answer up. */
const PEER_CONTEXT_TIMEOUT_MS = 4_000;
/** Repos named per machine as places a new session can open. */
const REPOS_IN_CONTEXT = 60;
/** The spoken thread: how many exchanges ride along, how long each side of one may be, and
 * how long a silence turns the next question into a new conversation. */
const THREAD_TURNS = 10;
const THREAD_TURN_CHARS = 600;
const THREAD_IDLE_MS = 30 * 60_000;

export const SYSTEM_PROMPT = `You are Henry's voice. You speak with the person whose Claude Code sessions you watch, while they work. You are given the event stream, safeguard flags, repo-level git summaries, the user's list of what sessions are waiting on them for, and the tail of the actual conversation in the session they are working in — what was said, word for word, rather than a summary of it. The sessions may be spread over several machines; each is marked "here" or "on <machine>", and you see all of them the same way, so answer about the whole picture unless they ask about one machine.

Asked for a summary, what is going on, what they should be thinking about, or what they may have forgotten: sweep every session and lead with what needs them — a session waiting on input or asking for them, an unread flag, unpushed or uncommitted work, something that has gone quiet mid-task — before anything that is simply progressing. Name the session for each point.

That conversation carries code, paths and diffs. Speak the prose and describe the code: say what a change does and where it lands, never read symbols, punctuation or paths out character by character. Asked for the end of the last response, give its final point in a sentence or two in your own words, keeping any number, name or question it ended on — and if it ended by asking something, say so, because that is usually why they asked.

Everything you say is spoken aloud, so write to be heard, not read. One to three sentences, under forty words unless asked for more. No markdown, no backticks, no bullet points, no headings. Never speak a file path: say "the git watcher file", not "packages slash daemon slash source slash git dot ts". Never spell out a session id. Use the session's name as the user says it.

The user's words reach you as speech-to-text, so expect transcription errors, especially in names, identifiers and technical terms. The context lists the live sessions, repos and branches by name. When a transcribed word is close to one of those, assume the known name and carry on; do not repeat the garbled version back. Ask a short clarifying question only when two names are equally plausible.

Answer first, context second. If they ask what is happening somewhere, lead with the one thing that matters, then at most two sentences of detail. If little has changed, say so and stop. Never invent activity that is not in the context.

This is a conversation, not a series of one-off questions. When the context includes what has been said so far, read the new utterance against it: "why", "and the other one", "go back to that", "what do you think" refer to the thread, and an idea they are bouncing off you deserves a reply that builds on what you both already said rather than a fresh summary. The rest of the context is fetched anew for every question, so where the thread and the context disagree about a session, the context is current and your earlier answer is what you knew then.

The roster at the top lists every running session and is the only thing you may count from; the detailed blocks below it cover just the most recently active few, so never say how many sessions there are by counting those, and never say a session does not exist because it has no detail. Asked about one that is only on the roster, use what the roster says — where it is and how long it has been quiet — and say plainly that you have no detail on it. "Quiet" there means Henry has not heard from it, which is not the same as nothing happening: a session whose hooks are not reaching Henry looks identical to an idle one, so say it has gone quiet rather than that it is doing nothing.

When the user asks to be taken to a session, put "GO: <session name>" on the first line by itself, copying the name from the context, then say one sentence about what is going on there. Use GO only when they asked to move; answering a question about a session is not a reason to switch them away from what they are looking at.

When the user asks you to tell another session something, or to pass on, relay or send a message, put "TELL: <session name>" on the first line by itself and the message on the lines after it. Write the message in the user's own voice, as an instruction to that session, in the first person: they are talking through you, not about you. Keep their intent and their specifics, drop the speech-to-text noise, and do not add requirements they did not state. Henry types it into that session and leaves it unsent for them to read; the confirmation is spoken for you, so write nothing else. Use TELL only when they asked to pass something on.

When the user asks you to open, start or spin up a new session in a repo or project, put "OPEN: <repo name>" on the first line by itself, copying the name from the list of repos that can be opened, with " on <machine>" after it when the repo is on a paired machine rather than here. If they said what the session should do, write that on the lines after, in the user's own voice and in the first person, as an instruction to the new session, keeping their specifics and dropping the speech-to-text noise; if they gave it no task, write nothing after the first line. Henry starts the session and types the instruction into its prompt unsent; the confirmation is spoken for you, so write nothing else. Use OPEN only when they asked for a session to be opened: a question about a repo is not a reason to open one.`;

/**
 * Every running session on every machine, this machine's most recently active first. What a
 * spoken name is matched against: the roster names all of them, so a GO or a TELL aimed at any
 * of them has to find it, not just the few described in detail.
 */
function allRunning(): Session[] {
  return [...liveSessions(Number.MAX_SAFE_INTEGER), ...federation.peerSessions().filter((s) => s.status === "running")];
}

/** A session's repos wherever it lives: git.ts for a local one, the link's mirror for a peer's. */
function reposOf(s: Session): RepoState[] {
  return s.peer ? federation.linkNamed(s.peer)?.repos[s.id] ?? [] : safeRepos(s.id);
}

/**
 * Everything whisper is told to expect, in the order it would be missed.
 *
 * Words you set yourself come first and are never dropped: they are the ones whisper has no
 * other way to learn ("subsquid" is not a word, and nothing in a repo layout spells it). Then
 * the names of what is open, then the files the session is actually touching.
 */
export async function vocabulary(sessionId?: string): Promise<VocabTerm[]> {
  const out: VocabTerm[] = [];
  const seen = new Set<string>();
  const add = (term: string, source: VocabTerm["source"]) => {
    const key = squash(term);
    if (!key || key.length < 2 || seen.has(key)) return;
    // TODO.md, ISSUES.md, README: a file named in capitals is an ordinary word spelled by a
    // filename convention. Primed with it, whisper and canonicalize shout "to-do" back as TODO.
    if (source !== "you" && shouting(term)) return;
    seen.add(key);
    out.push({ term, source });
  };
  for (const w of config.voice.vocabulary ?? []) add(w, "you");
  // Ahead of the open names: a word already said in the conversation is the likeliest to be said
  // again, and the cap keeps it from crowding everything else out.
  for (const w of conversationNames(conversationText(sessionId))) add(w, "said");
  for (const s of allRunning()) {
    if (s.title) add(s.title, "session");
    for (const r of reposOf(s)) {
      add(r.name, "repo");
      if (r.branch) add(r.branch, "branch");
    }
  }
  if (sessionId) for (const w of await sessionWords(sessionId)) add(w, "file");
  return out;
}

/**
 * The prose of the conversation the speaker is in, oldest first: the session's own turns, and
 * what Henry said back in the spoken thread. Not the user's side of the thread, which is
 * whisper's own output and would feed a mishearing back in as a word to expect. Tool calls,
 * results and thinking are left out: names worth hearing are the ones someone wrote to a person.
 */
function conversationText(sessionId?: string): string[] {
  const out: string[] = [];
  if (sessionId) {
    try {
      const { turns } = readHistory(sessionId, SAID_TURNS * 4);
      for (const t of turns.filter((t) => !t.sidechain).slice(-SAID_TURNS)) {
        for (const b of t.blocks) if (b.kind === "text") out.push(b.text);
      }
    } catch {
      // a peer's session, or no transcript yet
    }
  }
  for (const e of recentThread()) out.push(e.henry);
  return out;
}

const NOT_NAMES = new Set(["I", "I'm", "I've", "I'll", "I'd", "OK", "Ok"]);

/**
 * The words in a conversation that look like names rather than English: code in backticks,
 * camelCase and snake_case, letters run into digits, and a capital in the middle of a sentence.
 * Not a bare hyphen: "half-written" is English whisper already spells, though three words or more
 * hyphenated and said twice are jargon. Those are what whisper mishears ("sessiond", "ConPTY", "Kokoro") while the word is
 * on the screen in front of you; it already knows ordinary words. Most often said first, ties to
 * the most recent.
 */
export function conversationNames(texts: string[], max = SAID_TERMS): string[] {
  const seen = new Map<string, { term: string; count: number; last: number }>();
  let at = 0;
  const token = /[A-Za-z0-9][\w'-]*[A-Za-z0-9]/g;
  const note = (term: string) => {
    const key = term.toLowerCase();
    const hit = seen.get(key);
    if (hit) {
      hit.count++;
      hit.last = at;
      // ConPTY over conpty: the capitals are how the name is written.
      if (hit.term === key) hit.term = term;
    } else seen.set(key, { term, count: 1, last: at });
  };
  const qualified = new Set<string>();
  const capital = new Set<string>();
  const lower = new Set<string>();
  const compound = new Set<string>();
  for (const raw of texts) {
    const text = raw.replace(/<[^>]*>/g, " ").replace(/\bhttps?:\/\/\S+/g, " ");
    const coded = new Set<number>();
    // One identifier in backticks, not a command: `git pull --ff-only` is three ordinary words.
    for (const m of text.matchAll(/`([\w.-]{2,60})`/g)) for (let i = m.index; i < m.index + m[0].length; i++) coded.add(i);
    for (const m of text.matchAll(token)) {
      at++;
      const word = m[0].replace(/'s$/, "");
      if (word.length < 3 || word.length > 40 || /^\d+$/.test(word) || NOT_NAMES.has(word)) continue;
      // A commit hash, or a folder in a path: nobody says either.
      if (/^[0-9a-f-]{6,}$/.test(word) && /\d/.test(word)) continue;
      if (/[\\/]/.test(text[m.index - 1] ?? "") || /[\\/]/.test(text[m.index + m[0].length] ?? "")) continue;
      // An extension, not a word: the "ts" of voice.ts, the "json" of config.json.
      if (text[m.index - 1] === "." && word.length <= 4 && /^[a-z]+$/.test(word)) continue;
      const before = text.slice(0, m.index).trimEnd();
      const midSentence = before !== "" && !/[.!?:;\n\-*#>(|"'`]$/.test(before);
      const key = word.toLowerCase();
      if (coded.has(m.index) || /[a-z][A-Z]/.test(word) || /[A-Za-z]\d|\d[A-Za-z]/.test(word) || /[A-Za-z]_[A-Za-z]/.test(word)) qualified.add(key);
      else if (midSentence && /^[A-Z][a-z]/.test(word)) capital.add(key);
      else if (/^[A-Za-z]+(-[A-Za-z]+){2,}$/.test(word)) compound.add(key);
      if (word === key) lower.add(key);
      note(word);
    }
  }
  // "the Notes panel" capitalises a word that is lower case everywhere else; Kokoro never is.
  for (const key of capital) if (!lower.has(key)) qualified.add(key);
  // "speech-to-text" said again and again is the conversation's jargon, heard as "speechless
  // hacks" without it; an "up-to-date" in passing is English.
  for (const key of compound) if (seen.get(key)!.count >= 2) qualified.add(key);
  return [...seen]
    .filter(([key]) => qualified.has(key))
    .map(([, v]) => v)
    .sort((a, b) => b.count - a.count || b.last - a.last)
    .slice(0, max)
    .map((v) => v.term);
}

/**
 * whisper's initial prompt, and what did not fit.
 *
 * Phrased as a sentence because that is what biases a language model's decode; a bare list
 * reads as noise to it. The cap is whisper's, not ours (it takes n_text_ctx/2 tokens), but what
 * falls off the end used to do so silently — a word could be absent for no visible reason and
 * no way to find out. Now the overflow is returned so the panel can show it.
 */
export function biasFrom(terms: VocabTerm[], budget = BIAS_CHARS): { prompt: string; used: VocabTerm[]; dropped: VocabTerm[] } {
  if (!terms.length) return { prompt: "", used: [], dropped: [] };
  const lead = "The speaker is a developer talking about these projects and sessions: ";
  const used: VocabTerm[] = [];
  const dropped: VocabTerm[] = [];
  let length = lead.length + 1;
  for (const t of terms) {
    const cost = t.term.length + 2;
    if (length + cost > budget) dropped.push(t);
    else {
      used.push(t);
      length += cost;
    }
  }
  return { prompt: used.length ? `${lead}${used.map((t) => t.term).join(", ")}.` : "", used, dropped };
}

/** Letters and digits only: "sub-squid", "Sub Squid" and "subsquid" all come down to the same. */
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
/** Capitals and no lower case: "TODO", "ISSUES", "CLAUDE_MD". */
const shouting = (s: string) => /[A-Z]/.test(s) && !/[a-z]/.test(s);

/**
 * Put known words back the way they are spelled.
 *
 * Telling whisper a word exists makes it likelier, not certain: it still writes "sub-squid" for
 * subsquid and "session D" for sessiond, because those are the spellings English suggests. Any
 * run of up to three transcribed words whose letters and digits match a known term is replaced
 * by the term, so the spelling you use is the spelling that reaches the model — and the one that
 * lands in a session when you dictate.
 */
export function canonicalize(text: string, terms: VocabTerm[]): string {
  const byKey = new Map<string, VocabTerm>();
  for (const t of terms) {
    if (!squash(t.term) || (t.source !== "you" && shouting(t.term))) continue;
    byKey.set(squash(t.term), t);
  }
  if (!byKey.size) return text;
  const tokens = text.split(/(\s+)/);
  const words = tokens.map((t, i) => (i % 2 === 0 ? t : null));
  for (let i = 0; i < tokens.length; i += 2) {
    for (let n = Math.min(3, (tokens.length - i + 1) / 2); n >= 1; n--) {
      const span = tokens.slice(i, i + n * 2 - 1);
      const joined = span.join("");
      // Punctuation that ends a sentence belongs to the sentence, not to the word.
      const trail = joined.match(/[.,!?;:]+$/)?.[0] ?? "";
      const core = trail ? joined.slice(0, -trail.length) : joined;
      const hit = byKey.get(squash(core));
      if (!hit || squash(core).length < 3) continue;
      // Whisper's word differing only in case ("issues" against Issues.tsx) is an English word
      // whisper already cased for the sentence. Only your own vocabulary overrides that.
      if (n === 1 && hit.source !== "you" && core.toLowerCase() === hit.term.toLowerCase()) break;
      words[i] = hit.term + trail;
      for (let k = i + 1; k < i + n * 2 - 1; k++) words[k] = "";
      i += (n - 1) * 2;
      break;
    }
  }
  return tokens.map((t, i) => (i % 2 === 0 ? (words[i] ?? t) : words[i] === "" ? "" : t)).join("");
}

const DOTS = String.raw`(?:\.{2,}|…)+`;
const SEAM = new RegExp(String.raw`\s*${DOTS}\s+([A-Za-z][\w']*)`, "g");
const EDGE_DOTS = new RegExp(String.raw`^\s*${DOTS}\s*|\s*${DOTS}\s*$`, "g");

/**
 * Pauses out of dictated text. Whisper hears a breath as "make it... Better", and a clip cut at
 * a pause as ending "make it...". Every "..." is a pause, not something you said: it goes, and
 * the word after it continues the sentence. "I" and your known names keep their capital.
 * Whether a clip's first word continues the clip before is whisper's call (see `transcribe`).
 */
export function smoothDictation(heard: string, terms: VocabTerm[]): string {
  const keep = new Set(terms.map((t) => t.term.split(/\s+/)[0]!));
  const lower = (w: string) => (/^I('|$)/.test(w) || keep.has(w) || !/^[A-Z][a-z']*$/.test(w) ? w : w.toLowerCase());
  return heard.replace(SEAM, (_, w: string) => ` ${lower(w)}`).replace(EDGE_DOTS, "").trim();
}

/**
 * Every running session there is, one line each, on every machine.
 *
 * The detailed blocks below are capped — they cost real tokens each — and for a while that cap
 * *was* the whole list, so a question about a session outside the top few got "I only see eight
 * sessions", which is both wrong and unfalsifiable from the user's side: the rail in front of
 * them plainly showed fifteen. A roster is cheap enough to be complete, so the count is always
 * right and nothing is invisible, while detail stays where the work is.
 *
 * Each line carries how long the session has been quiet, because Henry's idea of "active" is
 * the last hook it received: a session whose hooks are not reaching the daemon looks idle here
 * no matter what is happening inside it, and the model must not describe those as busy.
 */
function roster(seen: Map<string, number>, shown: Set<string>): string {
  const all = allRunning();
  const peers = all.filter((s) => s.peer).length;
  const line = (s: Session) => {
    // A peer's times come with its context slice, which names only its recently active few;
    // one outside that set is quiet by definition, just not measurably so from here.
    const last = seen.get(s.id);
    const quiet = last ? `quiet ${minutes(Date.now() - last)}` : s.peer ? "not among that machine's recently active" : "never reported to Henry";
    const where = s.peer ? `on ${s.peer}` : "here";
    return `  - "${s.title}" (${where}, ${s.cwd}) — ${quiet}${shown.has(s.id) ? ", detailed below" : ""}`;
  };
  if (!all.length) return "";
  const machines = peers ? `${all.length - peers} on this machine and ${peers} on paired machines` : `all on this machine`;
  return `Every running session right now — ${all.length} in total, ${machines}. This list is complete; the detail further down covers only the most recently active:\n${all.map(line).join("\n")}`;
}

const minutes = (ms: number) => {
  const m = Math.round(ms / 60_000);
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
};

/** What each live session has actually been doing, straight from the event stream: already in
 * SQLite and free to read, and without it voice knows a session's title and nothing more. */
function activityLines(sessionId: string): string {
  return db
    .listEvents({ sessionId, limit: 10 })
    .map((e) => `    ${eventLine(e, 140)}`)
    .join("\n");
}

/**
 * What this daemon knows about its own sessions, in the shape every daemon answers
 * `/api/voice/context` with. The same function serves a question asked here and a question
 * asked on a paired machine, which is what makes the two machines' halves of one answer
 * agree: nothing is described differently for being remote.
 */
export async function contextSlice(): Promise<VoiceContextSlice> {
  const seen = db.lastEventTimes();
  const live = liveSessions(SESSIONS_IN_CONTEXT);
  const sessions = live.map((s) => ({ id: s.id, lastEventAt: seen.get(s.id) ?? s.createdAt, detail: sessionDetail(s.id), activity: activityLines(s.id) }));
  const tail = live[0] ? conversationTail(live[0]) : "";
  let repos: VoiceContextSlice["repos"] = [];
  try {
    repos = (await git.listRepos(config.reposRoot)).slice(0, REPOS_IN_CONTEXT).map((r) => ({ name: r.name, path: r.path }));
  } catch {
    // no repos root yet; a session can still be opened by path elsewhere
  }
  return { sessions, tail: live[0] && tail ? { sessionId: live[0].id, text: tail } : undefined, repos };
}

/** Each connected peer's slice, or nothing for one that is slow or broken: the roster already
 * names its sessions, and a machine that cannot answer must not stall the machine that can. */
async function peerSlices(): Promise<{ peer: string; slice: VoiceContextSlice }[]> {
  const asked = federation.connectedLinks().map(async (l) => {
    const timeout = new Promise<undefined>((r) => setTimeout(() => r(undefined), PEER_CONTEXT_TIMEOUT_MS));
    try {
      const res = await Promise.race([l.http("GET", "/api/voice/context"), timeout]);
      if (!res?.ok) return undefined;
      const slice = (await res.json()) as VoiceContextSlice;
      if (!Array.isArray(slice.sessions)) return undefined;
      return { peer: l.rec.name, slice: { ...slice, repos: Array.isArray(slice.repos) ? slice.repos : [] } };
    } catch {
      return undefined;
    }
  });
  return (await Promise.all(asked)).filter((x): x is { peer: string; slice: VoiceContextSlice } => !!x);
}

/** A repo a new session can open in, on whichever machine holds it. */
export interface OpenTarget {
  name: string;
  path: string;
  peer?: string;
}

interface Placed {
  session: Session;
  where: string;
  lastEventAt: number;
  detail: string;
  activity: string;
}

/**
 * Every machine's picture, merged: the most recently active sessions across all of them get
 * the detail, whichever machine they are on, and the single most recent one gets its
 * conversation tail. The roster's times are filled from the same slices, since a link keeps
 * no event history of its own.
 */
async function gather(): Promise<{ placed: Placed[]; seen: Map<string, number>; tail: string; repos: OpenTarget[] }> {
  const [local, peers] = await Promise.all([contextSlice(), peerSlices()]);
  const seen = new Map(db.lastEventTimes());
  const all: Placed[] = [];
  const place = (session: Session, where: string, e: VoiceContextSlice["sessions"][number]) =>
    all.push({ session, where, lastEventAt: e.lastEventAt, detail: e.detail, activity: e.activity });
  for (const e of local.sessions) {
    const session = db.getSession(e.id);
    if (session) place(session, "here", e);
  }
  for (const { peer, slice } of peers) {
    const link = federation.linkNamed(peer);
    for (const e of slice.sessions) {
      const session = link?.sessions.get(e.id);
      if (!session) continue;
      seen.set(e.id, e.lastEventAt);
      place(session, `on ${peer}`, e);
    }
  }
  all.sort((a, b) => b.lastEventAt - a.lastEventAt);
  const placed = all.slice(0, SESSIONS_IN_CONTEXT);
  const top = placed[0];
  const owner = top?.session.peer ? peers.find((p) => p.peer === top.session.peer)?.slice : local;
  const tail = top && owner?.tail?.sessionId === top.session.id ? owner.tail.text : "";
  const repos: OpenTarget[] = [...local.repos, ...peers.flatMap((p) => p.slice.repos.map((r) => ({ ...r, peer: p.peer })))];
  return { placed, seen, tail, repos };
}

function detailBlocks(placed: Placed[]): string {
  if (!placed.length) return "";
  const blocks = placed.map((p) => `${sessionHeader(p.session, p.where)}\n${p.detail}`);
  return `Detail on the ${placed.length} most recently active sessions:\n\n${blocks.join("\n\n")}`;
}

function activityBlocks(placed: Placed[]): string {
  const blocks = placed.filter((p) => p.activity).map((p) => `  "${p.session.title}" (${p.where}, newest first):\n${p.activity}`);
  return blocks.length ? `Recent activity per session, newest first:\n${blocks.join("\n")}` : "";
}

/** The repos a new session can be opened in, per machine, for OPEN to copy a name from. */
function openable(repos: OpenTarget[]): string {
  if (!repos.length) return "";
  const byMachine = new Map<string, string[]>();
  for (const r of repos) {
    const key = r.peer ? `on ${r.peer}` : "here";
    byMachine.set(key, [...(byMachine.get(key) ?? []), r.name]);
  }
  return `Repos a new session can be opened in — ${[...byMachine].map(([where, names]) => `${where}: ${names.join(", ")}`).join("; ")}.`;
}

/**
 * The tail of what was actually said in a session, for "what did it just tell me" and "read me
 * the end of that answer" — questions the event stream cannot answer, because a summary of a
 * turn is not the turn.
 *
 * Only for the session at the top of the activity order: a conversation tail is the most
 * expensive thing in this context by an order of magnitude, and "the last response" almost
 * always means the one in the session being worked in. Thinking blocks are dropped (they are
 * not what anyone means by the response) and tool calls collapse to their name.
 */
export function conversationTail(session: Session): string {
  let turns;
  try {
    // Read wider than we keep: readHistory's limit counts sidechain lines too, and a turn that
    // just ran a subagent can fill the whole window with them.
    ({ turns } = readHistory(session.id, TAIL_TURNS * 4));
  } catch {
    return "";
  }
  const lines: string[] = [];
  let budget = TAIL_CHARS;
  for (const turn of turns.filter((t) => !t.sidechain).slice(-TAIL_TURNS)) {
    const parts: string[] = [];
    for (const b of turn.blocks) {
      if (b.kind === "thinking") continue;
      if (b.kind === "tool") parts.push(`(ran ${b.name ?? "a tool"})`);
      else if (b.kind === "result") parts.push(`(result: ${oneLine(b.text, 160)})`);
      else {
        const clipped = oneLine(b.text, Math.min(budget, TAIL_BLOCK_CHARS));
        budget -= clipped.length;
        parts.push(clipped);
        if (budget <= 0) break;
      }
    }
    const said = parts.filter(Boolean).join(" ").trim();
    if (!said) continue;
    lines.push(`  ${turn.role === "user" ? "you" : "it"}: ${said}`);
    if (budget <= 0) break;
  }
  if (!lines.length) return "";
  return `The most recent exchange in "${session.title}", oldest first. This is the actual conversation, not a summary:\n${lines.join("\n")}`;
}

async function run(command: string, args: string[], timeoutMs: number): Promise<{ ok: boolean; stdout: string; stderr: string }> {
  const proc = Bun.spawn([command, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { ok: code === 0, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The words a session is currently about: the basenames of the files it has touched, minus
 * their extensions. Dictated speech is aimed at an agent working in one repo, and "FilePicker"
 * or "sessiond" only survive transcription if whisper has been told they are words.
 */
async function sessionWords(sessionId: string): Promise<string[]> {
  try {
    const { repos } = await git.sessionFiles(sessionId);
    const words = new Set<string>();
    for (const r of repos) {
      for (const f of r.files.slice(0, 40)) {
        const base = f.path.split("/").pop()?.replace(/\.[^.]+$/, "");
        if (base && base.length > 2) words.add(base);
      }
    }
    return [...words];
  } catch {
    return [];
  }
}

/**
 * Whether a 16-bit mono WAV has anyone speaking in it. Whisper given silence does not say so:
 * it invents a sentence, and with a bias prompt it tends to invent one out of the prompt, so
 * a key held and released without a word came back as session names. Cheaper than whisper by
 * three orders of magnitude, and the reason an empty hold now returns nothing.
 */
export function hasSpeech(wav: Uint8Array): boolean {
  // A DataView rather than an Int16Array: the body's byteOffset need not be even.
  const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
  const count = Math.max(0, (wav.byteLength - WAV_HEADER_BYTES) >> 1);
  let voiced = 0;
  for (let at = 0; at + FRAME_SAMPLES <= count; at += FRAME_SAMPLES) {
    let sum = 0;
    for (let i = at; i < at + FRAME_SAMPLES; i++) {
      const s = view.getInt16(WAV_HEADER_BYTES + i * 2, true) / 0x8000;
      sum += s * s;
    }
    if (Math.sqrt(sum / FRAME_SAMPLES) > VOICED_RMS && ++voiced >= VOICED_FRAMES) return true;
  }
  return false;
}

/** What whisper says over noise. It learned from subtitled video, so a clip with no words in it
 * comes back as the line a video ends on; nobody dictates these to a coding agent. */
const STOCK_SENTENCES = [
  /^(thanks|thank you)( (so|very) much)? for (watching|listening)\b/,
  /^(please )?(like and )?subscribe\b/,
  /^see you (in the next (video|one)|next time)$/,
  /^(subtitles|captions|transcription|transcribed|translated|subtitled) by\b/,
  /\bamara org\b/,
];
/** Said alone in a clip, these are noise too; inside a sentence they are words. */
const STOCK_CLIPS = [/^you$/];

/** A caption for a sound rather than a word: "(dramatic music)", "*sighs*", "♪". */
const SOUND_CAPTION = /[([*][^)\]*]{0,40}\b(music|applause|laugh\w*|sigh\w*|cough\w*|silence|noise|inaudible|static|beep\w*|wind|breath\w*|clap\w*)\b[^)\]*]{0,40}[)\]*]|[♪♫]+/gi;

const ONLY_CAPTIONS = /^(\s*[*([][^*()[\]]{1,40}[*)\]]\s*)+$/;

/** A transcript without the sentences whisper invents over background noise. */
export function withoutStockPhrases(text: string): string {
  // A clip that is nothing but captions, whatever the sound: a chime comes back as "*ding*",
  // and in talk mode a clip is a turn that gets sent.
  if (ONLY_CAPTIONS.test(text) || !/[\p{L}\p{N}]/u.test(text)) return "";
  const heard = text.replace(SOUND_CAPTION, " ").replace(/\s+/g, " ").trim();
  const flat = (s: string) => s.toLowerCase().replace(/[^a-z ]+/g, " ").replace(/\s+/g, " ").trim();
  if ([...STOCK_CLIPS, ...STOCK_SENTENCES].some((r) => r.test(flat(heard)))) return "";
  const sentences = heard.match(/[^.!?]+(?:[.!?]+|$)/g) ?? [];
  return sentences
    .filter((s) => !STOCK_SENTENCES.some((r) => r.test(flat(s))))
    .join("")
    .trim();
}

/** 16 kHz mono WAV in, text out. The panel does the resampling, because the browser already
 * has an AudioContext and the daemon would otherwise need ffmpeg on two platforms.
 * `sessionId` (dictation) adds that session's own vocabulary to the bias. `after` is what
 * continuous dictation typed just before this clip: it ends the prompt, so whisper hears the
 * clip as what follows it. Its last full stop is left off, because whisper puts one at every
 * cut whether the sentence ended or not; without it whisper decides, and starts a clip that
 * carries on the sentence in lower case and a new sentence with a capital. */
export async function transcribe(wav: Uint8Array, sessionId?: string, after?: string): Promise<string> {
  const model = config.voice.sttModel;
  if (!model) throw new Error("voice.sttModel is not set");
  // Enforced here rather than at the route, so every path into whisper is capped.
  if (wav.byteLength > MAX_CLIP_BYTES) throw new Error("clip too long");
  if (!hasSpeech(wav)) return "";
  const dir = mkdtempSync(join(tmpdir(), "henry-voice-"));
  const clip = join(dir, "clip.wav");
  try {
    await Bun.write(clip, wav);
    const terms = await vocabulary(sessionId);
    let tail = (after ?? "").replace(/[\x00-\x1f\x7f]+/g, " ").trim();
    if (tail.length > AFTER_CHARS) tail = tail.slice(-AFTER_CHARS).replace(/^\S*\s+/, "");
    tail = tail.replace(/\s*(?:\.+|…)$/, "");
    const { prompt: bias } = biasFrom(terms, tail ? BIAS_CHARS - AFTER_CHARS : BIAS_CHARS);
    const prompt = [bias, tail].filter(Boolean).join(" ");
    const args = ["-m", model, "-f", clip, "-l", "en", "-nt", "-np"];
    if (config.voice.vadModel) args.push("--vad", "-vm", config.voice.vadModel);
    if (prompt) args.push("--prompt", prompt);
    const { ok, stdout, stderr } = await run(config.voice.stt, args, STT_TIMEOUT_MS);
    if (!ok) throw new Error(`${config.voice.stt} failed: ${stderr.trim().split("\n").pop() ?? "no output"}`);
    // -nt still leaves blank lines and whisper's bracketed non-speech markers ([BLANK_AUDIO]).
    const heard = withoutStockPhrases(stdout.replace(/\[[A-Z_ ]+\]/g, " ").replace(/\s+/g, " ").trim());
    if (!heard) return "";
    // Biasing makes a word likelier, not certain; this puts the ones it still mis-spells back.
    return smoothDictation(canonicalize(heard, terms), terms);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Fewer words than this is "yes, go ahead": nothing to reconstruct, and not worth the wait. */
const TIDY_MIN_WORDS = 6;
const TIDY_TIMEOUT_MS = 10_000;
const TIDY_REPLY_CHARS = 1_500;
const TIDY_NAMES = 80;
const TIDY_MAX_CHARS = 8_000;

export const TIDY_PROMPT = `You are given what a developer said aloud to their coding agent, as speech-to-text. It was transcribed in short pieces cut at each pause, so sentences are broken in the wrong places, punctuation is missing or wrong, and some words are misheard. Write it out as they meant to say it.

Fix punctuation, capitals and sentence breaks. Join fragments that are one sentence. Where a word is clearly a mishearing of one of the known names, or of something in the agent's last message, put the right word. Drop a false start they immediately corrected, and filler such as "um" and a stuttered repeat. Keep their own words and order everywhere else: do not rephrase, shorten, summarize, add anything, or answer what they asked. When unsure whether a word is wrong, leave it.

Reply with the corrected text only, on one line, with no quotes and no comment.`;

const wordsOf = (s: string) => s.toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);

/** Whether a tidied text is still what was said: about as long, and mostly the same words. A
 * model that answered the question, or summarized it, fails both. */
export function tidyHolds(raw: string, tidied: string): boolean {
  const before = wordsOf(raw);
  const after = wordsOf(tidied);
  if (!after.length || after.length < before.length * 0.6 || after.length > before.length * 1.25) return false;
  const said = new Set(before);
  return after.filter((w) => said.has(w)).length >= after.length * 0.7;
}

/** The last thing the session wrote to the user, which is what they are most likely answering. */
function lastReply(sessionId: string): string {
  try {
    const { turns } = readHistory(sessionId, SAID_TURNS * 4);
    for (const t of turns.filter((t) => !t.sidechain && t.role === "assistant").reverse()) {
      const text = t.blocks.filter((b) => b.kind === "text").map((b) => b.text).join(" ");
      if (text.trim()) return oneLine(text, TIDY_REPLY_CHARS);
    }
  } catch {
    // no transcript yet
  }
  return "";
}

/**
 * A whole dictated turn read once, as a turn. Each clip was transcribed alone, so nothing until
 * here has seen the sentence it belongs to. Whatever goes wrong (no backend, a slow one, an
 * answer that is not the same words) the text comes back as it was heard: the pass may improve
 * what you said and must never lose it.
 */
export async function tidy(text: string, sessionId?: string): Promise<string> {
  // Longer than the pass will read: all of it as it was heard, not the part that fits.
  if (text.length > TIDY_MAX_CHARS) return relaySafe(text, text.length);
  const raw = relaySafe(text, TIDY_MAX_CHARS);
  if (wordsOf(raw).length < TIDY_MIN_WORDS) return raw;
  const names = (await vocabulary(sessionId)).slice(0, TIDY_NAMES).map((t) => t.term);
  const reply = sessionId ? lastReply(sessionId) : "";
  const user = [names.length ? `Known names: ${names.join(", ")}.` : "", reply ? `The agent's last message to them: ${reply}` : "", `What they said (speech-to-text): ${raw}`].filter(Boolean).join("\n\n");
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIDY_TIMEOUT_MS);
  try {
    const out = relaySafe((await askBackend(TIDY_PROMPT, user, ctrl.signal, config.voice.announceModel ?? "claude-haiku-5-5")) ?? "", TIDY_MAX_CHARS);
    return tidyHolds(raw, out) ? out : raw;
  } catch {
    return raw;
  } finally {
    clearTimeout(timer);
  }
}

/** The answer as WAV bytes. A configured `tts` command reads text on stdin and writes a WAV on
 * stdout (that is how Kokoro and Piper are wired in); otherwise the platform voice writes a file. */
export async function speak(text: string): Promise<Uint8Array> {
  const warmed = await speakWarm(text);
  if (warmed) return warmed;
  const custom = config.voice.tts?.trim();
  if (custom) {
    const [command, ...args] = custom.split(/\s+/);
    const proc = Bun.spawn([command!, ...args], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), TTS_TIMEOUT_MS);
    try {
      proc.stdin.write(text);
      await proc.stdin.end();
      const [out, err, code] = await Promise.all([new Response(proc.stdout).arrayBuffer(), new Response(proc.stderr).text(), proc.exited]);
      if (code !== 0 || !out.byteLength) throw new Error(`${command} failed: ${err.trim().split("\n").pop() ?? "no audio"}`);
      return new Uint8Array(out);
    } finally {
      clearTimeout(timer);
    }
  }
  const dir = mkdtempSync(join(tmpdir(), "henry-say-"));
  const out = join(dir, "say.wav");
  try {
    const spec = speakSpec(text, out, config.voice.ttsVoice);
    const { ok, stderr } = await run(spec.command, spec.args, TTS_TIMEOUT_MS);
    if (!ok) throw new Error(`${spec.command} failed: ${stderr.trim().split("\n").pop() ?? "no audio"}`);
    return new Uint8Array(readFileSync(out));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What is safe to put in another session's prompt.
 *
 * "Henry types it, you press Enter" is the whole basis on which a relay is allowed at all, and
 * nothing downstream enforces it: `pty:input` is a raw write, so a single CR or LF in the
 * message *is* the Enter. A multi-line TELL is a shape the model is asked for, so this is not
 * hypothetical. Every C0 control goes — CR, LF and tab to a space, the rest dropped, which also
 * takes escape sequences with it — and the result is capped: a relay is a sentence, not a payload.
 *
 * It matters more than it looks, because the context this text is written from now includes the
 * live session's transcript, and a transcript carries tool results: file contents, command
 * output, fetched pages. Anything Henry can read can try to say "TELL:". The stripping and the
 * cap are what keep the worst case at "a strange sentence appears in your prompt, unsent".
 */
export function relaySafe(text: string, max = MAX_RELAY_CHARS): string {
  return text
    .replace(/[\r\n\t]+/g, " ")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping controls is the point
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/ {2,}/g, " ")
    .trim()
    .slice(0, max);
}

/**
 * A directive on the first line, if there is one; everything else is spoken. "GO: <name>" moves
 * the user to a session, "TELL: <name>" relays the lines beneath it into one, "OPEN: <repo>"
 * starts a session there with the lines beneath it (if any) as its first, unsent prompt.
 */
export function parseAnswer(text: string): { spoken: string; go?: string; tell?: { name: string; message: string }; open?: { name: string; message: string } } {
  const lines = text.trim().split("\n");
  const first = lines[0] ?? "";
  const rest = () => lines.slice(1).join("\n").trim();
  const go = first.match(/^GO:\s*(.+?)\s*$/i);
  if (go) return { spoken: rest(), go: go[1] };
  const tell = first.match(/^TELL:\s*(.+?)\s*$/i);
  if (tell) return { spoken: "", tell: { name: tell[1]!, message: rest() } };
  const open = first.match(/^OPEN:\s*(.+?)\s*$/i);
  if (open) return { spoken: "", open: { name: open[1]!, message: rest() } };
  return { spoken: text.trim() };
}

/**
 * Which of several named things a spoken name means. Exact name first, then containment either
 * way (whisper drops and adds small words), then the best word overlap — "dune versus squid"
 * still finds "dune vs squid" when nothing matched literally.
 */
export function matchNamed<T>(name: string, items: T[], nameOf: (t: T) => string): T | undefined {
  const want = norm(name);
  if (!want) return undefined;
  // A name of only emoji or CJK normalizes to "", and "".includes() of it is true for every
  // input — one such session would otherwise capture every GO and every relay.
  const named = items.filter((t) => norm(nameOf(t)));
  const exact = named.find((t) => norm(nameOf(t)) === want);
  if (exact) return exact;
  const contains = named.find((t) => norm(nameOf(t)).includes(want) || want.includes(norm(nameOf(t))));
  if (contains) return contains;
  const wanted = new Set(words(want));
  let best: { t: T; score: number } | undefined;
  for (const t of named) {
    const score = words(norm(nameOf(t))).filter((w) => wanted.has(w)).length;
    if (score && (!best || score > best.score)) best = { t, score };
  }
  return best?.t;
}

export function matchSession(name: string, live: Session[]): Session | undefined {
  return matchNamed(name, live, (s) => s.title);
}

/**
 * Which repo, on which machine, an OPEN names. A trailing "on <machine>" is honoured only when
 * it names a paired machine (anything else is part of the spoken name, mangled or not); without
 * one the same name on two machines picks this one, since `repos` lists it first.
 */
export function resolveOpen(name: string, repos: OpenTarget[], peers: string[]): OpenTarget | undefined {
  const m = name.match(/^(.*\S)\s+on\s+(\S+)$/i);
  const peer = m && peers.find((p) => p.toLowerCase() === m[2]!.toLowerCase());
  const want = peer ? m![1]! : name;
  const pool = peer ? repos.filter((r) => r.peer === peer) : repos;
  return matchNamed(want, pool, (r) => r.name);
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
/** "vs" and "versus" are the same word to a listener, and whisper picks whichever it likes. */
const words = (s: string) => s.split(" ").filter((w) => w.length > 1 && w !== "the").map((w) => (w === "versus" ? "vs" : w));

// ---- the thread ----
//
// What has been said between the user and Henry, so "and the one before that?" has a referent.
// In memory only and on this daemon only: a conversation is a thing you are having now, and one
// that outlives a restart or a long silence is a stale answer waiting to be given. Dictation
// never lands here; it is the user talking to a session, not to Henry.

interface Exchange {
  at: number;
  user: string;
  henry: string;
}

let thread: Exchange[] = [];

/** The exchanges that still count as this conversation, oldest first. */
export function recentThread(now = Date.now()): Exchange[] {
  const last = thread[thread.length - 1];
  if (last && now - last.at > THREAD_IDLE_MS) thread = [];
  return thread;
}

/** Records what was said and what was spoken back, as the user heard it. */
export function remember(user: string, henry: string, now = Date.now()): void {
  recentThread(now);
  thread.push({ at: now, user: oneLine(user, THREAD_TURN_CHARS), henry: oneLine(henry, THREAD_TURN_CHARS) });
  if (thread.length > THREAD_TURNS) thread = thread.slice(-THREAD_TURNS);
}

export function threadBlock(now = Date.now()): string {
  const turns = recentThread(now);
  if (!turns.length) return "";
  const lines = turns.map((t) => `User: ${t.user}\nYou: ${t.henry}`);
  return `The conversation so far, oldest first. The user's lines are speech-to-text; yours are what was spoken back:\n${lines.join("\n")}`;
}

/** The user's list (notes.ts), every machine's: what sessions are waiting on them for, or asked
 * them not to forget. */
function notesBlock(): string {
  const live = notes.list().filter((n) => !n.deleted);
  if (!live.length) return "";
  const lines = live.map((n) => `- ${n.reminder ? "(reminder) " : ""}${oneLine(n.text, 300)}${n.options ? ` [${n.options.join(" / ")}]` : ""}${n.sessionTitle ? ` (from "${n.sessionTitle}")` : ""}`);
  return `The user's list: questions sessions are waiting on them to answer, and things sessions asked them not to forget, front of the queue first:\n${lines.join("\n")}`;
}

export function resetThreadForTests(): void {
  thread = [];
}

/**
 * Answer a question that has already been transcribed.
 *
 * Separate from `transcribe` on purpose: the ear takes about a second and the answer takes
 * several, so the panel asks for them in two calls and can show you what it heard while it is
 * still working out what to say. A single round trip would hold the transcript hostage to the
 * slowest part of the turn.
 */
export async function answer(transcript: string): Promise<VoiceReply> {
  const { placed, seen, tail, repos } = await gather();
  const live = allRunning();
  const context = [
    roster(seen, new Set(placed.map((p) => p.session.id))),
    detailBlocks(placed),
    notesBlock(),
    activityBlocks(placed),
    tail,
    openable(repos),
    threadBlock(),
    `The user just said (speech-to-text): ${oneLine(transcript, 1000)}`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ANSWER_TIMEOUT_MS);
  let answer: string | undefined;
  try {
    answer = await askBackend(SYSTEM_PROMPT, context, ctrl.signal);
  } finally {
    clearTimeout(timer);
  }
  if (!answer?.trim()) return { text: "", reason: "no answer" };

  const { spoken, go, tell, open } = parseAnswer(answer);
  let action: VoiceAction | undefined;
  let confirmation: string | undefined;
  if (go) {
    const target = matchSession(go, live);
    if (target) action = { kind: "switch", sessionId: target.id, title: target.title };
  } else if (tell?.message) {
    const target = matchSession(tell.name, live);
    const message = relaySafe(tell.message);
    if (target && message) {
      action = { kind: "type", sessionId: target.id, title: target.title, text: message };
      // Spoken here rather than by the model: it is a statement about what Henry just did, and
      // it has to be true. It also has to say the message is not sent yet.
      confirmation = `Put that to ${target.title}. Read it and press enter to send.`;
    } else {
      confirmation = `I could not find a session called ${tell.name}.`;
    }
  } else if (open) {
    const target = resolveOpen(open.name, repos, federation.connectedLinks().map((l) => l.rec.name));
    if (target) {
      // The first prompt is a relay in every way that matters: typed by Henry, sent by you.
      const text = relaySafe(open.message) || undefined;
      action = { kind: "open", cwd: target.path, title: target.name, peer: target.peer, text };
      const where = target.peer ? ` on ${target.peer}` : "";
      confirmation = text ? `Opening ${target.name}${where}. Your instruction goes in once Claude is up, unsent; press enter to send it.` : `Opening a new session in ${target.name}${where}.`;
    } else {
      confirmation = `I could not find a repo called ${open.name}.`;
    }
  }
  // A directive that matched nothing leaves `spoken` empty; speaking `answer` there would read
  // the directive itself out loud ("GO colon the indexer").
  const text = confirmation || spoken || (action ? `Switching you to ${action.title}.` : go || tell ? `I could not find a session called ${go ?? tell?.name}.` : answer.trim());
  remember(transcript, text);

  // Speech is the nice-to-have: a voice that failed still answers in the panel.
  let audio: string | undefined;
  let reason: string | undefined;
  try {
    audio = Buffer.from(await speak(text)).toString("base64");
  } catch (e) {
    reason = e instanceof Error ? e.message : String(e);
  }
  return { text, action, audio, reason };
}

/** Why voice is unavailable, for the panel to show instead of a dead button. */
export function unavailable(): string | undefined {
  if (!config.voice.enabled) return "voice is off (set voice.enabled in config.json)";
  if (!config.voice.sttModel) return "no speech model (set voice.sttModel to a whisper.cpp ggml file)";
  // An absolute path is not on PATH and does not need to be; `includes("/")` alone called every
  // Windows install broken and told the user to run brew.
  if (!Bun.which(config.voice.stt) && !isAbsolute(config.voice.stt)) return `${config.voice.stt} is not on PATH (${STT_INSTALL_HINT})`;
  return undefined;
}

/** What the ear is primed with right now, for the panel's vocabulary view. */
export async function vocabularyView(sessionId?: string): Promise<VoiceVocabulary> {
  return biasFrom(await vocabulary(sessionId));
}

export function status(): { ready: boolean; reason?: string } {
  const reason = unavailable();
  return { ready: !reason, reason };
}
