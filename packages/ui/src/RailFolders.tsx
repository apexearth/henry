// The rail's "by folder" parts: a folder's header and menu, and dragging rows and folders about.
// Dragging is pointer events, not HTML drag and drop, which WebView2 does not deliver while the
// shell takes file drops. A finger scrolls instead; on a phone the menus move things.
import { useEffect, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { isInside, lineage, subfolders, type Folder, type FolderTree } from "@henry/shared";
import { ContextMenu } from "./ContextMenu";
import { dropFor, markOf, type Dragged, type Drop, type Hit } from "./filing";
import { NotesIcon, openNotes } from "./Notes";
import { baseName } from "./platform";
import { hueText } from "./theme";
import { createFolder, createSession, deleteFolder, fileSession, isUnseen, moveFolder, toggleFolder, updateFolder, useStore, type RailGroup } from "./ws";

/** Part of a menu kept shut until asked for, so the menu stays short enough to read. */
export function MenuSection({ label, value, children }: { label: string; value?: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button className="menu-more" aria-expanded={open} onClick={() => setOpen(!open)}>
        <span>{label}</span>
        <span className="menu-value">{value} {open ? "▾" : "▸"}</span>
      </button>
      {open && <div className="menu-sub">{children}</div>}
    </>
  );
}

/** Every folder in tree order, each with its depth. */
function flat(tree: FolderTree, parentId?: string, depth = 0): { folder: Folder; depth: number }[] {
  return subfolders(tree, parentId).flatMap((folder) => [{ folder, depth }, ...flat(tree, folder.id, depth + 1)]);
}

/** The folders as menu rows to pick one from. `not` leaves out a folder and what is in it. */
export function FolderChoices({ current, not, onPick }: { current?: string; not?: string; onPick: (folderId: string) => void }) {
  const tree = useStore((s) => s.folders);
  return (
    <>
      {flat(tree).filter(({ folder }) => !not || !isInside(tree, folder.id, not)).map(({ folder, depth }) => (
        <button key={folder.id} className={folder.id === current ? "on" : undefined} style={{ paddingLeft: 10 + depth * 14 }} disabled={folder.id === current} onClick={() => onPick(folder.id)}>
          {folder.name}{folder.id === current ? " ✓" : ""}
        </button>
      ))}
    </>
  );
}

export function FolderMenu({ x, y, folder, onClose, onRename, onNewIn, onDirectory }: {
  x: number;
  y: number;
  folder: Folder;
  onClose: () => void;
  onRename: (id: string) => void;
  /** Pick where a new session in it runs. */
  onNewIn: () => void;
  onDirectory: () => void;
}) {
  const tree = useStore((s) => s.folders);
  const [confirm, setConfirm] = useState(false);
  const holds = Object.values(tree.filed).some((f) => f.folderId === folder.id) || subfolders(tree, folder.id).length > 0;
  const outer = lineage(tree, folder).slice(0, -1).find((f) => f.private);
  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };
  if (confirm) {
    return (
      <ContextMenu x={x} y={y} className="rail-menu" onClose={onClose}>
        <div className="files-menu-ask">Delete <b>{folder.name}</b>? What is in it moves {folder.parentId ? "up one folder" : "to unfiled"}; no session ends.</div>
        <button className="danger" onClick={act(() => deleteFolder(folder.id))}>delete the folder</button>
        <button onClick={onClose}>cancel</button>
      </ContextMenu>
    );
  }
  const { cwd, peer } = folder;
  return (
    <ContextMenu x={x} y={y} className="rail-menu" onClose={onClose}>
      {cwd && (
        <>
          <button title={cwd + (peer ? ` on ${peer}` : "")} onClick={act(() => void createSession(cwd, undefined, "claude", peer, folder.id))}>new session in {baseName(cwd)}</button>
          <button title={cwd + (peer ? ` on ${peer}` : "")} onClick={act(() => void createSession(cwd, undefined, "shell", peer, folder.id))}>new terminal in {baseName(cwd)}</button>
        </>
      )}
      <button onClick={act(onNewIn)}>{cwd ? "new session elsewhere…" : "new session…"}</button>
      <button onClick={act(() => onRename(createFolder("new folder", folder.id)))}>new subfolder</button>
      <div className="menu-sep" />
      <button onClick={act(() => onRename(folder.id))}>rename</button>
      <MenuSection label="move to">
        <FolderChoices not={folder.id} current={folder.parentId} onPick={(id) => { moveFolder(folder.id, id); onClose(); }} />
        {folder.parentId && <button onClick={act(() => moveFolder(folder.id, null))}>the top</button>}
      </MenuSection>
      <MenuSection label="directory" value={cwd ? baseName(cwd) : "none"}>
        <button onClick={act(onDirectory)}>{cwd ? "change…" : "choose…"}</button>
        {cwd && <button onClick={act(() => updateFolder(folder.id, { cwd: null }))}>forget {baseName(cwd)}</button>}
      </MenuSection>
      <button aria-pressed={!!folder.private} onClick={act(() => updateFolder(folder.id, { private: !folder.private }))}
        title={`Sessions in a private folder message only each other: nothing outside can reach them, and they reach nothing outside.${outer ? ` It is already inside the private folder “${outer.name}”.` : ""}`}>
        {folder.private ? "🔒 private: open it up" : "make private (messages stay inside)"}
      </button>
      <div className="menu-sep" />
      <button onClick={holds ? () => setConfirm(true) : act(() => deleteFolder(folder.id))}>delete</button>
    </ContextMenu>
  );
}

