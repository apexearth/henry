// Folders: where you keep sessions. One tree, the same on every paired machine, holding the
// sessions of all of them alike. The daemon (daemon/src/folders.ts) and the rail both reason about it here.

export interface Folder {
  id: string;
  name: string;
  /** The folder it is in; absent at the top. */
  parentId?: string;
  /** Where a session started in it runs, and on which paired machine (absent: this one). */
  cwd?: string;
  peer?: string;
  /** Sessions inside, at any depth, and sessions outside cannot message each other. */
  private?: boolean;
}

/** Where one session is kept. `pos` orders it among the sessions of its folder. */
export interface Filed {
  folderId: string;
  pos: number;
}

export interface FolderTree {
  /** Siblings are in your order. */
  folders: Folder[];
  /** By session id. A session in no folder is not in it. */
  filed: Record<string, Filed>;
}

export const NO_FOLDERS: FolderTree = { folders: [], filed: {} };

export function folderById(tree: FolderTree, id: string | null | undefined): Folder | undefined {
  return id ? tree.folders.find((f) => f.id === id) : undefined;
}

export function folderOf(tree: FolderTree, sessionId: string): Folder | undefined {
  return folderById(tree, tree.filed[sessionId]?.folderId);
}

/** The folder and everything it is in, outermost first. */
export function lineage(tree: FolderTree, folder: Folder | undefined): Folder[] {
  const out: Folder[] = [];
  for (let f = folder; f && !out.includes(f); f = folderById(tree, f.parentId)) out.unshift(f);
  return out;
}

export const folderPath = (tree: FolderTree, folder: Folder | undefined): string => lineage(tree, folder).map((f) => f.name).join(" / ");

/** Is `folderId` the folder `ancestorId`, or somewhere inside it? */
export function isInside(tree: FolderTree, folderId: string | null | undefined, ancestorId: string): boolean {
  return lineage(tree, folderById(tree, folderId)).some((f) => f.id === ancestorId);
}

export const subfolders = (tree: FolderTree, parentId: string | undefined): Folder[] => tree.folders.filter((f) => f.parentId === parentId);

/** The private folder that walls a session in: the innermost, when one is inside another. */
function wall(tree: FolderTree, sessionId: string): string | undefined {
  return lineage(tree, folderOf(tree, sessionId)).filter((f) => f.private).at(-1)?.id;
}

/** Two sessions may message each other when the same private folder, or none, is around both. */
export const mayTalk = (tree: FolderTree, a: string, b: string): boolean => wall(tree, a) === wall(tree, b);

/** Folders to step through from one session to the other: 0 in the same one, 1 to the folder
 * above or one inside. Infinity when they share none. */
export function folderDistance(tree: FolderTree, a: string, b: string): number {
  const x = lineage(tree, folderOf(tree, a));
  const y = lineage(tree, folderOf(tree, b));
  let shared = 0;
  while (shared < x.length && x[shared] === y[shared]) shared++;
  return shared ? x.length + y.length - 2 * shared : Infinity;
}

// ---- the same tree on every paired machine ----
// Each daemon keeps the whole tree and sends it to the machines it is linked to; each record goes by
// the later of two changes. A folder's name and settings and its place change on their own clocks,
// so a rename on one machine and a reorder on the other both stand. Nothing is ever really deleted:
// a deleted folder stays as `gone`, pointing at where its contents went.

/** A folder as it crosses machines: `machine` is the identity key of where it starts sessions. */
export interface FolderRecord {
  id: string;
  name: string;
  parentId?: string;
  pos: number;
  cwd?: string;
  machine?: string;
  private?: boolean;
  /** Deleted, or merged into a folder of the same name: what was in it is in `into` (or at the top). */
  gone?: boolean;
  into?: string;
  /** When the name, settings or `gone` last changed. */
  stamp: number;
  /** When `parentId` or `pos` last changed. */
  placed: number;
}

/** Where one session is kept; `folderId` "" when it was taken out of folders. */
export interface FiledRecord {
  sessionId: string;
  folderId: string;
  pos: number;
  stamp: number;
}

export interface FolderReplica {
  folders: FolderRecord[];
  filed: FiledRecord[];
}
