// Your notes, over whatever you were doing: ⌘O, type, Esc. One page per folder and a general one;
// it opens on the folder of the session in view, with the cursor on a fresh last line.
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import { folderOf, GENERAL, type NotePage } from "@henry/shared";
import { editNote, fresh, loadNotes, restoreNote, saveAllNotes, settleNote, syncNotes, useNotes, useStuckNote } from "./noteStore";
import { CLOSE_NOTES, notesOpen, OPEN_NOTES } from "./notesKeys";
import { isMac } from "./platform";
import { onMenu } from "./shell";
import { getState, useStore, type UiState } from "./ws";

const KEY = isMac ? "⌘O" : "Alt+O";

/** Open a page, or with none the one for what is in view. */
export function openNotes(id?: string): void {
  window.dispatchEvent(new CustomEvent(OPEN_NOTES, { detail: id }));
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
  const stuck = useStuckNote();
  return (
    <button className={"topbar-btn notes-btn" + (some ? " some" : "") + (stuck ? " stuck" : "")} onClick={() => openNotes(stuck)}
      title={stuck ? "something you wrote is not saved yet: click to see" : `your notes${name ? ` on ${name}` : ""} (${KEY})`}>
      <NotesIcon /> {stuck ? "not saved" : "notes"}{name && <span className="on">{name}</span>}
    </button>
  );
}

/** Mounted once per window: the key, the modal, and the sending of anything left unsaved. */
export function NotesHost() {
  const [page, setPage] = useState<string | null>(null);
  const back = useRef<Element | null>(null);
  const connected = useStore((s) => s.connected);
  const gone = useStore((s) => s.hydrated && page !== null && page !== GENERAL && !page.startsWith("archive/") && !s.folders.folders.some((f) => f.id === page));

  useEffect(() => {
    if (connected) void syncNotes();
  }, [connected]);
  useEffect(() => {
    if (gone) setPage(GENERAL);
  }, [gone]);

  useEffect(() => {
    const open = (id?: string) => {
      void loadNotes();
      if (!notesOpen()) back.current = document.activeElement;
      // At once, not at React's next turn: the very next key is meant for the page, and iOS raises
      // its keyboard only for a box focused within the tap.
      flushSync(() => setPage(id ?? here(getState())));
    };
    const onOpen = (e: Event) => open((e as CustomEvent<string | null>).detail ?? undefined);
    const close = () => flushSync(() => setPage(null));
    window.addEventListener(OPEN_NOTES, onOpen);
    window.addEventListener(CLOSE_NOTES, close);
    window.addEventListener("pagehide", saveAllNotes);
    const reread = () => void loadNotes();
    window.addEventListener("henry:notes-changed", reread);
    // The native menu's own key opens the session picker, which would be behind the notes.
    const offMenu = onMenu("new-session", close);
    return () => {
      window.removeEventListener(OPEN_NOTES, onOpen);
      window.removeEventListener(CLOSE_NOTES, close);
      window.removeEventListener("pagehide", saveAllNotes);
      window.removeEventListener("henry:notes-changed", reread);
      offMenu();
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
  const [picked, setOld] = useState<Old | null>(null);
  // A copy that arrived after you moved to another page is not that page's.
  const old = picked?.id === page ? picked : null;
  const box = useRef<HTMLTextAreaElement>(null);
  const home = useStore(here);
  const folders = useStore((s) => s.folders);
  useEffect(() => setOld(null), [page]);

  const open = pages?.find((p) => p.id === page);
  const nameOf = (id: string) => pages?.find((p) => p.id === id)?.name ?? (id === GENERAL ? "General" : folders.folders.find((f) => f.id === id)?.name ?? "notes");
  const go = (id: string) => {
    setFind("");
    onPage(id);
    if (id === page) box.current?.focus();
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
        {!!find.trim() && (
          <div className="list">
            {hits.slice(0, 200).map(({ p, line }, i) => (
              <div key={i} className={"row" + (i === 0 ? " sel" : "")} onClick={() => go(p.id)}><span>{line.trim()}</span><span className="path">{p.archived ? "archive: " : ""}{p.name}</span></div>
            ))}
            {!hits.length && <div className="notes-none">nothing in your notes says that</div>}
          </div>
        )}
        {/* Out of sight under a search rather than gone, so that clearing the search leaves the keyboard there. */}
        <div className="notes-body" style={find.trim() ? { display: "none" } : undefined}>
          {old ? (
            <textarea className="notes-page" readOnly value={old.text} aria-label={`${nameOf(page)}, ${when(old.day)}`} />
          ) : open?.archived ? (
            <textarea className="notes-page" readOnly value={open.text} aria-label={`${open.name}, archived`} />
          ) : (
            <Page key={page} id={page} name={nameOf(page)} box={box} />
          )}
        </div>
        <div className="foot hint">
          {old ? (
            <span>
              as it was {when(old.day)}{" "}
              <button onClick={() => { void restoreNote(page, old.text); setOld(null); }}>bring this back</button> <button onClick={() => setOld(null)}>leave it</button>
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

interface Old {
  id: string;
  day: string;
  text: string;
}

/** A copy's name: a day, before its first change, or the moment its text was replaced whole. */
const when = (copy: string): string => (copy.length > 10 ? `on ${copy.slice(0, 10)} at ${copy.slice(11, 13)}:${copy.slice(13, 15)}` : `before ${copy}`);

function Earlier({ page, onPick }: { page: NotePage; onPick: (old: Old) => void }) {
  const pick = async (day: string) => {
    const r = await fetch(`/api/notes/earlier?${new URLSearchParams({ id: page.id, day })}`).catch(() => undefined);
    if (r?.ok) onPick({ id: page.id, day, text: ((await r.json()) as { text: string }).text });
  };
  return (
    <select value="" aria-label="earlier copies" onChange={(e) => void pick(e.target.value)}>
      <option value="" disabled>earlier…</option>
      {page.days.map((d) => <option key={d} value={d}>{when(d)}</option>)}
    </select>
  );
}

function Page({ id, name, box }: { id: string; name: string; box: RefObject<HTMLTextAreaElement> }) {
  const { textOf } = useNotes();
  const kept = textOf(id);
  useLayoutEffect(() => box.current!.focus(), []);
  // The box owns the text while you type; it is set only when the page turns out to say otherwise.
  useLayoutEffect(() => {
    const el = box.current!;
    if (kept === undefined || kept === el.value || fresh(kept) === el.value) return;
    el.value = el.value ? kept : fresh(kept); // mid-sentence, no line break of ours
    el.setSelectionRange(el.value.length, el.value.length);
    el.scrollTop = el.scrollHeight;
  }, [kept]);
  return <textarea ref={box} className="notes-page" aria-label={`notes: ${name}`} placeholder="what you don't want to forget" onChange={(e) => editNote(id, e.target.value)} />;
}
