import { useEffect, useState } from "react";
import { HenryMark } from "./HenryMark";
import { ThemeMenu } from "./ThemeMenu";
import { RemotesMenu } from "./RemotesMenu";
import { PhoneMenu } from "./PhoneMenu";
import { PrsMenu } from "./PrsMenu";
import { Mobile } from "./mobile/Mobile";
import { Gate } from "./mobile/Gate";
import { useMobile } from "./mobile/useMobile";
import type { Access } from "./access";
import { FilePicker, onFinder, type FinderAsk } from "./FilePicker";
import { Search } from "./Search";
import { sendEsc, sendFind } from "./FileView";
import { openFiles } from "./FilesPane";
import { Layout } from "./Layout";
import { WindowBackdrop } from "./ContextSky";
import { Setup } from "./Setup";
import { onNotice } from "./notify";
import { onNoticeChime } from "./chime";
import { Settings } from "./Settings";
import { Keys } from "./Keys";
import { NotesButton, NotesHost } from "./Notes";
import { TopActivity } from "./TopActivity";
import { StatusBar } from "./StatusBar";
import { closePeek, getDockApi, isFilePanel, resetLayout, showSession, stageStep, startPopouts } from "./dock";
import { soloSessionId } from "./popout";
import { Solo } from "./Solo";
import { MOD, arrowMod, isMac, mod } from "./platform";
import { inShell, onMenu } from "./shell";
import { activeRowIndex, getState, railRows, setActive, subscribeNotices, unseenRows, useStore, type RailRow } from "./ws";

/**
 * One bundle, two shapes. A narrow touch screen gets the phone layout (mobile/Mobile.tsx);
 * everything else gets the dock. A phone that has not been granted access gets neither: the
 * daemon refuses its requests, and the gate says how to fix that.
 */
export function App({ access, onRetry }: { access: Access; onRetry: () => void }) {
  const mobile = useMobile();
  // Both shapes: a phone with a Henry tab open in the background is told the same way. A
  // session's own window leaves it to the main one, which knows every session.
  useEffect(() => (soloSessionId ? undefined : subscribeNotices((n) => (onNotice(n), onNoticeChime(n)))), []);
  if (!access.ok) return <Gate error={access.error} onRetry={onRetry} />;
  if (soloSessionId) return <Solo sessionId={soloSessionId} />;
  return mobile ? <MobileApp /> : <DesktopApp />;
}

function MobileApp() {
  const firstRun = useStore((s) => s.hydrated && s.firstRun);
  return firstRun ? <Setup /> : <><Mobile /><NotesHost /></>;
}

