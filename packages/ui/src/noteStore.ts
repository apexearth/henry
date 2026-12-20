// Your notes as this window holds them: the pages last read, and what is typed but not yet saved.
// Every keystroke goes to localStorage first and leaves it only once the daemon has the text, so a
// closed window, a reload or a daemon that is down loses nothing. Each window keeps its drafts under
// its own name, and takes over those of windows that are gone.
import { useSyncExternalStore } from "react";
import { GENERAL, type NotePage } from "@henry/shared";

interface Draft {
  text: string;
  /** The version it was typed over. */
  base: string;
  /** Replaces a whole text on purpose: have the daemon keep a copy of what is there. */
  keep?: true;
}
/** `conflict`: the page changed elsewhere since it was read here, and neither text is dropped. */
export type SaveState = { at: "saved" | "saving" | "offline" } | { at: "failed"; why: string } | { at: "conflict"; text: string; version: string };

const KEY = "henry.noteDraft.";
const WIN = crypto.getRandomValues(new Uint32Array(2)).join("-");
/** The base of what was typed before the page had been read: it goes after what the page holds. */
const UNREAD = "";
const SAVE_MS = 500;
/** A keepalive request, the kind that outlives its page, holds 64 KB at most. */
const KEEPALIVE_MAX = 60_000;

let pages: NotePage[] | null = null;
/** What the daemon was last known to hold, by page. */
const known = new Map<string, { text: string; version: string; at: number }>();
const drafts = new Map<string, Draft>();
const states = new Map<string, SaveState>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const going = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
let clock = 0;
let loaded = 0;
let rev = 0;
const bump = () => {
  rev++;
  listeners.forEach((f) => f());
};

function keep(id: string, draft: Draft | undefined): void {
  if (draft) drafts.set(id, draft);
  else drafts.delete(id);
  try {
    if (draft) localStorage.setItem(`${KEY}${id}|${WIN}`, JSON.stringify(draft));
    else localStorage.removeItem(`${KEY}${id}|${WIN}`);
  } catch {}
}

// A lock held for as long as the window lives is how the others know whose drafts are still being
// written. A phone off localhost has no locks, and no second window either.
void navigator.locks?.request(`henry.notes.${WIN}`, () => new Promise(() => {}));

/** Take over the drafts of windows that are gone, one to a page; the rest wait for that one. */
async function adopt(): Promise<void> {
  try {
    const held = (await navigator.locks?.query())?.held?.map((l) => l.name) ?? [];
    for (const k of Object.keys(localStorage)) {
      if (!k.startsWith(KEY)) continue;
      const [id, win] = k.slice(KEY.length).split("|") as [string, string?];
      if (win === WIN || held.includes(`henry.notes.${win}`) || drafts.has(id)) continue;
      const draft = JSON.parse(localStorage.getItem(k)!) as Draft;
      keep(id, draft);
      localStorage.removeItem(k);
    }
  } catch {}
}

const subscribe = (f: () => void) => (listeners.add(f), () => void listeners.delete(f));

export function useNotes(): { pages: NotePage[] | null; textOf: (id: string) => string | undefined; stateOf: (id: string) => SaveState } {
  useSyncExternalStore(subscribe, () => rev);
  return { pages, textOf, stateOf: (id) => states.get(id) ?? { at: "saved" } };
}

/** A page whose text has not reached the daemon and is not on its way there. */
export function useStuckNote(): string | undefined {
  return useSyncExternalStore(subscribe, () => [...drafts.keys()].find((id) => !["saving", undefined].includes(states.get(id)?.at)));
}

/** What is typed here, or the page as last read; undefined before anything was read. */
export const textOf = (id: string): string | undefined => drafts.get(id)?.text ?? known.get(id)?.text;

/** Ready to write on: whatever is there ends in a line break. */
export const fresh = (text: string): string => (text && !text.endsWith("\n") ? `${text}\n` : text);

function learn(id: string, text: string, version: string): void {
  known.set(id, { text, version, at: ++clock });
  pages = pages?.map((p) => (p.id === id ? { ...p, text, version } : p)) ?? null;
}

