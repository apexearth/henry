// The user's notes: markdown files under <henry home>/notes, one per folder and a general one. No
// agent writes here, and nothing here asks for anything. A session is shown its folder's page with
// its next prompt after the page changes. Folders are the same on every paired machine, and so are
// the pages: each has a clock, a page written on one machine goes to the others, and the later of
// two wins, the one it replaced kept under "earlier…".
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { join } from "node:path";
import { folderById, folderOf, folderPath, GENERAL, lineage, pinsOf, type Folder, type NotePage, type NotesIndex, type ServerMessage, type Session } from "@henry/shared";
import { henryDir } from "./config";
import * as federation from "./federation";
import * as folders from "./folders";
import { sessions } from "./sessions";

export const notesDir = join(henryDir, "notes");
const archiveDir = join(notesDir, "archive");
const historyDir = join(notesDir, "history");
const MAX_PAGE = 256 * 1024;
/** Of one page, in a prompt's context: the end of it, where the newest lines are. */
const SHOWN = 2_500;
/** A machine whose clock runs ahead would otherwise win every change for as long. */
const MAX_AHEAD_MS = 24 * 3_600_000;
const KEEP_COPIES = 60;

export interface Deps {
  local(): Session[];
  /** To every linked machine. */
  toPeers(msg: ServerMessage): void;
}
const real: Deps = {
  local: () => sessions.list(),
  toPeers: (msg) => {
    folders.flush();
    federation.toPeers(msg);
  },
};
let deps = real;
export function setDepsForTests(d: Partial<Deps>): void {
  deps = { ...real, ...d };
  told.clear();
  clocks = undefined;
  clock = 0;
  shown = "{}";
}

let emit: (msg: ServerMessage) => void = () => {};
export function setBroadcast(fn: (msg: ServerMessage) => void): void {
  emit = fn;
}

// ---- the files ----

/** Files are named for people, and found by the end of the folder's id, so a rename loses nothing. */
const tail = (id: string): string => id.slice(0, 8);
const slug = (name: string): string => name.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).toLowerCase() || "folder";
const fileName = (f: Folder): string => `${slug(f.name)}-${tail(f.id)}.md`;
const list = (dir: string): string[] => (existsSync(dir) ? readdirSync(dir) : []);
const read = (path: string | undefined): string => (path && existsSync(path) ? readFileSync(path, "utf8") : "");
/** For showing: a page that cannot be read just now (locked, no permission) must not take the rest down. */
function peek(path: string): { text: string; version: string } {
  try {
    const text = read(path);
    return { text, version: version(text) };
  } catch (e) {
    console.error("[notes]", (e as Error).message);
    return { text: "", version: "unreadable" };
  }
}
const version = (text: string): string => createHash("sha256").update(text).digest("hex").slice(0, 16);
const day = (t = new Date()): string => `${t.getFullYear()}-${String(t.getMonth() + 1).padStart(2, "0")}-${String(t.getDate()).padStart(2, "0")}`;

function pathOf(id: string, files = list(notesDir)): string | undefined {
  if (id === GENERAL) return join(notesDir, "general.md");
  const f = folderById(folders.tree(), id);
  if (!f) return undefined;
  return join(notesDir, files.find((x) => x.endsWith(`-${tail(id)}.md`)) ?? fileName(f));
}

const copiesOf = (id: string): string => join(historyDir, id === GENERAL ? GENERAL : tail(id));
/** A day's copy is the page before that day's first change; one with a time is a text replaced whole. */
const days = (id: string): string[] => list(copiesOf(id)).flatMap((f) => /^(\d{4}-\d\d-\d\d(?:-\d{6})?)\.md$/.exec(f)?.[1] ?? []).sort().reverse();

