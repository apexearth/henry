// Your notes, over whatever you were doing: ⌘O, type, Esc. One page per folder and a general one;
// it opens on the folder of the session in view, with the cursor on a fresh last line.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { folderOf, GENERAL, type NotePage } from "@henry/shared";
import { editNote, fresh, loadNotes, saveAllNotes, settleNote, useNotes } from "./noteStore";
import { isMac, isNotesKey } from "./platform";
import { getState, useStore, type UiState } from "./ws";

const OPEN = "henry:notes";
const KEY = isMac ? "⌘O" : "Alt+O";

/** Open a page, or with none the one for what is in view. */
export function openNotes(id?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN, { detail: id }));
}

const here = (s: UiState): string => (s.activeSessionId && folderOf(s.folders, s.activeSessionId)?.id) || GENERAL;

export const NotesIcon = () => (
  <svg className="notes-icon" viewBox="0 0 14 14" aria-hidden>
    <path d="M3 1h8a1 1 0 0 1 1 1v7l-3.5 4H3a1 1 0 0 1-1-1V2a1 1 0 0 1 1-1Z" />
    <path className="lines" d="M4.5 4.2h5M4.5 6.6h5M4.5 9h2.5" />
  </svg>
);

/** In the top bar: the notes for what you are looking at. */
export function NotesButton() {
  const id = useStore(here);
  const name = useStore((s) => s.folders.folders.find((f) => f.id === id)?.name);
  const some = useStore((s) => !!s.notes[id]);
  return (
    <button className={"topbar-btn notes-btn" + (some ? " some" : "")} onClick={() => openNotes()} title={`your notes${name ? ` on ${name}` : ""} (${KEY})`}>
      <NotesIcon /> notes{name && <span className="on">{name}</span>}
    </button>
  );
}

/** Mounted once per window: the key, the modal, and the sending of anything left unsaved. */
export function NotesHost() {
  const [page, setPage] = useState<string | null>(null);
  const back = useRef<Element | null>(null);
  const connected = useStore((s) => s.connected);

  useEffect(() => {
    if (!connected) return;
    void loadNotes();
    saveAllNotes();
  }, [connected]);

  useEffect(() => {
    const open = (id?: string) => {
      void loadNotes();
      setPage((was) => {
        if (was === null) back.current = document.activeElement;
        return id ?? here(getState());
      });
    };
    const onOpen = (e: Event) => open((e as CustomEvent<string | undefined>).detail);
    const onKey = (e: KeyboardEvent) => {
      if (!isNotesKey(e)) return;
      e.preventDefault();
      if (e.repeat) return;
      if (document.querySelector(".notes-bg")) setPage(null);
      else open();
    };
    window.addEventListener(OPEN, onOpen);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pagehide", saveAllNotes);
    return () => {
      window.removeEventListener(OPEN, onOpen);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pagehide", saveAllNotes);
    };
  }, []);

  // Put away, the keyboard goes back where it was: the prompt you were writing.
  useEffect(() => {
    if (page !== null) return;
    saveAllNotes();
    if (back.current instanceof HTMLElement) back.current.focus();
    back.current = null;
  }, [page]);

  return page === null ? null : <NotesModal page={page} onPage={setPage} onClose={() => setPage(null)} />;
}

