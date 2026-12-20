// Your folders: what holds what, and in what order. The tree covers the sessions of paired machines
// too, and every paired machine keeps the same one: each daemon sends its whole tree to the machines
// it is linked to whenever it changes, and takes theirs in record by record, the later change
// winning. A folder's settings (name, directory, private, deleted) and its place (parent, order)
// keep separate clocks, so a rename here and a move there both stand. Deleted folders are kept as
// `gone`, pointing at where their contents went, so a session filed into one on a machine that had
// not heard yet still lands somewhere. What it means for sessions talking to each other is
// messages.ts; the rules on the tree itself are shared/folders.ts.
import { isInside, subfolders, type FiledRecord, type Folder, type FolderRecord, type FolderReplica, type FolderTree, type ServerMessage } from "@henry/shared";
import * as db from "./db";
import type { FiledRow, FolderRow } from "./db";

const MAX_NAME = 60;
const MAX_FOLDERS = 5_000;
const MAX_FILED = 50_000;
/** A machine whose clock runs ahead would otherwise win every change for as long. */
const MAX_AHEAD_MS = 24 * 3_600_000;

/** Who the machines are, by name here and by identity key on the wire (federation.ts). */
export interface Machines {
  own(): string | undefined;
  keyOf(name: string): string | undefined;
  nameOf(key: string): string | undefined;
}
export interface Deps {
  machines: Machines;
  /** To every linked machine. */
  toPeers(msg: ServerMessage): void;
  /** A folder is about to go because another machine deleted it, or merged it into a twin. */
  gone(id: string, into: string | undefined, merged: boolean): void;
  /** Another machine renamed it. */
  renamed(id: string): void;
}
let deps: Deps = { machines: { own: () => undefined, keyOf: () => undefined, nameOf: () => undefined }, toPeers: () => {}, gone: () => {}, renamed: () => {} };
export function init(d: Partial<Deps>): void {
  deps = { ...deps, ...d };
}

let emit: (msg: ServerMessage) => void = () => {};
export function setBroadcast(fn: (msg: ServerMessage) => void): void {
  emit = fn;
}

let clock = 0;
const tick = (): number => (clock = Math.max(Date.now(), clock + 1));

let rows: Map<string, FolderRow> | undefined;
let filedRows: Map<string, FiledRow> | undefined;
let cache: FolderTree | undefined;
function load(): void {
  if (rows) return;
  rows = new Map(db.folderRows().map((r) => [r.id, r]));
  filedRows = new Map(db.filedRows().map((r) => [r.sessionId, r]));
  for (const r of rows.values()) clock = Math.max(clock, r.stamp, r.placed);
  for (const r of filedRows.values()) clock = Math.max(clock, r.stamp);
}
const folderRows = (): Map<string, FolderRow> => (load(), rows!);
const filed = (): Map<string, FiledRow> => (load(), filedRows!);

function putFolder(r: FolderRow): void {
  db.putFolder(r);
  folderRows().set(r.id, r);
  cache = undefined;
}
function putFiled(list: FiledRow[]): void {
  if (!list.length) return;
  db.putFiled(list);
  for (const r of list) filed().set(r.sessionId, r);
  cache = undefined;
}

/** The live folder `id` stands for: itself, or where a deleted one's contents went. */
function live(id: string | undefined): string | undefined {
  const seen = new Set<string>();
  while (id && !seen.has(id)) {
    seen.add(id);
    const r = folderRows().get(id);
    if (!r) return undefined;
    if (!r.gone) return id;
    id = r.into;
  }
  return undefined;
}

export const tree = (): FolderTree => (cache ??= build());

function build(): FolderTree {
  const alive = [...folderRows().values()].filter((r) => !r.gone);
  const parent = new Map(alive.map((r) => [r.id, live(r.parentId)]));
  // Two machines can each move a folder into the other at once. The later move gives way, the
  // same on both, and that folder goes to the top.
  for (const start of alive) {
    const path: string[] = [];
    for (let at: string | undefined = start.id; at; at = parent.get(at)) {
      const i = path.indexOf(at);
      if (i >= 0) {
        const loop = path.slice(i).map((id) => folderRows().get(id)!);
        const last = loop.reduce((a, b) => (b.placed > a.placed || (b.placed === a.placed && b.id > a.id) ? b : a));
        parent.set(last.id, undefined);
        break;
      }
      path.push(at);
    }
  }
  const folders: Folder[] = alive
    .sort((a, b) => a.pos - b.pos || (a.id < b.id ? -1 : 1))
    .map((r) => ({ id: r.id, name: r.name, parentId: parent.get(r.id), cwd: r.cwd, peer: r.peer, private: r.private }));
  const out: FolderTree["filed"] = {};
  for (const f of filed().values()) {
    const to = live(f.folderId || undefined);
    if (to) out[f.sessionId] = { folderId: to, pos: f.pos };
  }
  return { folders, filed: out };
}