/** Every page there can be, the empty ones too, then the archive. */
export function pages(): NotePage[] {
  const tree = folders.tree();
  const files = list(notesDir);
  const page = (id: string, name: string): NotePage => {
    return { id, name, ...peek(pathOf(id, files)!), days: days(id) };
  };
  const old = list(archiveDir).filter((f) => f.endsWith(".md")).map((f): NotePage => {
    return { id: `archive/${f}`, name: f.replace(/\.md$/, ""), ...peek(join(archiveDir, f)), archived: true, days: [] };
  });
  return [page(GENERAL, "General"), ...tree.folders.map((f) => page(f.id, folderPath(tree, f))), ...old];
}

/** One of a page's copies. The id comes from outside, so it must be a page's before it is a path. */
export function earlier(id: string, on: string): string | undefined {
  if (!pathOf(id)) return undefined;
  return days(id).includes(on) ? read(join(copiesOf(id), `${on}.md`)) : undefined;
}

/** Whole or not at all: a crash mid-write leaves the old page. */
function write(path: string, text: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Named for the moment, or the next free second. */
function replacedCopy(copies: string): string {
  for (let t = Date.now(); ; t += 1_000) {
    const at = new Date(t);
    const path = join(copies, `${day(at)}-${at.toTimeString().slice(0, 8).replaceAll(":", "")}.md`);
    if (!existsSync(path)) return path;
  }
}

export type Saved = { ok: true; version: string } | { ok: false; status: 404 | 413; error: string } | { ok: false; status: 409; error: string; text: string; version: string };

/** Save a page written over `base`. One that has changed since is not replaced: both are kept, and
 * the window asks. `keep` when the text is replaced on purpose: what was there is copied first. */
export function save(id: string, text: string, base: string, keep = false): Saved {
  const path = pathOf(id);
  if (!path) return { ok: false, status: 404, error: "that folder is gone" };
  if (Buffer.byteLength(text) > MAX_PAGE) return { ok: false, status: 413, error: "a page holds 256 KB at most" };
  const now = read(path);
  if (now === text) return { ok: true, version: version(now) };
  if (version(now) !== base) return { ok: false, status: 409, error: "changed elsewhere", text: now, version: version(now) };
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  keepCopy(id, now, keep);
  write(path, text);
  changed();
  return { ok: true, version: version(text) };
}

/** Before the day's first change a copy of the page, and whenever a whole text is replaced. */
function keepCopy(id: string, now: string, replaced: boolean): void {
  if (!now.trim()) return;
  const copies = copiesOf(id);
  const first = join(copies, `${day()}.md`);
  const copy = !existsSync(first) ? first : replaced ? replacedCopy(copies) : undefined;
  if (!copy) return;
  mkdirSync(copies, { recursive: true, mode: 0o700 });
  write(copy, now);
  for (const d of days(id).slice(KEEP_COPIES)) rmSync(join(copies, `${d}.md`), { force: true });
}

/** Call before the folder goes: its page is kept in the archive. */
export function archive(folderId: string): void {
  const path = pathOf(folderId);
  if (!path || !existsSync(path)) return;
  if (!read(path).trim()) return rmSync(path);
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  renameSync(path, join(archiveDir, fileName(folderById(folders.tree(), folderId)!)));
}

/** Two folders became one (the same folder made on two machines): its page goes on the other's. */
export function mergeInto(from: string, into: string): void {
  const path = pathOf(from);
  if (!path || !existsSync(path)) return;
  const text = read(path);
  if (text.trim()) {
    const now = read(pathOf(into));
    save(into, now.trim() ? `${now.endsWith("\n") ? now : `${now}\n`}\n${text}` : text, version(now), true);
  }
  rmSync(path);
}

/** Call after a folder is renamed: its file goes by the new name. */
export function renamed(folderId: string): void {
  const f = folderById(folders.tree(), folderId);
  const path = pathOf(folderId);
  if (f && path && existsSync(path) && path !== join(notesDir, fileName(f))) renameSync(path, join(notesDir, fileName(f)));
}

// ---- what windows are told ----

export function index(): NotesIndex {
  return Object.fromEntries(pages().filter((p) => !p.archived && p.text.trim()).map((p) => [p.id, { pins: pinsOf(p.text) }]));
}

let shown = "{}";
/** A page or the folder tree changed. */
export function changed(page?: string): void {
  stampChanges();
  const notes = index();
  const key = JSON.stringify(notes);
  if (key !== shown || page) {
    shown = key;
    emit({ type: "notes:update", notes, ...(page ? { page } : {}) });
  }
}

let watcher: FSWatcher | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
/** The files are the user's to open in an editor too, so what is written there counts as well. */
export function start(): void {
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  shown = JSON.stringify(index());
  watcher = watch(notesDir, () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        changed();
      } catch (e) {
        console.error("[notes]", e);
      }
    }, 300);
  });
  watcher.on("error", (e) => console.error("[notes] not watching:", e.message));
}

