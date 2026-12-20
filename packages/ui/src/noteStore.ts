// Your notes as this window holds them: the pages last read, and what is typed but not yet saved.
// Every keystroke goes to localStorage first and leaves it only once the daemon has the text, so a
// closed window, a reload or a daemon that is down loses nothing.
import { useSyncExternalStore } from "react";
import type { NotePage } from "@henry/shared";

interface Draft {
  text: string;
  /** The version it was typed over. */
  base: string;
}
/** `conflict`: the page changed elsewhere since it was read here, and neither text is dropped. */
export type SaveState = { at: "saved" | "saving" | "offline" } | { at: "failed"; why: string } | { at: "conflict"; text: string; version: string };

const KEY = "henry.noteDraft.";
/** The base of what was typed before the page had been read: it goes after what the page holds. */
const UNREAD = "";
const SAVE_MS = 500;
/** A keepalive request, the kind that outlives its page, holds 64 KB at most. */
const KEEPALIVE_MAX = 60_000;

let pages: NotePage[] | null = null;
const drafts = new Map<string, Draft>();
const states = new Map<string, SaveState>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const going = new Set<string>();
const listeners = new Set<() => void>();
let rev = 0;
const bump = () => {
  rev++;
  listeners.forEach((f) => f());
};

try {
  for (const k of Object.keys(localStorage)) if (k.startsWith(KEY)) drafts.set(k.slice(KEY.length), JSON.parse(localStorage.getItem(k)!) as Draft);
} catch {}

function keep(id: string, draft: Draft | undefined): void {
  if (draft) drafts.set(id, draft);
  else drafts.delete(id);
  try {
    if (draft) localStorage.setItem(KEY + id, JSON.stringify(draft));
    else localStorage.removeItem(KEY + id);
  } catch {}
}

export function useNotes(): { pages: NotePage[] | null; textOf: (id: string) => string | undefined; stateOf: (id: string) => SaveState } {
  useSyncExternalStore((f) => (listeners.add(f), () => void listeners.delete(f)), () => rev);
  return { pages, textOf, stateOf: (id) => states.get(id) ?? { at: "saved" } };
}

/** What is typed here, or the page as last read; undefined before anything was read. */
export const textOf = (id: string): string | undefined => drafts.get(id)?.text ?? pages?.find((p) => p.id === id)?.text;

/** Ready to write on: whatever is there ends in a line break. */
export const fresh = (text: string): string => (text && !text.endsWith("\n") ? `${text}\n` : text);

export async function loadNotes(): Promise<void> {
  const r = await fetch("/api/notes").catch(() => undefined);
  if (!r?.ok) return;
  pages = ((await r.json()) as { pages: NotePage[] }).pages;
  bump();
}

export function editNote(id: string, text: string): void {
  const base = drafts.get(id)?.base ?? pages?.find((p) => p.id === id)?.version ?? UNREAD;
  keep(id, { text, base });
  if (states.get(id)?.at !== "conflict") states.set(id, { at: "saving" });
  bump();
  clearTimeout(timers.get(id));
  timers.set(id, setTimeout(() => void saveNote(id), SAVE_MS));
}

export async function saveNote(id: string): Promise<void> {
  clearTimeout(timers.get(id));
  const d = drafts.get(id);
  if (!d || going.has(id) || states.get(id)?.at === "conflict") return;
  going.add(id);
  const body = JSON.stringify({ id, text: d.text, base: d.base });
  const r = await fetch("/api/notes", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: body.length < KEEPALIVE_MAX }).catch(() => undefined);
  const out = (await r?.json().catch(() => undefined)) as { version?: string; text?: string; error?: string } | undefined;
  going.delete(id);
  if (r?.ok && out?.version) {
    const version = out.version;
    pages = pages?.map((p) => (p.id === id ? { ...p, text: d.text, version } : p)) ?? null;
    const now = drafts.get(id);
    if (now && now.text !== d.text) {
      keep(id, { text: now.text, base: version });
      return saveNote(id);
    }
    keep(id, undefined);
    states.set(id, { at: "saved" });
  } else if (r?.status === 409 && out?.version !== undefined && out.text !== undefined && d.base === UNREAD) {
    keep(id, { text: fresh(out.text) + (drafts.get(id) ?? d).text, base: out.version });
    bump();
    return saveNote(id);
  } else if (r?.status === 409 && out?.version !== undefined && out.text !== undefined) states.set(id, { at: "conflict", text: out.text, version: out.version });
  else if (r && r.status < 500 && out?.error) states.set(id, { at: "failed", why: out.error });
  else states.set(id, { at: "offline" });
  bump();
}

/** Settle a conflict. Keeping yours still leaves theirs in the day's copy when it is the first change. */
export function settleNote(id: string, mine: boolean): void {
  const s = states.get(id);
  const d = drafts.get(id);
  if (s?.at !== "conflict") return;
  states.delete(id);
  if (mine && d) {
    keep(id, { text: d.text, base: s.version });
    void saveNote(id);
  } else {
    keep(id, undefined);
    pages = pages?.map((p) => (p.id === id ? { ...p, text: s.text, version: s.version } : p)) ?? null;
  }
  bump();
}

/** Send whatever is still only here: on leaving, and when the daemon is back. */
export function saveAllNotes(): void {
  for (const id of drafts.keys()) void saveNote(id);
}
