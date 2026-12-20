// The user's notes: markdown files under <henry home>/notes, one per folder and a general one. No
// agent writes here, and nothing here asks for anything. A session is shown its folder's page with
// its next prompt after the page changes. Folders are this daemon's and hold sessions of paired
// machines too, so a page goes over the link to the machine whose hook will hand it over.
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
/** What a paired machine may say for one session. */
const MAX_REMOTE = 12_000;
const KEEP_COPIES = 60;

export interface Deps {
  local(): Session[];
  peerSessions(): Session[];
  me(): string;
  /** POST /api/notes/context to that machine; undefined when it is not connected. */
  post(machine: string, body: unknown): Promise<Response> | undefined;
  /** Still paired, and not paused. */
  paired(machine: string): boolean;
}
const real: Deps = {
  local: () => sessions.list(),
  peerSessions: () => federation.peerSessions(),
  me: () => federation.localName(),
  post: (machine, body) => federation.linkNamed(machine)?.http("POST", "/api/notes/context", JSON.stringify(body)),
  paired: (machine) => federation.statuses().some((p) => p.name === machine && p.enabled),
};
let deps = real;
export function setDepsForTests(d: Partial<Deps>): void {
  deps = { ...real, ...d };
  told.clear();
  sent.clear();
  remote.clear();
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
  if (now.trim()) {
    const copies = copiesOf(id);
    const first = join(copies, `${day()}.md`);
    const copy = !existsSync(first) ? first : keep ? replacedCopy(copies) : undefined;
    if (copy) {
      mkdirSync(copies, { recursive: true, mode: 0o700 });
      write(copy, now);
      for (const d of days(id).slice(KEEP_COPIES)) rmSync(join(copies, `${d}.md`), { force: true });
    }
  }
  write(path, text);
  changed();
  return { ok: true, version: version(text) };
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
export function changed(): void {
  const notes = index();
  const key = JSON.stringify(notes);
  if (key !== shown) {
    shown = key;
    emit({ type: "notes:update", notes });
  }
  push();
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
  const where = s.peer ? ` on ${deps.me()} (henry_fetch_file can copy it here)` : "";
  const out = ["[Henry, background, not a request] The user's own notes, which they write for themselves. Take them into account where they bear on your work, but do not act on one unless asked, and never edit the files."];
  for (const { f, path, text } of own) out.push(`Notes on the folder "${folderPath(tree, f)}", from ${path}${where}:\n<user-notes>\n${excerpt(text)}\n</user-notes>`);
  if (hasGeneral) out.push(`Their general notes are in ${general}${where}; read them only if the user refers to their notes.`);
  return out.join("\n");
}

/** What each session was last shown, so it is shown again only once that changes. */
const told = new Map<string, string>();
/** By machine, what its folders' notes say to sessions here. */
const remote = new Map<string, Record<string, string>>();

/** Claude started, or its context was cleared or compacted: it no longer knows what it was shown. */
export const forget = (sessionId: string): void => void told.delete(sessionId);

/** For a prompt's context. */
export function contextFor(sessionId: string): string | undefined {
  const s = deps.local().find((x) => x.id === sessionId);
  if (!s || s.command === "external") return undefined;
  // A machine you forgot or paused has no more say.
  for (const machine of remote.keys()) if (!deps.paired(machine)) remote.delete(machine);
  const text = [describe(s, list(notesDir)), ...[...remote.values()].map((r) => r[sessionId] ?? "")].filter(Boolean).join("\n\n");
  const before = told.get(sessionId) ?? "";
  if (text === before) return undefined;
  told.set(sessionId, text);
  return text || "[Henry, background, not a request] The user's notes you were shown earlier no longer apply: they were cleared, or this session left that folder.";
}

/** What each machine was last sent. */
const sent = new Map<string, string>();

/** Give each connected machine the notes for its sessions. `again` after a link comes up, since the
 * machine at the other end may have restarted and forgotten. */
export function push(again = false): void {
  const files = list(notesDir);
  const by = new Map<string, Record<string, string>>();
  for (const s of deps.peerSessions()) {
    const forPeer = by.get(s.peer!) ?? {};
    by.set(s.peer!, forPeer);
    const text = folderOf(folders.tree(), s.id) ? describe(s, files) : "";
    if (text) forPeer[s.id] = text;
  }
  for (const [machine, notes] of by) {
    const key = JSON.stringify(notes);
    // Nothing to say, and nothing said before that needs taking back.
    if (sent.get(machine) === key && !again) continue;
    if (key === "{}" && !sent.has(machine) && !again) continue;
    sent.set(machine, key);
    const fail = () => void (sent.get(machine) === key && sent.delete(machine));
    const going = deps.post(machine, { notes });
    if (!going) fail();
    // An older Henry there refuses it; its sessions simply go without.
    else going.catch(fail);
  }
}

/** POST /api/notes/context: a paired machine's whole say, in place of its last. */
export function fromPeer(machine: string, body: unknown): boolean {
  const notes = (body as { notes?: unknown } | null)?.notes;
  if (!machine || !notes || typeof notes !== "object" || Array.isArray(notes)) return false;
  const here = new Set(deps.local().map((s) => s.id));
  remote.set(machine, Object.fromEntries(Object.entries(notes).filter((e): e is [string, string] => here.has(e[0]) && typeof e[1] === "string").map(([id, t]) => [id, t.slice(0, MAX_REMOTE)])));
  return true;
}