// ---- what sessions are shown ----

function excerpt(text: string): string {
  const t = text.trim();
  if (t.length <= SHOWN) return t;
  // Cut at a line's start when one is near; inside a long paragraph, mid-line beats losing it.
  const from = t.length - SHOWN;
  const line = t.indexOf("\n", from - 1) + 1;
  const end = t.slice(line && line - from < 300 ? line : from);
  const below = pinsOf(end);
  const pins = pinsOf(t).filter((p) => !below.includes(p)).map((p) => `! ${p}`).join("\n").slice(0, 500);
  return `${pins ? `${pins}\n` : ""}[… the earlier part is left out …]\n${end}`;
}

/** The pages of the folder a session is in and of those around it, as its prompt will carry them. */
function describe(s: Session, files: string[]): string {
  const tree = folders.tree();
  const around = lineage(tree, folderOf(tree, s.id)).map((f) => ({ f, path: pathOf(f.id, files)! }));
  const own = around.map((x) => ({ ...x, text: peek(x.path).text })).filter((x) => x.text.trim());
  const general = pathOf(GENERAL)!;
  const hasGeneral = !!peek(general).text.trim();
  if (!own.length && !hasGeneral) return "";
  const out = ["[Henry, background, not a request] The user's own notes, which they write for themselves. Take them into account where they bear on your work, but do not act on one unless asked, and never edit the files."];
  for (const { f, path, text } of own) out.push(`Notes on the folder "${folderPath(tree, f)}", from ${path}:\n<user-notes>\n${excerpt(text)}\n</user-notes>`);
  if (hasGeneral) out.push(`Their general notes are in ${general}; read them only if the user refers to their notes.`);
  return out.join("\n");
}

/** What each session was last shown, so it is shown again only once that changes. */
const told = new Map<string, string>();

/** Claude started, or its context was cleared or compacted: it no longer knows what it was shown. */
export const forget = (sessionId: string): void => void told.delete(sessionId);

/** For a prompt's context. */
export function contextFor(sessionId: string): string | undefined {
  const s = deps.local().find((x) => x.id === sessionId);
  if (!s || s.command === "external") return undefined;
  const text = describe(s, list(notesDir));
  const before = told.get(sessionId) ?? "";
  if (text === before) return undefined;
  told.set(sessionId, text);
  return text || "[Henry, background, not a request] The user's notes you were shown earlier no longer apply: they were cleared, or this session left that folder.";
}

// ---- the same pages on every paired machine ----

