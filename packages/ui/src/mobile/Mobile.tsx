// Henry on a phone: one session filling the screen, everything else behind a menu.
//
// The desktop layout is a Dockview grid — a rail on the left, tools on the right, panels the
// user drags around. None of that survives a 390-pixel screen, and a phone is not where you
// arrange a workspace anyway. So the phone keeps the one thing you came for, the terminal, and
// puts the two rails behind buttons: ☰ opens the session rail as a drawer, ⋮ opens the tool
// panels as a sheet. The terminal is a screen you read (zoom it out until the columns fit) and
// the composer under it is what you type or talk at.
import { useEffect, useState } from "react";
import { isClaudeSession, type Session } from "@henry/shared";
import { LeftPane } from "../Rail";
import { TerminalView } from "../Terminal";
import { ContextSky } from "../ContextSky";
import { setPeekSink } from "../dock";
import { FilesPane } from "../FilesPane";
import { FileView } from "../FileView";
import { NotifyToggle } from "../NotifyToggle";
import { ThemeRows } from "../ThemeMenu";
import { BoundFlags, BoundHistory, BoundNotes, BoundUsage, useSessionFlags } from "../panels/bound";
import { useAskTitle } from "../title";
import { answerAttention, useStore } from "../ws";
import { Composer } from "./Composer";
import { useFontSize, useViewportHeight } from "./useMobile";

const TABS = [
  { id: "files", title: "files", body: FilesPane },
  // On a phone the terminal is a porthole; the conversation is much easier to read here.
  { id: "history", title: "history", body: BoundHistory },
  { id: "flags", title: "flags", body: BoundFlags },
  { id: "notes", title: "needs you", body: BoundNotes },
  { id: "usage", title: "usage", body: BoundUsage },
  // Settings is a modal on a desk; here it is the last tab, so it opens where the sheet is.
  { id: "settings", title: "⚙", body: MobileSettings },
] as const;

type TabId = (typeof TABS)[number]["id"];