/** A folder's header. Shut, it speaks for what it holds: asking, not seen yet, the one in view. */
export function FolderHead({ group, editing, drop, onEditEnd, onMenu, onNewIn }: {
  group: RailGroup;
  editing: boolean;
  drop: string;
  onEditEnd: () => void;
  onMenu: (x: number, y: number) => void;
  onNewIn: () => void;
}) {
  const folder = useStore((s) => s.folders.folders.find((f) => f.id === group.folderId));
  const attention = useStore((s) => s.attention);
  const active = useStore((s) => s.activeSessionId);
  const noted = useStore((s) => !!s.notes[group.folderId ?? ""]);
  if (!folder) return null;
  const shut = !!group.hidden;
  const inside = shut ? group.sessions : [];
  const wants = inside.filter((s) => s.activity === "needsInput" || attention.some((a) => a.sessionId === s.id)).length;
  const fresh = inside.filter(isUnseen).length;
  return (
    <div className={`rail-group-h folder${inside.some((s) => s.id === active) ? " here" : ""}${drop}`} data-rail-folder={folder.id}
      title={`${group.title}${folder.cwd ? `\nnew sessions start in ${folder.cwd}${folder.peer ? ` on ${folder.peer}` : ""}` : ""}${folder.private ? "\nprivate: its sessions message only each other" : ""}\nclick: ${shut ? "open" : "fold"} · right click: menu · drag to move`}
      onClick={() => !editing && toggleFolder(folder.id)}
      onContextMenu={(e) => { e.preventDefault(); onMenu(e.clientX, e.clientY); }}>
      <span className="fold" aria-hidden>{shut ? "▸" : "▾"}</span>
      <FolderIcon open={!shut} />
      {editing
        ? <NameBox name={folder.name} onEnd={(name) => { if (name) updateFolder(folder.id, { name }); onEditEnd(); }} />
        : <span className="name" style={{ color: hueText(group.hue!) } as CSSProperties}>{folder.name}</span>}
      {folder.private && <span className="lock" aria-label="private">🔒</span>}
      <button className={"hide notes" + (noted ? " some" : "")} title={noted ? "your notes on this folder" : "write notes on this folder"} aria-label="notes"
        onClick={(e) => { e.stopPropagation(); openNotes(folder.id); }}><NotesIcon /></button>
      {wants > 0 && <span className="wants" aria-label={`${wants} inside need you`}>❗{wants > 1 ? wants : ""}</span>}
      {fresh > 0 && <span className="unseen-dot" aria-label={`${fresh} inside not seen yet`} />}
      <span className="n">{group.count || ""}</span>
      <button className="hide" title={folder.cwd ? `new session in ${folder.cwd}` : "new session in this folder"}
        onClick={(e) => { e.stopPropagation(); if (folder.cwd) void createSession(folder.cwd, undefined, "claude", folder.peer, folder.id); else onNewIn(); }}>+</button>
      <button className="hide" title="folder menu" aria-haspopup="menu"
        onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); onMenu(r.left, r.bottom); }}>⋯</button>
    </div>
  );
}

/** The lines pinned in a page of notes, for the rail: what must not be forgotten. */
export function Pins({ id }: { id: string }) {
  const pins = useStore((s) => s.notes[id]?.pins);
  return (
    <>
      {pins?.map((p, i) => (
        <button key={i} className="rail-pin" title={`${p}\nclick: your notes`} onClick={() => openNotes(id)}>{p}</button>
      ))}
    </>
  );
}

const FolderIcon = ({ open }: { open: boolean }) => (
  <svg className="folder-icon" viewBox="0 0 16 14" aria-hidden>
    {open
      ? <path d="M1 12V2.5A1.5 1.5 0 0 1 2.5 1H6l1.5 2H12a1.5 1.5 0 0 1 1.5 1.5V5H4.6a1.5 1.5 0 0 0-1.4 1L1 12Zm1.2 1 2.2-6.3A1 1 0 0 1 5.3 6H15a.8.8 0 0 1 .8 1l-1.7 5.2a1.2 1.2 0 0 1-1.1.8H2.2Z" />
      : <path d="M1 2.5A1.5 1.5 0 0 1 2.5 1H6l1.5 2h6A1.5 1.5 0 0 1 15 4.5v7a1.5 1.5 0 0 1-1.5 1.5h-11A1.5 1.5 0 0 1 1 11.5v-9Z" />}
  </svg>
);