/** Each page's clock, and the text it was last known by: a page that differs was written here since. */
interface Clock {
  stamp: number;
  version: string;
  /** The version both machines last had in common; none before the two copies first met. */
  base?: string;
}
const clocksPath = (): string => join(notesDir, ".clocks.json");
let clocks: Record<string, Clock> | undefined;
let clock = 0;
function clocksNow(): Record<string, Clock> {
  if (!clocks) {
    try {
      clocks = JSON.parse(readFileSync(clocksPath(), "utf8")) as Record<string, Clock>;
    } catch {
      clocks = {};
    }
    for (const c of Object.values(clocks)) clock = Math.max(clock, c.stamp);
  }
  return clocks;
}
function setClock(id: string, c: Clock): void {
  clocksNow()[id] = c;
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  write(clocksPath(), JSON.stringify(clocks));
}
const tick = (): number => (clock = Math.max(Date.now(), clock + 1));
const ids = (): string[] => [GENERAL, ...folders.tree().folders.map((f) => f.id)];

function pageMessage(id: string, text: string): ServerMessage {
  const { stamp, base } = clocksNow()[id]!;
  return { type: "notes:page", id, text, stamp, ...(base ? { base } : {}) };
}

/** Pages written here since they were last seen, by a window, an editor or a merge: a new clock,
 * and off to the other machines. */
function stampChanges(): void {
  const files = list(notesDir);
  for (const id of ids()) {
    const { text, version: v } = peek(pathOf(id, files)!);
    const c = clocksNow()[id];
    if (v === "unreadable" || c?.version === v || (!c && !text)) continue;
    setClock(id, { ...c, stamp: tick(), version: v });
    deps.toPeers(pageMessage(id, text));
  }
}

/** For a link that just came up: every page that was ever written. */
export function greeting(): ServerMessage[] {
  stampChanges();
  return ids().flatMap((id) => (clocksNow()[id] ? [pageMessage(id, read(pathOf(id)))] : []));
}

/** A page as a paired machine has it. */
export function fromPeer(raw: unknown): void {
  const m = raw as { id?: unknown; text?: unknown; stamp?: unknown; base?: unknown };
  if (typeof m.id !== "string" || typeof m.text !== "string" || typeof m.stamp !== "number" || !Number.isFinite(m.stamp)) return;
  const id = m.id;
  const path = pathOf(id);
  // A folder this machine has not heard of yet; the page comes again with the next change.
  if (!path || Buffer.byteLength(m.text) > MAX_PAGE) return;
  stampChanges();
  const stamp = Math.min(m.stamp, Date.now() + MAX_AHEAD_MS);
  clock = Math.max(clock, stamp);
  const now = read(path);
  const c = clocksNow()[id];
  const theirs = m.text;
  const base = typeof m.base === "string" ? m.base : undefined;
  if (now === theirs) return setClock(id, { stamp: Math.max(stamp, c?.stamp ?? 0), version: version(now), base: version(now) });
  // Written over what is here: theirs is simply newer.
  if (!now.trim() || base === version(now)) return replace(id, path, now, theirs, Math.max(stamp, (c?.stamp ?? 0) + 1), false);
  // What they have is what we had in common, and ours was written since: they catch up.
  if (c?.base && c.base === version(theirs)) return deps.toPeers(pageMessage(id, now));
  // The two copies never met, so each was written apart: keep both, on one page.
  if (!c?.base && !base && theirs.trim()) {
    const both = now.includes(theirs.trim()) ? now : theirs.includes(now.trim()) ? theirs : `${now.endsWith("\n") ? now : `${now}\n`}\n${theirs}`;
    return replace(id, path, now, both, tick(), true);
  }
  // Both changed since they last agreed: the later stands, the other is kept under "earlier…".
  const mine = c?.stamp ?? 0;
  if (mine > stamp || (mine === stamp && (c?.version ?? "") > version(theirs))) return deps.toPeers(pageMessage(id, now));
  replace(id, path, now, theirs, stamp, false);
}

function replace(id: string, path: string, now: string, text: string, stamp: number, send: boolean): void {
  mkdirSync(notesDir, { recursive: true, mode: 0o700 });
  keepCopy(id, now, true);
  write(path, text);
  setClock(id, { stamp, version: version(text), base: version(text) });
  if (send) deps.toPeers(pageMessage(id, text));
  changed(id);
}