function DesktopApp() {
  const connected = useStore((s) => s.connected);
  const firstRun = useStore((s) => s.hydrated && s.firstRun);
  const [finder, setFinder] = useState<FinderAsk | null>(null);
  const [search, setSearch] = useState<{ text: string } | null>(null);
  const [settings, setSettings] = useState(false);
  const [keys, setKeys] = useState(false);

  useEffect(() => onMenu("reset-layout", resetLayout), []);
  useEffect(() => onFinder(setFinder), []);
  useEffect(startPopouts, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey) {
        // Modals close themselves on Esc; consume the key so it does not reach the
        // native window, where macOS reads an unhandled Esc as "exit full screen".
        if (document.querySelector(".modal-bg, .dm-bg, .pop-bg")) {
          e.preventDefault();
          return;
        }
        // Otherwise Esc is the editor's while it holds unsaved text or its find; then it closes
        // the peek's find bar if one is open, else the file peek in view.
        const p = getDockApi()?.activePanel;
        if (p && isFilePanel(p.id)) {
          e.preventDefault();
          if (sendEsc()) return;
          if (document.querySelector(".peek-find")) sendFind("close");
          else closePeek(p.id);
        }
        return;
      }
      // macOS: ⌘ (or Ctrl) plus a key. Elsewhere the Windows key is the OS's, so Ctrl takes the
      // letters and digits and Alt takes the arrows (Ctrl+arrows are the terminal's).
      if (isMac ? !(e.metaKey || e.ctrlKey) || e.altKey : !(e.ctrlKey || e.altKey) || e.metaKey) return;
      // ⌘/ (Ctrl+/ off macOS) lists the shortcuts.
      if (mod(e) && !e.altKey && !e.shiftKey && e.key === "/") {
        e.preventDefault();
        setKeys((v) => !v);
        return;
      }
      // ⌘, (Ctrl+, off macOS) opens settings, the way every other app does.
      if (mod(e) && !e.altKey && !e.shiftKey && e.key === ",") {
        e.preventDefault();
        setSettings((v) => !v);
        return;
      }
      // Ctrl+Shift+R resets the layout in the Windows shell, which has no menu to own it
      // (a browser tab keeps it for hard reload; macOS gets ⌘⇧R from the menu).
      if (inShell && !isMac && e.ctrlKey && e.shiftKey && !e.altKey && (e.key === "r" || e.key === "R")) {
        e.preventDefault();
        resetLayout();
        return;
      }
      // ⌘K finds a file to peek at. ⌃K too, except in the terminal where it is kill-line.
      if ((e.key === "k" || e.key === "K") && !e.shiftKey && !e.altKey && (e.metaKey || !(e.target as HTMLElement | null)?.closest?.(".xterm"))) {
        e.preventDefault();
        setFinder((v) => (v ? null : {}));
        return;
      }
      // ⌘F stays contextual: over a file peek in view it finds within that file; anywhere else
      // it opens the files tree and puts the keyboard in its filter. ⌘⇧F is the search window
      // over every repo regardless, seeded from the peek's find bar when one is open, so
      // "this word, but everywhere" is still one key. ⌃F too, outside the terminal where it is
      // forward-char; off macOS that leaves the terminal with no way in, so Alt+F stands in there
      // the way Alt+N does for a new session. Chrome lets a page take ⌘F and Alt+F, unlike ⌘N.
      const inTerminal = !!(e.target as HTMLElement | null)?.closest?.(".xterm");
      if ((e.key === "f" || e.key === "F") && (isMac ? !e.altKey && (e.metaKey || !inTerminal) : e.altKey ? !e.ctrlKey : !inTerminal)) {
        e.preventDefault();
        if (e.shiftKey) {
          const text = document.querySelector<HTMLInputElement>(".peek-find input, .cm-search input[name=search]")?.value ?? "";
          setSearch((v) => (v && !text ? null : { text }));
          return;
        }
        const p = getDockApi()?.activePanel;
        if (p && isFilePanel(p.id) && !document.querySelector(".modal-bg")) sendFind("open");
        else openFiles();
        return;
      }
      // Cmd+←/→ (Alt+←/→ off macOS) walk the stage: the session, then its peeks.
      if (arrowMod(e) && !e.ctrlKey && (e.key === "ArrowLeft" || e.key === "ArrowRight")) {
        e.preventDefault();
        stageStep(e.key === "ArrowLeft" ? -1 : 1);
        return;
      }
      const rows = railRows();
      let r: RailRow | undefined;
      // ⌘J (Alt+J off macOS, where Ctrl+J is the terminal's newline and Chrome's downloads):
      // the session that has waited longest since finishing unseen, other than the one in view.
      if (e.code === "KeyJ" && !e.shiftKey && (isMac ? e.metaKey && !e.ctrlKey && !e.altKey : e.altKey && !e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        r = unseenRows().find((x) => x.session.id !== getState().activeSessionId);
      }
      // Cmd+N is reserved by Chrome on macOS (browser tab switch); Ctrl+N works there. Both are bound.
      else if ((e.metaKey || e.ctrlKey) && /^[1-9]$/.test(e.key)) r = rows[Number(e.key) - 1];
      // Cmd+↑/↓ (Alt+↑/↓ off macOS) step through the rail's rows, wrapping, from the row you are
      // on (a session listed under several repos is several rows). Ctrl+↑/↓ stay with the terminal.
      else if (arrowMod(e) && (e.key === "ArrowUp" || e.key === "ArrowDown") && rows.length) {
        const i = activeRowIndex();
        r = rows[(i + (e.key === "ArrowUp" ? -1 : 1) + rows.length) % rows.length];
      }
      if (!r) return;
      e.preventDefault();
      setActive(r.session.id, r.group);
      showSession(r.session.id);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <div className="app">
      <WindowBackdrop />
      <div className="topbar">
        <HenryMark />
        <span className="brand">henry</span>
        <span className={"conn" + (connected ? " on" : "")} title={connected ? "connected" : "reconnecting"}>●</span>
        <TopActivity />
        <span style={{ flex: 1 }} />
        <NotesButton />
        <span style={{ flex: 1 }} />
        <button className="topbar-btn" onClick={() => setSearch({ text: "" })} title={`search every repo's files (${isMac ? "⌘⇧F" : "Ctrl+Shift+F"})`}>search</button>
        <PrsMenu />
        <RemotesMenu />
        <PhoneMenu />
        <ThemeMenu />
        <button className="topbar-btn" onClick={() => setSettings(true)} title={`settings (${MOD},)`}>settings</button>
        <button className="topbar-btn" onClick={() => setKeys(true)} title={`keyboard shortcuts (${MOD}/)`}>keys</button>
        <button className="topbar-btn" onClick={resetLayout} title="back to rail | terminals | tools">reset layout</button>
      </div>
      <Layout />
      <StatusBar />
      {finder && <FilePicker {...finder} onClose={() => setFinder(null)} />}
      {search && <Search text={search.text} onClose={() => setSearch(null)} />}
      <NotesHost />
      {keys && <Keys onClose={() => setKeys(false)} />}
      {/* First run owns the screen until a repos root is set; after that everything is in Settings. */}
      {firstRun ? <Setup /> : settings && <Settings onClose={() => setSettings(false)} />}
    </div>
  );
}
