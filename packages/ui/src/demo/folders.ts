// The demo's folders, kept in memory the way the daemon keeps them in SQLite (daemon/src/folders.ts),
// so a visitor can make, rename, nest, file and delete folders. Gone with the tab.
import { isInside, subfolders, type ClientMessage, type FolderTree } from "@henry/shared";

type FolderMessage = Extract<ClientMessage, { type: "folder:create" | "folder:update" | "folder:move" | "folder:delete" | "folder:file" }>;

/** `ids` with `id` taken out and put back before `before`, or last. */
function placed(ids: string[], id: string, before?: string): string[] {
  const rest = ids.filter((x) => x !== id);
  const at = before ? rest.indexOf(before) : -1;
  return at < 0 ? [...rest, id] : [...rest.slice(0, at), id, ...rest.slice(at)];
}

const sessionsIn = (tree: FolderTree, folderId: string): string[] =>
  Object.entries(tree.filed).filter(([, f]) => f.folderId === folderId).sort(([, a], [, b]) => a.pos - b.pos).map(([id]) => id);

/** Siblings are in array order, so a folder's place among them is where it sits in the list. */
function placeFolders(tree: FolderTree, parentId: string | undefined, ids: string[]): void {
  const byId = new Map(tree.folders.map((f) => [f.id, f]));
  const moved = ids.map((id) => ({ ...byId.get(id)!, parentId }));
  tree.folders = [...tree.folders.filter((f) => !ids.includes(f.id)), ...moved];
}

function placeSessions(tree: FolderTree, folderId: string, ids: string[]): void {
  ids.forEach((sessionId, pos) => (tree.filed[sessionId] = { folderId, pos }));
}

/** Apply one folder message; the new tree, or undefined when it asks for something impossible. */
export function applyFolder(prev: FolderTree, m: FolderMessage): FolderTree | undefined {
  const tree: FolderTree = { folders: prev.folders.map((f) => ({ ...f })), filed: { ...prev.filed } };
  const has = (id: string | null | undefined) => !id || tree.folders.some((f) => f.id === id);
  switch (m.type) {
    case "folder:create":
      if (!has(m.parentId) || tree.folders.some((f) => f.id === m.id)) return;
      tree.folders.push({ id: m.id, name: m.name.trim() || "new folder", parentId: m.parentId });
      return tree;
    case "folder:update": {
      const f = tree.folders.find((x) => x.id === m.folderId);
      if (!f) return;
      if (m.name !== undefined) f.name = m.name.trim() || f.name;
      if (m.private !== undefined) f.private = m.private || undefined;
      if (m.cwd !== undefined) Object.assign(f, { cwd: m.cwd ?? undefined, peer: m.cwd ? m.peer : undefined });
      return tree;
    }
    case "folder:move": {
      if (!has(m.folderId) || !has(m.parentId) || isInside(tree, m.parentId, m.folderId)) return;
      const parent = m.parentId ?? undefined;
      placeFolders(tree, parent, placed(subfolders(tree, parent).map((f) => f.id), m.folderId, m.before));
      return tree;
    }
    case "folder:delete": {
      const f = tree.folders.find((x) => x.id === m.folderId);
      if (!f) return;
      const up = f.parentId;
      placeFolders(tree, up, [...subfolders(tree, up), ...subfolders(tree, f.id)].map((x) => x.id).filter((x) => x !== f.id));
      const inside = sessionsIn(tree, f.id);
      if (up) placeSessions(tree, up, [...sessionsIn(tree, up), ...inside]);
      else for (const id of inside) delete tree.filed[id];
      tree.folders = tree.folders.filter((x) => x.id !== f.id);
      return tree;
    }
    case "folder:file":
      if (!m.folderId) {
        delete tree.filed[m.sessionId];
        return tree;
      }
      if (!has(m.folderId)) return;
      placeSessions(tree, m.folderId, placed(sessionsIn(tree, m.folderId), m.sessionId, m.before));
      return tree;
  }
}