export function Mobile() {
  const sessions = useStore((s) => s.sessions);
  const activeId = useStore((s) => s.activeSessionId);
  const connected = useStore((s) => s.connected);
  const hydrated = useStore((s) => s.hydrated);
  const attention = useStore((s) => s.attention);
  const [drawer, setDrawer] = useState(false);
  const [tab, setTab] = useState<TabId | null>(null);
  // A file peek. There is no dock to open it in, so it is a sheet over whatever asked for it:
  // closing one tapped in the files sheet lands back in the tree, one tapped in the terminal
  // lands back on the session.
  const [peek, setPeek] = useState<{ path: string; line?: number; at?: string | null } | null>(null);
  useEffect(() => setPeekSink(setPeek), []);
  const { fontSize, zoom } = useFontSize();
  const { unread } = useSessionFlags();
  useViewportHeight();
  useAskTitle();
  // The page itself never moves on a phone: a drag that starts between two buttons would
  // otherwise bounce the whole app, and the browser would claim the touch from the button.
  useEffect(() => {
    document.documentElement.classList.add("m-lock");
    return () => document.documentElement.classList.remove("m-lock");
  }, []);

  const session = sessions.find((s) => s.id === activeId);
  // Off the subscribed list, not asksFor's module-level default, so a new ask redraws the bar.
  const asks = session ? attention.filter((a) => a.sessionId === session.id) : [];
  // Picking a session in the drawer is the whole reason the drawer is open.
  useEffect(() => setDrawer(false), [activeId]);
  // With nothing to show, the rail is the screen rather than an empty stage behind a button.
  // Only once the first snapshot has landed: every window starts with an empty session list.
  useEffect(() => {
    if (hydrated && !sessions.length) setDrawer(true);
  }, [hydrated, sessions.length]);

  const waiting = sessions.filter((s) => s.status === "running" && (s.activity === "needsInput" || s.activity === "waiting")).length;

  return (
    <div className="m-app">
      <header className="m-top">
        <button className="m-icon" onClick={() => setDrawer(true)} title="sessions" aria-label="sessions">
          ☰{waiting > 0 && <span className="m-badge">{waiting}</span>}
        </button>
        <div className="m-title">
          <span className={"m-dot" + (connected ? "" : " off") + (session?.activity ? " act-" + session.activity : "")} />
          <span className="m-name">{session?.title ?? (sessions.length ? "pick a session" : "no sessions")}</span>
        </div>
        <button className="m-icon" onClick={() => zoom(-1)} title="smaller text, more columns" aria-label="zoom out">−</button>
        <span className="m-zoom" title="terminal text size">{fontSize}</span>
        <button className="m-icon" onClick={() => zoom(1)} title="bigger text, fewer columns" aria-label="zoom in">+</button>
        <button className="m-icon" onClick={() => setTab((t) => (t ? null : "files"))} title="files, history, flags, notes, usage, settings" aria-label="panels">
          ⋮{unread > 0 && <span className="m-badge alarm">{unread}</span>}
        </button>
      </header>

      {asks.length > 0 && (
        // The loudest thing Henry says, and on a phone it is the reason you picked it up.
        <button className="m-ask" onClick={() => answerAttention(asks.map((a) => a.id))}
          title="tap to tell the session you have seen it">
          ❗ {asks[0]!.message}
        </button>
      )}

      <main className="m-stage">
        {session ? (
          <>
            <ContextSky sessionId={session.id} place="always" />
            <TerminalView key={session.id} sessionId={session.id} visible={!drawer && !tab && !peek} focused={false} fontSize={fontSize} />
          </>
        ) : (
          <div className="empty">{sessions.length ? "pick a session from ☰" : "no sessions — open ☰ and start one"}</div>
        )}
      </main>

      {session && session.status === "running" ? (
        <Composer session={session} />
      ) : session ? (
        <div className="m-composer"><div className="m-note">this session has exited</div></div>
      ) : null}

      {drawer && (
        <>
          <div className="m-scrim" onClick={() => setDrawer(false)} />
          <div className="m-drawer">
            <div className="m-sheet-top">
              <span className="dim">sessions</span>
              <button className="m-icon" onClick={() => setDrawer(false)} aria-label="close">×</button>
            </div>
            <LeftPane />
          </div>
        </>
      )}

      {tab && <PanelSheet tab={tab} setTab={setTab} onClose={() => setTab(null)} session={session} />}

      {peek && (
        <div className="m-peek">
          <FileView key={peek.path} path={peek.path} line={peek.line} machine={peek.at} active />
        </div>
      )}
    </div>
  );
}

/** What the desk keeps in the topbar and Settings: notifications, and the theme — outdoors the
 * shade row is the one you came for. The daemon's settings stay on the desk. */
function MobileSettings() {
  return (
    <div className="m-settings">
      <h4>notifications</h4>
      <NotifyToggle id="notify-phone" />
      <h4>theme</h4>
      <div className="m-theme"><ThemeRows /></div>
    </div>
  );
}

function PanelSheet({ tab, setTab, onClose, session }: { tab: TabId; setTab: (t: TabId) => void; onClose: () => void; session?: Session }) {
  const Body = TABS.find((t) => t.id === tab)!.body;
  return (
    <>
      <div className="m-scrim" onClick={onClose} />
      <div className="m-sheet">
        <div className="m-sheet-top">
          <span className="dim">{session ? `${isClaudeSession(session) ? "✦" : "$"} ${session.title}` : "no session"}</span>
          <button className="m-icon" onClick={onClose} aria-label="close">×</button>
        </div>
        <div className="m-tabs">
          {TABS.map((t) => (
            <button key={t.id} className={"m-tab" + (t.id === tab ? " on" : "")} onClick={() => setTab(t.id)}>
              {t.title}
            </button>
          ))}
        </div>
        <div className="m-sheet-body">
          <Body />
        </div>
      </div>
    </>
  );
}
