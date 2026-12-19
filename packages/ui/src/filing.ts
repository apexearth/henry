// Where a row or a folder dragged over the rail would land (RailFolders.tsx does the dragging).
import { folderById, isInside, subfolders, type FolderTree } from "@henry/shared";

export interface Dragged {
  kind: "session" | "folder";
  id: string;
}

/** What the pointer is over: a session's row or a folder's header (null: unfiled), and how far
 * down it, 0 to 1. */
export type Hit = { kind: "session"; id: string; folderId: string | null; at: number } | { kind: "folder"; id: string | null; at: number };

export interface Drop {
  folderId: string | null;
  /** The sibling to go before; absent, last. */
  before?: string;
  /** The row or header to mark, and on which side. */
  mark: string;
  where: "before" | "after" | "into";
}

export const markOf = (kind: Dragged["kind"], id: string | null): string => `${kind}:${id ?? ""}`;

/** The one after `id` among `ids`, leaving out what is being dragged. */
function after(ids: string[], id: string, dragged: string): string | undefined {
  const rest = ids.filter((x) => x !== dragged);
  return rest[rest.indexOf(id) + 1];
}

export function dropFor(d: Dragged, hit: Hit, tree: FolderTree): Drop | null {
  const into = (folderId: string | null): Drop => ({ folderId, mark: markOf("folder", folderId), where: "into" });
  if (d.kind === "session") {
    if (hit.kind === "folder" || !hit.folderId) return into(hit.kind === "folder" ? hit.id : null);
    if (hit.id === d.id) return null;
    const siblings = Object.entries(tree.filed).filter(([, f]) => f.folderId === hit.folderId).sort(([, a], [, b]) => a.pos - b.pos).map(([id]) => id);
    const top = hit.at < 0.5;
    return { folderId: hit.folderId, before: top ? hit.id : after(siblings, hit.id, d.id), mark: markOf("session", hit.id), where: top ? "before" : "after" };
  }
  const target = hit.kind === "folder" ? hit.id : hit.folderId;
  if (target === null) return into(null);
  if (isInside(tree, target, d.id)) return null;
  // A header's edges are the places beside that folder, its middle the folder itself.
  if (hit.kind === "folder" && (hit.at < 0.25 || hit.at > 0.75)) {
    const parentId = folderById(tree, target)?.parentId;
    const top = hit.at < 0.25;
    return { folderId: parentId ?? null, before: top ? target : after(subfolders(tree, parentId).map((f) => f.id), target, d.id), mark: markOf("folder", target), where: top ? "before" : "after" };
  }
  return into(target);
}
