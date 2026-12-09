// "+ folder" in the files pane: a path you type and a list of the folders at that path, so a
// folder is found by looking, starting beside the ones already shown. Typing narrows the list,
// Tab or a click goes into a folder, Enter pins.
import { useEffect, useMemo, useRef, useState } from "react";
import { listDir } from "./files";
import { besideOf, offer, splitTyped, trimEnd } from "./folders";

export function FolderAdder({ start, shown, error, onPin, onClose }: { start: string; shown: string[]; error?: string; onPin: (path: string) => void; onClose: () => void }) {
  const [text, setText] = useState(start);
  const [dirs, setDirs] = useState<{ of: string; names: string[] } | null>(null);
  /** The row Enter would pin; -1 is the folder being looked in. */
  const [sel, setSel] = useState(-1);
  const input = useRef<HTMLInputElement | null>(null);
  const list = useRef<HTMLDivElement | null>(null);
  const { dir, part } = splitTyped(text);
  const sep = dir.includes("\\") && !dir.includes("/") ? "\\" : "/";

  useEffect(() => {
    if (!dir) return setDirs(null);
    let on = true;
    void listDir(dir).then((l) => on && setDirs({ of: dir, names: l.dirs }));
    return () => {
      on = false;
    };
  }, [dir]);

  const names = useMemo(() => (dirs?.of === dir ? offer(dirs.names, part) : []), [dirs, dir, part]);
  useEffect(() => setSel(part && names.length ? 0 : -1), [part, names.length, dir]);
  useEffect(() => list.current?.querySelector(".sel")?.scrollIntoView({ block: "nearest" }), [sel]);

  const has = useMemo(() => new Set(shown.map((p) => trimEnd(p).toLowerCase())), [shown]);
  const into = (name: string) => {
    setText(dir + name + sep);
    input.current?.focus();
  };
  const up = () => {
    const parent = besideOf(dir);
    if (parent) setText(parent);
    input.current?.focus();
  };
  const here = trimEnd(dir);

  return (
    <div className="files-add">
      <div className="files-add-head">
        <span>pin a folder: type, or pick below</span>
        <button className="rail-toggle" onClick={onClose} title="close (Esc)">close</button>
      </div>
      <input
        ref={input}
        autoFocus
        className="picker-input"
        value={text}
        spellCheck={false}
        placeholder="~/notes or /path/to/folder"
        onFocus={(e) => e.currentTarget.setSelectionRange(text.length, text.length)}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            if (names.length) setSel((s) => Math.max(-1, Math.min(names.length - 1, s + (e.key === "ArrowDown" ? 1 : -1))));
          } else if (e.key === "Tab" && names.length) {
            e.preventDefault();
            into(names[Math.max(0, sel)]!);
          } else if (e.key === "Enter") {
            const path = sel >= 0 && names[sel] ? dir + names[sel] : trimEnd(text.trim());
            if (path) onPin(path);
          }
        }}
      />
      {error && <div className="files-err">{error}</div>}
      {dir && (
        <div className="files-add-list" ref={list}>
          {besideOf(dir) && (
            <div className="files-row files-dir" onClick={up} title={`look in ${trimEnd(besideOf(dir))}`}>
              <span className="fold">↑</span>
              <span className="title">..</span>
            </div>
          )}
          {!part && here && (
            <div className={`files-row files-dir${sel === -1 ? " sel" : ""}`} onClick={() => onPin(here)} title={`pin ${here}`}>
              <span className="fold">+</span>
              <span className="title">pin this folder</span>
              <span className="files-count">enter</span>
            </div>
          )}
          {names.map((n, i) => {
            const pinned = has.has((dir + n).toLowerCase());
            return (
              <div key={n} className={`files-row files-dir${i === sel ? " sel" : ""}`} onClick={() => into(n)} title={`look in ${dir}${n}`}>
                <span className="fold">▸</span>
                <span className="title">{n}</span>
                {pinned ? (
                  <span className="files-count">shown</span>
                ) : (
                  <button className="rail-toggle files-add-pin" onClick={(e) => (e.stopPropagation(), onPin(dir + n))} title={`pin ${dir}${n}`}>
                    + pin
                  </button>
                )}
              </div>
            );
          })}
          {dirs?.of === dir && !names.length && <div className="files-row files-add-none">{part ? `no folder here matches "${part}"` : "no folders here"}</div>}
        </div>
      )}
    </div>
  );
}