export async function loadNotes(): Promise<void> {
  const began = ++clock;
  const r = await fetch("/api/notes").catch(() => undefined);
  if (!r?.ok || began < loaded) return;
  const got = ((await r.json()) as { pages: NotePage[] }).pages;
  if (began < loaded) return;
  loaded = began;
  // An answer may have been written before a save that finished meanwhile: that page stays as saved.
  pages = got.map((p) => {
    const k = known.get(p.id);
    if (k && k.at > began) return { ...p, text: k.text, version: k.version };
    known.set(p.id, { text: p.text, version: p.version, at: began });
    return p;
  });
  bump();
}

export function editNote(id: string, text: string, replaces = false): void {
  const was = drafts.get(id);
  keep(id, { text, base: was?.base ?? known.get(id)?.version ?? UNREAD, ...(replaces || was?.keep ? { keep: true as const } : {}) });
  if (states.get(id)?.at !== "conflict") states.set(id, { at: "saving" });
  bump();
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => void saveNote(id), SAVE_MS));
}

/** Put an earlier text back. What is there now is saved first, then kept as a copy. */
export async function restoreNote(id: string, text: string): Promise<void> {
  await saveNote(id);
  if (!drafts.has(id)) editNote(id, text, true);
}

export function saveNote(id: string): Promise<void> {
  clearTimeout(timers.get(id));
  const now = going.get(id);
  if (now) return now;
  const run = send(id).finally(() => {
    going.delete(id);
    bump();
  });
  going.set(id, run);
  return run;
}

async function post(body: string): Promise<Response | undefined> {
  const go = (keepalive: boolean) => fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive });
  const small = new Blob([body]).size < KEEPALIVE_MAX;
  // The limit is on all such requests together, so even a small one can be turned away.
  return go(small).catch(() => (small ? go(false).catch(() => undefined) : undefined));
}

/** Until what is typed is what the daemon has, or it will not take it. */
async function send(id: string): Promise<void> {
  for (;;) {
    const d = drafts.get(id);
    if (!d || states.get(id)?.at === "conflict") return;
    const r = await post(JSON.stringify({ id, ...d }));
    const out = (await r?.json().catch(() => undefined)) as { version?: string; text?: string; error?: string } | undefined;
    const now = drafts.get(id) ?? d;
    if (r?.ok && out?.version) {
      learn(id, d.text, out.version);
      if (now.text !== d.text) {
        keep(id, { ...now, base: out.version });
        continue;
      }
      keep(id, undefined);
      states.delete(id);
      await adopt();
      saveAllNotes();
      continue;
    }
    if (r?.status === 409 && out?.version !== undefined && out.text !== undefined) {
      if (d.base === UNREAD) {
        keep(id, { text: fresh(out.text) + now.text, base: out.version });
        bump();
        continue;
      }
      states.set(id, { at: "conflict", text: out.text, version: out.version });
    } else if (r?.status === 404 && id !== GENERAL) {
      // Its folder was deleted with this still unsaved: it goes on the general page.
      keep(id, undefined);
      states.delete(id);
      const general = textOf(GENERAL);
      editNote(GENERAL, `${general ? fresh(general) : ""}(from a folder since deleted)\n${now.text}`);
    } else states.set(id, r && out?.error ? { at: "failed", why: out.error } : { at: "offline" });
    return;
  }
}

/** Settle a conflict. Keeping yours leaves a copy of theirs under "earlier…". */
export function settleNote(id: string, mine: boolean): void {
  const s = states.get(id);
  const d = drafts.get(id);
  if (s?.at !== "conflict") return;
  states.delete(id);
  learn(id, s.text, s.version);
  if (mine && d) {
    keep(id, { text: d.text, base: s.version, keep: true });
    void saveNote(id);
  } else keep(id, undefined);
  bump();
}

/** Send whatever is still only here: on leaving, and when the daemon is back. */
export function saveAllNotes(): void {
  for (const id of drafts.keys()) void saveNote(id);
}

/** A (re)connected window: send what is waiting, gone windows' drafts too, then read the pages. */
export async function syncNotes(): Promise<void> {
  await adopt();
  saveAllNotes();
  await loadNotes();
}