function NotesModal({ page, onPage, onClose }: { page: string; onPage: (id: string) => void; onClose: () => void }) {
  const { pages, stateOf } = useNotes();
  const [find, setFind] = useState("");
  const [old, setOld] = useState<{ day: string; text: string } | null>(null);
  const home = useStore(here);
  const folders = useStore((s) => s.folders);
  useEffect(() => setOld(null), [page]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      e.preventDefault();
      onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const open = pages?.find((p) => p.id === page);
  const nameOf = (id: string) => pages?.find((p) => p.id === id)?.name ?? (id === GENERAL ? "General" : folders.folders.find((f) => f.id === id)?.name ?? "notes");
  const go = (id: string) => {
    setFind("");
    onPage(id);
  };
  const hits = useMemo(() => {
    const want = find.trim().toLowerCase();
    if (!want) return [];
    return (pages ?? []).flatMap((p) => p.text.split("\n").filter((l) => l.toLowerCase().includes(want)).map((line) => ({ p, line })));
  }, [find, pages]);
  const save = stateOf(page);

  return (
    <div className="modal-bg notes-bg" onMouseDown={onClose}>
      <div className="modal notes" role="dialog" aria-label="notes" onMouseDown={(e) => e.stopPropagation()}>
        <div className="notes-head">
          {[...new Set([home, GENERAL, page])].map((id) => (
            <button key={id} className={"chip" + (id === page ? " sel" : "")} onClick={() => go(id)}>{nameOf(id)}</button>
          ))}
          <input className="picker-input" placeholder="search every page" spellCheck={false} value={find} onChange={(e) => setFind(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && hits[0]) go(hits[0].p.id); }} />
        </div>
        {find.trim() ? (
          <div className="list">
            {hits.slice(0, 200).map(({ p, line }, i) => (
              <div key={i} className={"row" + (i === 0 ? " sel" : "")} onClick={() => go(p.id)}><span>{line.trim()}</span><span className="path">{p.archived ? "archive: " : ""}{p.name}</span></div>
            ))}
            {!hits.length && <div className="notes-none">nothing in your notes says that</div>}
          </div>
        ) : old ? (
          <textarea className="notes-page" readOnly value={old.text} aria-label={`${nameOf(page)}, before ${old.day}`} />
        ) : open?.archived ? (
          <textarea className="notes-page" readOnly value={open.text} aria-label={`${open.name}, archived`} />
        ) : (
          <Page key={page} id={page} name={nameOf(page)} />
        )}
        <div className="foot hint">
          {old ? (
            <span>
              as it was before {old.day}'s first change{" "}
              <button onClick={() => { editNote(page, old.text); setOld(null); }}>bring this back</button> <button onClick={() => setOld(null)}>leave it</button>
            </span>
          ) : open?.archived ? (
            <span>kept from a folder you deleted; read only</span>
          ) : save.at === "conflict" ? (
            <span className="notes-warn">
              this page changed somewhere else{" "}
              <button onClick={() => settleNote(page, true)}>keep what is here</button> <button onClick={() => settleNote(page, false)} title={save.text}>take the other</button>
            </span>
          ) : save.at === "failed" ? (
            <span className="notes-warn">not saved: {save.why}</span>
          ) : save.at === "offline" ? (
            <span className="notes-warn">kept in this window until Henry is back</span>
          ) : (
            <span>{save.at === "saving" ? "saving…" : "saved"} · start a line with “! ” to pin it in the rail</span>
          )}
          <span>
            {!old && !!open?.days.length && <Earlier page={open} onPick={setOld} />}{" "}
            <button className="notes-done" onClick={onClose}>{matchMedia("(pointer: coarse)").matches ? "done" : `Esc or ${KEY}`}</button>
          </span>
        </div>
      </div>
    </div>
  );
}

function Earlier({ page, onPick }: { page: NotePage; onPick: (old: { day: string; text: string }) => void }) {
  const pick = async (day: string) => {
    const r = await fetch(`/api/notes/earlier?${new URLSearchParams({ id: page.id, day })}`).catch(() => undefined);
    if (r?.ok) onPick({ day, text: ((await r.json()) as { text: string }).text });
  };
  return (
    <select value="" aria-label="earlier copies" onChange={(e) => void pick(e.target.value)}>
      <option value="" disabled>earlier…</option>
      {page.days.map((d) => <option key={d} value={d}>{d}</option>)}
    </select>
  );
}

function Page({ id, name }: { id: string; name: string }) {
  const { textOf } = useNotes();
  const kept = textOf(id);
  const box = useRef<HTMLTextAreaElement>(null);
  // The box owns the text while you type; it is set only when the page turns out to say otherwise.
  useLayoutEffect(() => {
    const el = box.current!;
    el.focus();
    if (kept !== undefined && kept !== el.value && fresh(kept) !== el.value) el.value = fresh(kept);
    else if (kept !== undefined && el.value) return;
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, [kept]);
  return <textarea ref={box} className="notes-page" aria-label={`notes: ${name}`} placeholder="what you don't want to forget" onChange={(e) => editNote(id, e.target.value)} />;
}