function NameBox({ name, onEnd }: { name: string; onEnd: (name: string | null) => void }) {
  const ended = useRef(false);
  const end = (v: string | null) => {
    if (ended.current) return;
    ended.current = true;
    onEnd(v);
  };
  return (
    <input className="folder-name" autoFocus defaultValue={name} spellCheck={false} maxLength={60} aria-label="folder name"
      onFocus={(e) => e.currentTarget.select()} onClick={(e) => e.stopPropagation()}
      onBlur={(e) => end(e.currentTarget.value.trim())}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") end(e.currentTarget.value.trim());
        else if (e.key === "Escape") end(null);
      }} />
  );
}

/** Pixels before a press is a drag, and from the list's edge where it scrolls. */
const SLOP = 5;
const EDGE = 28;

function hitAt(el: Element | null, y: number): Hit | null {
  const row = el?.closest<HTMLElement>("[data-rail-session], [data-rail-folder]");
  if (!row) return null;
  const r = row.getBoundingClientRect();
  const at = (y - r.top) / r.height;
  const id = row.dataset.railSession;
  return id ? { kind: "session", id, folderId: row.dataset.railIn || null, at } : { kind: "folder", id: row.dataset.railFolder || null, at };
}

/** Drag a row or a header in the list. `dropClass` marks where it would land. */
export function useRailDrag(on: boolean): { onPointerDown: (e: ReactPointerEvent<HTMLElement>) => void; dropClass: (kind: Dragged["kind"], id: string | null) => string; ghost: ReactNode } {
  const tree = useStore((s) => s.folders);
  const treeNow = useRef(tree);
  treeNow.current = tree;
  const [drop, setDrop] = useState<Drop | null>(null);
  const [label, setLabel] = useState<string | null>(null);
  const ghost = useRef<HTMLDivElement>(null);
  const cancel = useRef<() => void>(() => {});
  useEffect(() => () => cancel.current(), []);

  const onPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    const from = e.target as HTMLElement;
    if (!on || e.button !== 0 || e.pointerType === "touch" || from.closest("button, input")) return;
    const hit = hitAt(from, e.clientY);
    if (!hit?.id) return;
    const dragged: Dragged = { kind: hit.kind, id: hit.id };
    const name = from.closest("[data-rail-session], [data-rail-folder]")?.querySelector(".title, .name")?.textContent ?? "";
    const list = e.currentTarget;
    const x0 = e.clientX;
    const y0 = e.clientY;
    let x = x0;
    let y = y0;
    let timer: ReturnType<typeof setInterval> | undefined;
    let land: Drop | null = null;

    const look = () => {
      if (ghost.current) ghost.current.style.transform = `translate(${x + 12}px, ${y + 8}px)`;
      const el = document.elementFromPoint(x, y);
      const over = el && list.contains(el) ? hitAt(el, y) : null;
      const next = over && dropFor(dragged, over, treeNow.current);
      if (next?.mark !== land?.mark || next?.where !== land?.where) setDrop(next);
      land = next;
    };
    const move = (ev: PointerEvent) => {
      x = ev.clientX;
      y = ev.clientY;
      if (!timer) {
        if (Math.hypot(x - x0, y - y0) < SLOP) return;
        setLabel(name);
        document.body.classList.add("rail-dragging");
        timer = setInterval(() => {
          const r = list.getBoundingClientRect();
          const by = y < r.top + EDGE ? -8 : y > r.bottom - EDGE ? 8 : 0;
          if (!by) return;
          list.scrollTop += by;
          look();
        }, 16);
      }
      look();
    };
    const end = () => {
      clearInterval(timer);
      document.body.classList.remove("rail-dragging");
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", end);
      window.removeEventListener("blur", end);
      window.removeEventListener("keydown", key, true);
      setDrop(null);
      setLabel(null);
      cancel.current = () => {};
    };
    const up = () => {
      const moved = !!timer;
      const to = land;
      end();
      if (!moved) return;
      // The click that ends a drag is not a click on the row it ends over.
      const swallow = (ev: MouseEvent) => ev.stopPropagation();
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }), 0);
      if (!to) return;
      if (dragged.kind === "session") fileSession(dragged.id, to.folderId, to.before);
      else moveFolder(dragged.id, to.folderId, to.before);
    };
    const key = (ev: KeyboardEvent) => {
      if (ev.key !== "Escape" || !timer) return;
      ev.preventDefault();
      ev.stopPropagation();
      end();
    };
    cancel.current();
    cancel.current = end;
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", end);
    window.addEventListener("blur", end);
    window.addEventListener("keydown", key, true);
  };

  return {
    onPointerDown,
    dropClass: (kind, id) => (drop?.mark === markOf(kind, id) ? ` drop-${drop.where}` : ""),
    ghost: label === null ? null : <div ref={ghost} className="rail-ghost">{label}</div>,
  };
}