function changed(): void {
  cache = undefined;
  emit({ type: "folders:update", folders: tree() });
  share();
}

let sharing: ReturnType<typeof setTimeout> | undefined;
/** A burst of changes (a drag renumbers a whole folder) goes over as one. */
function share(): void {
  clearTimeout(sharing);
  sharing = setTimeout(flush, 100);
}

/** Send a change still waiting now: a page of notes must not reach a machine before its folder. */
export function flush(): void {
  if (!sharing) return;
  clearTimeout(sharing);
  sharing = undefined;
  deps.toPeers({ type: "folders:sync", replica: replica() });
}

function need(id: string): FolderRow {
  const r = folderRows().get(id);
  if (!r || r.gone) throw new Error(`no folder ${id}`);
  return r;
}

const clean = (name: string): string => name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);

/** `ids` with `id` put before `before`, or last. */
function placed(ids: string[], id: string, before: string | undefined): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = before === undefined ? -1 : rest.indexOf(before);
  return at < 0 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** These folders, in this order, are what `parentId` holds. Only those that moved get a new clock. */
function placeFolders(parentId: string | undefined, ids: string[]): void {
  ids.forEach((id, pos) => {
    const r = folderRows().get(id)!;
    if (r.parentId !== parentId || r.pos !== pos) putFolder({ ...r, parentId, pos, placed: tick() });
  });
}

function placeSessions(folderId: string, ids: string[]): void {
  putFiled(ids.flatMap((sessionId, pos) => {
    const r = filed().get(sessionId);
    return r?.folderId === folderId && r.pos === pos ? [] : [{ sessionId, folderId, pos, stamp: tick() }];
  }));
}

/** The window names the folder's id, so it can open the name for editing as it appears. */
export function create(id: string, name: string, parentId?: string): void {
  if (!/^[\w-]{8,64}$/.test(id) || folderRows().has(id)) throw new Error("bad folder id");
  if (parentId) need(parentId);
  const t = tick();
  putFolder({ id, name: clean(name) || "new folder", parentId, pos: subfolders(tree(), parentId).length, stamp: t, placed: t });
  changed();
}

export function update(id: string, patch: { name?: string; private?: boolean; cwd?: string | null; peer?: string }): void {
  const f = { ...need(id) };
  if (patch.name !== undefined) f.name = clean(patch.name) || f.name;
  if (patch.private !== undefined) f.private = patch.private || undefined;
  if (patch.cwd !== undefined) {
    f.cwd = patch.cwd ?? undefined;
    f.peer = patch.cwd ? patch.peer : undefined;
    f.machine = undefined;
  }
  putFolder({ ...f, stamp: tick() });
  changed();
}

export function move(id: string, parentId: string | null, before?: string): void {
  need(id);
  if (parentId) need(parentId);
  if (isInside(tree(), parentId, id)) throw new Error("a folder cannot go inside itself");
  placeFolders(parentId ?? undefined, placed(subfolders(tree(), parentId ?? undefined).map((f) => f.id), id, before));
  changed();
}

const sessionsIn = (folderId: string): string[] =>
  Object.entries(tree().filed)
    .filter(([, f]) => f.folderId === folderId)
    .sort(([a, x], [b, y]) => x.pos - y.pos || (a < b ? -1 : 1))
    .map(([id]) => id);

/** The folder goes; what was in it moves to the folder it was in, after what is there. */
export function remove(id: string): void {
  const r = need(id);
  const up = tree().folders.find((f) => f.id === id)?.parentId;
  db.db.transaction(() => {
    placeFolders(up, [...subfolders(tree(), up), ...subfolders(tree(), id)].map((f) => f.id).filter((x) => x !== id));
    if (up) placeSessions(up, [...sessionsIn(up), ...sessionsIn(id)]);
    else putFiled(sessionsIn(id).map((sessionId) => ({ sessionId, folderId: "", pos: 0, stamp: tick() })));
    putFolder({ ...r, gone: true, into: up, stamp: tick() });
  })();
  changed();
}

