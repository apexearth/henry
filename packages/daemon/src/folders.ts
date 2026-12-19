// Your folders: what holds what, and in what order. The tree is this daemon's and covers the
// sessions of paired machines too, so it is sent to windows and never to a peer. What it means for
// sessions talking to each other is messages.ts; the rules on the tree itself are shared/folders.ts.
import { folderById, isInside, subfolders, type Folder, type FolderTree, type ServerMessage } from "@henry/shared";
import * as db from "./db";

const MAX_NAME = 60;

let emit: (msg: ServerMessage) => void = () => {};
export function setBroadcast(fn: (msg: ServerMessage) => void): void {
  emit = fn;
}

let cache: FolderTree | undefined;
export const tree = (): FolderTree => (cache ??= db.folderTree());

function changed(): void {
  cache = undefined;
  emit({ type: "folders:update", folders: tree() });
}

function need(id: string): Folder {
  const f = folderById(tree(), id);
  if (!f) throw new Error(`no folder ${id}`);
  return f;
}

const clean = (name: string): string => name.replace(/\s+/g, " ").trim().slice(0, MAX_NAME);

/** `ids` with `id` put before `before`, or last. */
function placed(ids: string[], id: string, before: string | undefined): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = before === undefined ? -1 : rest.indexOf(before);
  return at < 0 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
}

/** The window names the folder's id, so it can open the name for editing as it appears. */
export function create(id: string, name: string, parentId?: string): void {
  if (!/^[\w-]{8,64}$/.test(id) || folderById(tree(), id)) throw new Error("bad folder id");
  if (parentId) need(parentId);
  db.insertFolder({ id, name: clean(name) || "new folder", parentId }, subfolders(tree(), parentId).length);
  changed();
}

export function update(id: string, patch: { name?: string; private?: boolean; cwd?: string | null; peer?: string }): void {
  const f = { ...need(id) };
  if (patch.name !== undefined) f.name = clean(patch.name) || f.name;
  if (patch.private !== undefined) f.private = patch.private;
  if (patch.cwd !== undefined) {
    f.cwd = patch.cwd ?? undefined;
    f.peer = patch.cwd ? patch.peer : undefined;
  }
  db.updateFolder(f);
  changed();
}

export function move(id: string, parentId: string | null, before?: string): void {
  need(id);
  if (parentId) need(parentId);
  if (isInside(tree(), parentId, id)) throw new Error("a folder cannot go inside itself");
  db.placeFolders(parentId, placed(subfolders(tree(), parentId ?? undefined).map((f) => f.id), id, before));
  changed();
}

const sessionsIn = (folderId: string): string[] =>
  Object.entries(tree().filed)
    .filter(([, f]) => f.folderId === folderId)
    .sort(([, a], [, b]) => a.pos - b.pos)
    .map(([id]) => id);

/** The folder goes; what was in it moves to the folder it was in, after what is there. */
export function remove(id: string): void {
  const up = need(id).parentId;
  db.db.transaction(() => {
    db.placeFolders(up ?? null, [...subfolders(tree(), up), ...subfolders(tree(), id)].map((f) => f.id).filter((x) => x !== id));
    if (up) db.placeSessions(up, [...sessionsIn(up), ...sessionsIn(id)]);
    else db.unfile(sessionsIn(id));
    db.deleteFolder(id);
  })();
  changed();
}

/** Keep a session in a folder, before another one there or last; null takes it out of folders. */
export function file(sessionId: string, folderId: string | null, before?: string): void {
  if (folderId) {
    need(folderId);
    db.placeSessions(folderId, placed(sessionsIn(folderId), sessionId, before));
  } else {
    if (!tree().filed[sessionId]) return;
    db.unfile([sessionId]);
  }
  changed();
}