/** Keep a session in a folder, before another one there or last; null takes it out of folders. */
export function file(sessionId: string, folderId: string | null, before?: string): void {
  if (folderId) {
    need(folderId);
    placeSessions(folderId, placed(sessionsIn(folderId), sessionId, before));
  } else {
    if (!tree().filed[sessionId]) return;
    putFiled([{ sessionId, folderId: "", pos: 0, stamp: tick() }]);
  }
  changed();
}

// ---- the same tree on every machine ----

function toWire(r: FolderRow): FolderRecord {
  const machine = r.peer ? (deps.machines.keyOf(r.peer) ?? r.machine) : r.cwd ? (deps.machines.own() ?? r.machine) : undefined;
  const out: FolderRecord = { id: r.id, name: r.name, pos: r.pos, stamp: r.stamp, placed: r.placed };
  if (r.parentId) out.parentId = r.parentId;
  if (r.cwd) out.cwd = r.cwd;
  if (machine) out.machine = machine;
  if (r.private) out.private = true;
  if (r.gone) out.gone = true;
  if (r.into) out.into = r.into;
  return out;
}

function fromWire(f: FolderRecord): FolderRow {
  const own = deps.machines.own();
  const elsewhere = f.cwd && f.machine && f.machine !== own;
  return {
    id: f.id,
    name: f.name,
    parentId: f.parentId,
    pos: f.pos,
    cwd: f.cwd,
    // A machine this one is not paired with keeps its key, so that it goes on to the others intact.
    peer: elsewhere ? (deps.machines.nameOf(f.machine!) ?? `machine ${f.machine!.slice(0, 8)}`) : undefined,
    machine: elsewhere ? f.machine : undefined,
    private: f.private,
    gone: f.gone,
    into: f.into,
    stamp: f.stamp,
    placed: f.placed,
  };
}

export function replica(): FolderReplica {
  return { folders: [...folderRows().values()].map(toWire), filed: [...filed().values()] };
}

/** Same on both sides, so two machines can tell they agree. */
function digest(r: FolderReplica): string {
  const f = [...r.folders].sort((a, b) => (a.id < b.id ? -1 : 1)).map((x) => JSON.stringify(x, Object.keys(x).sort()));
  const s = [...r.filed].sort((a, b) => (a.sessionId < b.sessionId ? -1 : 1)).map((x) => `${x.sessionId}|${x.folderId}|${x.pos}|${x.stamp}`);
  return Bun.hash(`${f.join("\n")}\n--\n${s.join("\n")}`).toString(36);
}

const settings = (f: FolderRecord) => JSON.stringify([f.name, f.cwd, f.machine, !!f.private, !!f.gone, f.into]);
const place = (f: FolderRecord) => JSON.stringify([f.parentId, f.pos]);
/** The later of two, and of two at the same moment the same one on every machine. */
const later = (a: number, b: number, x: string, y: string): boolean => a > b || (a === b && x > y);

const isStr = (v: unknown, max: number): v is string => typeof v === "string" && v.length <= max;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const okId = (v: unknown): v is string => isStr(v, 64) && /^[\w-]+$/.test(v);

function valid(r: unknown): FolderReplica | undefined {
  const x = r as FolderReplica;
  if (!x || !Array.isArray(x.folders) || !Array.isArray(x.filed) || x.folders.length > MAX_FOLDERS || x.filed.length > MAX_FILED) return undefined;
  const cap = Date.now() + MAX_AHEAD_MS;
  const folders = x.folders.flatMap((f): FolderRecord[] => {
    if (!f || !okId(f.id) || !isStr(f.name, 200) || !isNum(f.pos) || !isNum(f.stamp) || !isNum(f.placed)) return [];
    if ([f.parentId, f.into].some((v) => v !== undefined && !okId(v)) || (f.cwd !== undefined && !isStr(f.cwd, 4096)) || (f.machine !== undefined && !isStr(f.machine, 200))) return [];
    const out: FolderRecord = { id: f.id, name: clean(f.name) || "folder", pos: Math.trunc(f.pos), stamp: Math.min(f.stamp, cap), placed: Math.min(f.placed, cap) };
    if (f.parentId && f.parentId !== f.id) out.parentId = f.parentId;
    if (f.cwd) out.cwd = f.cwd;
    if (f.machine) out.machine = f.machine;
    if (f.private === true) out.private = true;
    if (f.gone === true) out.gone = true;
    if (f.into && f.into !== f.id) out.into = f.into;
    return [out];
  });
  const filedIn = x.filed.flatMap((f): FiledRecord[] =>
    f && isStr(f.sessionId, 100) && f.sessionId && (f.folderId === "" || okId(f.folderId)) && isNum(f.pos) && isNum(f.stamp)
      ? [{ sessionId: f.sessionId, folderId: f.folderId, pos: Math.trunc(f.pos), stamp: Math.min(f.stamp, cap) }]
      : [],
  );
  // A machine on this version sends nothing that fails; part of a tree is not the tree.
  return folders.length === x.folders.length && filedIn.length === x.filed.length ? { folders, filed: filedIn } : undefined;
}

const norm = (name: string) => name.toLowerCase();

/** Another machine's tree, from a link. */
export function merge(raw: unknown): void {
  const theirs = valid(raw);
  if (!theirs) return console.error("[folders] a paired machine sent a tree that is not one; ignored");
  for (const f of theirs.folders) clock = Math.max(clock, f.stamp, f.placed);
  for (const f of theirs.filed) clock = Math.max(clock, f.stamp);
  const known = new Set(theirs.folders.map((f) => f.id));
  const renamed: string[] = [];
  let any = false;
  // Parents first, so that a new folder is compared with its twin in the right place.
  const byId = new Map(theirs.folders.map((f) => [f.id, f]));
  const depth = (f: FolderRecord): number => {
    let d = 0;
    for (let p = f.parentId; p && d < 64; p = byId.get(p)?.parentId) d++;
    return d;
  };
  for (const f of [...theirs.folders].sort((a, b) => depth(a) - depth(b))) {
    const mine = folderRows().get(f.id);
    if (!mine) {
      putFolder(fromWire(f));
      any = true;
      if (!f.gone) twin(f, known);
      continue;
    }
    const m = toWire(mine);
    let next = m;
    // Deleted stays deleted, whichever change came later.
    const goneWins = !!f.gone !== !!m.gone;
    if (goneWins ? f.gone : later(f.stamp, m.stamp, settings(f), settings(m)))
      next = { ...next, name: f.name, cwd: f.cwd, machine: f.machine, private: f.private, gone: f.gone, into: f.into, stamp: f.stamp };
    if (later(f.placed, m.placed, place(f), place(m))) next = { ...next, parentId: f.parentId, pos: f.pos, placed: f.placed };
    if (next === m) continue;
    if (next.gone && !m.gone) deps.gone(f.id, next.into, false);
    else if (!next.gone && next.name !== m.name) renamed.push(f.id);
    putFolder(fromWire(next));
    any = true;
  }
  const moved = theirs.filed.filter((f) => {
    const mine = filed().get(f.sessionId);
    return !mine || later(f.stamp, mine.stamp, `${f.folderId}|${f.pos}`, `${mine.folderId}|${mine.pos}`);
  });
  putFiled(moved);
  if (moved.length) any = true;
  for (const id of renamed) deps.renamed(id);
  if (any) {
    cache = undefined;
    emit({ type: "folders:update", folders: tree() });
  }
  // Ours has something theirs has not (or the two trees just met): send it back.
  if (digest(replica()) !== digest(theirs)) share();
}

/**
 * The first time two machines' trees meet, each has the folders you made on it, often of the same
 * names. A new folder with the name of one here that the other machine has never seen, in the same
 * place, is the same folder: the two become one, the one with the lower id, on both machines alike.
 */
function twin(f: FolderRecord, known: Set<string>): void {
  const where = live(f.parentId);
  const other = [...folderRows().values()].find((r) => !r.gone && r.id !== f.id && !known.has(r.id) && norm(r.name) === norm(f.name) && live(r.parentId) === where);
  if (!other) return;
  const [keep, lose] = other.id < f.id ? [other.id, f.id] : [f.id, other.id];
  deps.gone(lose, keep, true);
  putFolder({ ...folderRows().get(lose)!, gone: true, into: keep, stamp: tick() });
}

/** For tests: forget what is in memory, as a restart would. */
export function resetForTests(): void {
  rows = undefined;
  filedRows = undefined;
  cache = undefined;
  clock = 0;
  clearTimeout(sharing);
  sharing = undefined;
}
