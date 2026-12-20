import { useEffect, useState, type CSSProperties } from "react";
import { GENERAL, folderOf, folderPath, isClaudeSession, type Folder, type Session, type SessionActivity, type Topic } from "@henry/shared";
import { useRang } from "./chime";
import { ContextMenu } from "./ContextMenu";
import { FolderChoices, FolderHead, FolderMenu, MenuSection, useRailDrag, Pins } from "./RailFolders";
import { RepoPicker } from "./RepoPicker";
import { NewTopic, TopicModal } from "./TopicModal";
import { MOD, baseName, isMac } from "./platform";
import { inShell, onMenu } from "./shell";
import { hueText, nameHue } from "./theme";
import { popOutSession, showSession } from "./dock";
import { isPoppedOut, usePoppedOut } from "./popout";
import { markUnread } from "./seen";
import { activeRowIndex, answerAttention, answerSuggestion, busy, canFork, canResume, closedCount, createFolder, duplicateSession, fileSession, forkSession, hiddenCount, hideSessions, inactiveCount, isUnseen, joinTopic, killSession, markSeen, railGroups, railRows, remindSession, restartSession, resumeSession, setActive, setGroupBy, showAllSessions, terminalHere, toggleHideInactive, toggleMachine, toggleShowClosed, updateFolder, useStore, type GroupBy } from "./ws";

const base = baseName;

/** Clawd in twelve pixels: body, two eyes, two legs. Solid while running, an outline once exited,
 * eyes shut while asleep. */
function ClaudeMark({ on, activity, asleep }: { on: boolean; activity?: SessionActivity; asleep?: boolean }) {
  const eye = asleep ? { y: "5", height: "0.8" } : { y: "3.8", height: "2.4" };
  return (
    <svg className={"mark claude" + (on ? " on" : "") + (asleep ? " asleep" : activity ? " act-" + activity : "")} viewBox="0 0 12 12" width="14" height="14" aria-hidden>
      <rect className="body" x="1.5" y="1.5" width="9" height="7" rx="1.2" />
      <rect className="leg" x="2.5" y="8.5" width="2" height="2.5" />
      <rect className="leg" x="7.5" y="8.5" width="2" height="2.5" />
      <rect className="eye" x="4" width="1.2" {...eye} />
      <rect className="eye" x="6.8" width="1.2" {...eye} />
    </svg>
  );
}

function ShellMark({ on }: { on: boolean }) {
  return <span className={"mark shell" + (on ? " on" : "")} aria-hidden>&gt;_</span>;
}

const ACTIVITY_TEXT: Record<SessionActivity, string> = {
  working: "working",
  needsInput: "needs your answer",
  background: "waiting on its background work",
  waiting: "waiting for you",
  idle: "idle",
};

/** Prompt sparkline drawn across the whole row's background: 4 h in 15-minute bars, one
 * series, so it is faint ink under the text with the current bucket in the accent. Bar
 * height is sqrt(count) so one burst does not flatten the rest of the strip. */
const SPARK_BUCKETS = 16;
const SPARK_BUCKET_MS = 15 * 60_000;
const SPARK_FULL = 6;
const SPARK_H = 10;

export function bucketPrompts(prompts: number[] | undefined, now: number): number[] {
  const counts = new Array<number>(SPARK_BUCKETS).fill(0);
  const start = now - SPARK_BUCKETS * SPARK_BUCKET_MS;
  for (const t of prompts ?? []) {
    if (t < start || t > now) continue;
    counts[Math.min(SPARK_BUCKETS - 1, Math.floor((t - start) / SPARK_BUCKET_MS))]!++;
  }
  return counts;
}

function Spark({ prompts, now }: { prompts: number[] | undefined; now: number }) {
  const counts = bucketPrompts(prompts, now);
  if (!counts.some(Boolean)) return null;
  // Unit-per-bucket viewBox stretched to the row (preserveAspectRatio none), so the strip
  // fills whatever width the rail has; a 0.15 unit gap keeps adjacent bars apart.
  return (
    <svg className="spark" viewBox={`0 0 ${SPARK_BUCKETS} ${SPARK_H}`} preserveAspectRatio="none" aria-hidden>
      {counts.map((n, i) => {
        if (!n) return null;
        // Anchored to the row's midline, growing both ways, so the strip reads as a symmetric pulse.
        const h = Math.max(1, SPARK_H * Math.min(1, Math.sqrt(n / SPARK_FULL)));
        return <rect key={i} className={i === SPARK_BUCKETS - 1 ? "bar now" : "bar"} x={i + 0.075} y={(SPARK_H - h) / 2} width={0.85} height={h} />;
      })}
    </svg>
  );
}

/** When you were last with the session: typed into it, or had it in view. */
const lastWith = (s: Session): number | undefined => Math.max(s.lastInputAt ?? 0, s.lastSeenAt ?? 0) || undefined;

/** How long you have left a session waiting on you, in three steps (1 h, 3 h, 8 h) so the row
 * fades instead of the label just growing. Looking counts as much as typing: the sessions you
 * have been with this past hour are your working set, answered or not, and stay bright. */
function neglect(s: Session, now: number): 0 | 1 | 2 | 3 {
  // Unseen work stays bright: fading is for what you have seen and left, not what you missed.
  if (s.status !== "running" || !s.activity || busy(s) || isUnseen(s)) return 0;
  const since = now - (lastWith(s) ?? s.activitySince ?? now);
  return since >= 8 * 60 * 60_000 ? 3 : since >= 3 * 60 * 60_000 ? 2 : since >= 60 * 60_000 ? 1 : 0;
}

/** How long an ask has left before Henry drops it. */
function until(deadline: number, now: number): string {
  const m = Math.round((deadline - now) / 60000);
  return m < 1 ? "going now" : m < 60 ? `${m}m left` : `${Math.floor(m / 60)}h left`;
}

/** Compact time in state. Blank under a minute: a row that changes every second is noise. */
function since(ts: number | undefined, now: number): string {
  if (!ts) return "";
  const m = Math.floor((now - ts) / 60000);
  if (m < 1) return "";
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h`;
}

/** A reminder's time: the clock today, the weekday and clock after that. */
function clock(ts: number, now: number): string {
  const d = new Date(ts);
  const t = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === new Date(now).toDateString() ? t : `${d.toLocaleDateString([], { weekday: "short" })} ${t}`;
}

/** The right-click menu's reminder choices, as a time from now. */
const REMIND: [label: string, at: (now: number) => number][] = [
  ["in 15 minutes", (now) => now + 15 * 60_000],
  ["in 1 hour", (now) => now + 60 * 60_000],
  ["in 3 hours", (now) => now + 3 * 60 * 60_000],
  ["tomorrow at 9:00", (now) => {
    const d = new Date(now);
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
    return d.getTime();
  }],
];

/** Re-render slowly so the "4m" labels age; activity itself arrives over the WS. */
function useNow(everyMs: number): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(t);
  }, [everyMs]);
  return now;
}

const FORK_KEY = isMac ? "⌘⇧D" : "Alt+Shift+D";

/** A coordinator's row reads as its topic's: Claude Code retitles the terminal as it likes. */
function rowTitle(s: Session, topics: Topic[], underTopic: boolean): string {
  if (!s.coordinator) return s.title;
  if (underTopic) return "coordinator";
  return `${topics.find((t) => t.id === s.topicId)?.name ?? "topic"} coordinator`;
}

/** Bring an exited session back and show it. */
function resume(s: Session): void {
  resumeSession(s);
  if (!s.peer) showSession(s.id);
}

/** A rail row's right-click menu: what you do to the session first, then where it is kept, then
 * what you do to its Claude. Lists stay shut until asked for. */
function RowMenu({ x, y, session, now, onClose, onNewTopic, onNewFolder }: { x: number; y: number; session: Session; now: number; onClose: () => void; onNewTopic: (sessionId: string) => void; onNewFolder: (sessionId: string) => void }) {
  // The row's session as the store has it now, not as it was when the menu opened.
  const s = useStore((st) => st.sessions.find((v) => v.id === session.id)) ?? session;
  // A session joins a topic on its own machine, or on a machine this window's is linked with both
  // ways when one of the two is this one: that is what the topic's coordinator needs to reach it.
  // A coordinator stays with the topic it keeps.
  const all = useStore((st) => st.topics);
  const peers = useStore((st) => st.peers);
  const host = useStore((st) => st.host);
  const twoWay = (name: string) => peers.some((p) => p.name === name && p.link === "connected" && p.inbound);
  const topics = all.filter((t) => t.peer === s.peer || ((!s.peer || !t.peer) && twoWay((s.peer ?? t.peer)!)));
  const current = all.find((t) => t.id === s.topicId);
  const away = (t: Topic) => (t.peer === s.peer ? "" : ` on ${t.peer ?? host ?? "this machine"}`);
  const canTopic = !s.coordinator;
  const folder = useStore((st) => folderOf(st.folders, s.id));
  const on = s.status === "running";
  const act = (fn: () => void) => () => {
    fn();
    onClose();
  };
  const keptIn = (
    <MenuSection label={folder ? "move to folder" : "put in folder"} value={folder?.name}>
      <FolderChoices current={folder?.id} onPick={(id) => { fileSession(s.id, id); onClose(); }} />
      <button onClick={act(() => onNewFolder(s.id))}>new folder…</button>
      {folder && <button onClick={act(() => fileSession(s.id, null))}>take out of “{folder.name}”</button>}
    </MenuSection>
  );
  if (!on) {
    return (
      <ContextMenu x={x} y={y} className="rail-menu" onClose={onClose}>
        {canResume(s) && <button onClick={act(() => resume(s))}>{s.claudeSessionId ? "resume" : "start again"}</button>}
        {keptIn}
        <div className="menu-sep" />
        <button onClick={act(() => killSession(s.id))}>remove from the rail</button>
      </ContextMenu>
    );
  }
  return (
    <ContextMenu x={x} y={y} className="rail-menu" onClose={onClose}>
      {isUnseen(s)
        ? <button onClick={act(() => markSeen(s.id, true))}>mark as read</button>
        : <button onClick={act(() => markUnread(s.id))}>mark as unread</button>}
      <button onClick={act(() => popOutSession(s.id))}>{isPoppedOut(s.id) ? "bring its window forward" : "open in its own window"}</button>
      <MenuSection label="remind me" value={s.remindAt !== undefined ? clock(s.remindAt, now) : undefined}>
        {REMIND.map(([label, at]) => (
          <button key={label} onClick={act(() => remindSession(s.id, at(Date.now())))} title="it leaves the unread pile now and comes back, with a notification, then">
            {label}
          </button>
        ))}
        {s.remindAt !== undefined && <button onClick={act(() => remindSession(s.id, null))}>cancel the reminder</button>}
      </MenuSection>
      <div className="menu-sep" />
      {keptIn}
      {canTopic && (
        <MenuSection label="topic" value={current?.name ?? "none"}>
          {topics.filter((t) => t.id !== s.topicId).map((t) => (
            <button key={t.id} onClick={act(() => joinTopic(s.id, t.id))} title={t.brief || "no brief yet"}>
              {t.name}{away(t)}
            </button>
          ))}
          {current && <button onClick={act(() => joinTopic(s.id, null))}>take out of “{current.name}”{away(current)}</button>}
          <button onClick={act(() => onNewTopic(s.id))}>new topic…</button>
        </MenuSection>
      )}
      {canFork(s) && (
        <>
          <div className="menu-sep" />
          <button onClick={act(() => forkSession(s))} title="a new tab that starts from a copy of this conversation; this one carries on untouched">
            fork into a new tab <span className="files-menu-key">{FORK_KEY}</span>
          </button>
          <button onClick={act(() => restartSession(s.id))} title="end its Claude and start it again on the same conversation, here and in the same mode, so it picks up new tools, settings and CLAUDE.md; a turn in progress is cut off">
            restart Claude
          </button>
        </>
      )}
    </ContextMenu>
  );
}

const GROUP_LABEL: Record<GroupBy, string> = {
  none: "no grouping",
  folder: "by folder",
  cwd: "by directory",
  repos: "by repo",
  attention: "by attention",
  topic: "by topic",
};

/**
 * The left pane: the session list, and the window-wide session bindings. ⌘N, ⌘D and ⌃` live
 * here rather than in `Rail` so they are one mount, not one per render of the list.
 */
export function LeftPane() {
  const [picker, setPicker] = useState(false);
  // From a folder's menu: where a new session in it runs, or the directory it is to remember.
  const [folderPick, setFolderPick] = useState<{ folder: Folder; remember: boolean } | null>(null);

  // In the macOS shell the File menu owns ⌘N / ⌘D and calls us through onMenu; the Windows shell
  // has no menu, so Ctrl+N lands here like in a tab (WebView2 reserves nothing). In a browser tab
  // Chrome keeps ⌘N for itself (new window) and never delivers it, so ⌃N is the one that fires.
  // ⌘D (bookmark) is overridable, so it works in both. ⌃D is EOF in the terminal: never bound.
  // Off macOS Chrome reserves Ctrl+N too, so Alt+N opens the picker there, and Ctrl+Shift+D duplicates.
  // Fork is ⌘⇧D on macOS; off it Ctrl+Shift+D is taken, so Alt+Shift+D.
  // ⌘` is the macOS window-cycling chord: the shell's menu item claims it, but a browser tab never
  // sees it, so ⌃` stands in there. Off macOS nothing reserves Ctrl+`, and the terminal makes no
  // control character out of it, so it is bound everywhere.
  useEffect(() => onMenu("new-session", () => setPicker(true)), []);
  useEffect(() => onMenu("duplicate-session", duplicateSession), []);
  useEffect(() => onMenu("new-terminal", terminalHere), []);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const n = e.key === "n" || e.key === "N";
      const d = e.key === "d" || e.key === "D";
      const tick = e.code === "Backquote" || e.key === "`";
      if (n && !e.shiftKey && ((e.metaKey || e.ctrlKey) && !e.altKey || (!isMac && e.altKey && !e.ctrlKey && !e.metaKey))) {
        e.preventDefault();
        setPicker(true);
      } else if (d && !e.altKey && (isMac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey)) {
        e.preventDefault();
        duplicateSession();
      } else if (d && e.shiftKey && !e.ctrlKey && (isMac ? e.metaKey && !e.altKey : e.altKey && !e.metaKey)) {
        e.preventDefault();
        forkSession();
      } else if (tick && !e.altKey && !e.shiftKey && (isMac ? e.metaKey !== e.ctrlKey : e.ctrlKey && !e.metaKey)) {
        e.preventDefault();
        terminalHere();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  return (
    <>
      <Rail onNew={() => setPicker(true)} onFolderPick={(folder, remember) => setFolderPick({ folder, remember })} />
      {picker && <RepoPicker onClose={() => setPicker(false)} />}
      {folderPick && (
        <RepoPicker folder={folderPick.folder} onClose={() => setFolderPick(null)}
          onChoose={folderPick.remember ? (cwd, peer) => updateFolder(folderPick.folder.id, { cwd, peer }) : undefined} />
      )}
    </>
  );
}

function Rail({ onNew, onFolderPick }: { onNew: () => void; onFolderPick: (folder: Folder, remember: boolean) => void }) {
  const rows = useStore(railRows);
  const here = useStore(activeRowIndex);
  const groups = useStore(railGroups);
  const groupBy = useStore((s) => s.groupBy);
  const rang = useRang();
  const host = useStore((s) => s.host);
  const sessions = useStore((s) => s.sessions);
  const showClosed = useStore((s) => s.showClosed);
  const hidden = useStore(hiddenCount);
  const hideInactive = useStore((s) => s.hideInactive);
  const inactive = useStore(inactiveCount);
  const active = useStore((s) => s.activeSessionId);
  const talkingTo = useStore((s) => s.talkSessionId);
  const flags = useStore((s) => s.flags);
  const attention = useStore((s) => s.attention);
  const topics = useStore((s) => s.topics);
  const now = useNow(15000);
  const [menu, setMenu] = useState<{ x: number; y: number; session: Session } | null>(null);
  const [topicOpen, setTopicOpen] = useState<string | null>(null);
  const [newTopic, setNewTopic] = useState<{ sessionId?: string } | null>(null);
  const tree = useStore((s) => s.folders);
  const byFolder = groupBy === "folder";
  const [folderMenu, setFolderMenu] = useState<{ x: number; y: number; id: string } | null>(null);
  const [paneMenu, setPaneMenu] = useState<{ x: number; y: number } | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const menuFolder = folderMenu && tree.folders.find((f) => f.id === folderMenu.id);
  const drag = useRailDrag(byFolder && !renaming);
  // Not a native <select>: WebView2 on Windows places that popup off the bottom of the screen.
  const [groupMenu, setGroupMenu] = useState<{ left: number; bottom: number } | null>(null);
  const suggested = (id: string) => topics.flatMap((t) => t.suggestions.filter((x) => x.sessionId === id).map((x) => ({ topic: t, reason: x.reason })));
  const out = usePoppedOut();

  // The repo sub-label repeats the header under "by directory" / "by repo", so it only shows
  // where it is the row's only repo cue. "No topic" is such a place too: what is in it has
  // nothing else in common.
  const showSub = groupBy === "none" || groupBy === "attention" || byFolder;
  // Machines are delimited only once a paired machine's sessions are listed; on its own,
  // this machine's list has no header to carry.
  const relayed = groups.some((g) => g.peer);
  const machineCount = (peer: string | undefined) => new Set(groups.filter((g) => g.peer === peer).flatMap((g) => g.sessions.map((x) => x.id))).size;
  const unread = (id: string) => flags.filter((f) => f.sessionId === id && !f.read);
  const asks = (id: string) => attention.filter((a) => a.sessionId === id);
  // Counted off the sessions themselves: under "by repo" a session can appear in several groups.
  const running = sessions.filter((s) => s.status === "running").length;
  const closed = useStore(closedCount);
  const needsInput = sessions.filter((s) => s.activity === "needsInput" && s.status === "running").length;
  const working = sessions.filter((s) => busy(s) && s.status === "running").length;

  return (
    <div className="rail">
      {hidden > 0 && (
        <div className="rail-hidden">
          <span>{hidden} session{hidden === 1 ? "" : "s"} hidden</span>
          <button className="rail-toggle" onClick={showAllSessions} title="bring every hidden session back into the list">show all</button>
        </div>
      )}
      <div className="rail-list" onPointerDown={drag.onPointerDown}
        onContextMenu={(e) => {
          // A row's or a folder's own menu has already claimed the click.
          if (e.defaultPrevented) return;
          e.preventDefault();
          setPaneMenu({ x: e.clientX, y: e.clientY });
        }}>
        {byFolder && !tree.folders.length && (
          <div className="rail-hint">No folders yet. Make one with “+ folder” below, then drag sessions into it, or right-click one to file it.</div>
        )}
        {byFolder && <Pins id={GENERAL} />}
        {groups.map((g, gi) => (
          <div key={g.key} className={"rail-group" + (g.topicId ? " tinted" : "") + (g.folderId ? " filed" : "") + (g.depth ? " nested" : "")} style={g.topicId || g.folderId ? ({ "--tint": hueText(g.hue!), "--depth": g.depth ?? 0 } as CSSProperties) : undefined}>
            {relayed && (gi === 0 || groups[gi - 1]!.peer !== g.peer) && (
              <button className={"rail-machine-h" + (g.peer ? " remote" : "")}
                onClick={() => toggleMachine(g.peer)}
                title={`${g.peer ? `sessions on ${g.peer} (remote, via its own Henry daemon)` : "sessions on this machine"} — click to ${g.hidden ? "show" : "hide"} them`}>
                <span className="name" style={g.peer ? { color: hueText(nameHue(g.peer)) } : undefined}>{g.peer ?? host ?? "this machine"}</span>
                <span className="n">{machineCount(g.peer)}</span>
                <span className="fold" aria-hidden>{g.hidden ? "▸" : "▾"}</span>
              </button>
            )}
            {g.folderId && (
              <FolderHead group={g} editing={renaming === g.folderId} drop={drag.dropClass("folder", g.folderId)} onEditEnd={() => setRenaming(null)}
                onMenu={(x, y) => setFolderMenu({ x, y, id: g.folderId! })}
                onNewIn={() => onFolderPick(tree.folders.find((f) => f.id === g.folderId)!, false)} />
            )}
            {g.folderId && <Pins id={g.folderId} />}
            {g.folderId === null && (
              <div className={"rail-group-h" + drag.dropClass("folder", null)} data-rail-folder="" title={g.title}>
                <span className="name">{g.label}</span>
                <span className="n">{g.count || ""}</span>
              </div>
            )}
            {g.label && g.folderId === undefined && (
              <div className="rail-group-h" title={g.title}>
                {g.topicId
                  ? <button className="name topic" style={{ color: hueText(g.hue!) }} onClick={() => setTopicOpen(g.topicId!)}
                      title={`${g.title}\nclick: the brief, the notes and the coordinator`}>{g.label}</button>
                  : <span className="name" style={g.hue !== undefined ? { color: hueText(g.hue) } : undefined}>{g.label}</span>}
                <span className="n">{g.sessions.length}</span>
                <button className="hide" title={"hide " + (g.sessions.length === 1 ? "this session" : "these " + g.sessions.length + " sessions") + " — they leave the rail everywhere, not just here"}
                  onClick={() => hideSessions(g.sessions.map((x) => x.id))}>⊘</button>
              </div>
            )}
            {!g.hidden && g.sessions.map((s: Session) => {
              const u = unread(s.id);
              const ask = asks(s.id);
              const hasAlarm = u.some((f) => f.severity === "alarm");
              const claude = isClaudeSession(s);
              const external = s.command === "external";
              const on = s.status === "running";
              const asleep = on && s.asleepSince !== undefined;
              const repo = base(s.cwd);
              const i = rows.findIndex((r) => r.group === g.key && r.session === s);
              // The row you are on gets the full mark; the same session listed under another
              // repo is an echo, marked at half strength so ⌘↑/↓ has one obvious "here".
              const mark = i === here ? " active" : s.id === active ? " echo" : "";
              const what = external ? "Claude Code, started outside Henry" : s.kind === "shell" ? (claude ? "terminal, Claude Code running in it" : "terminal") : "Claude Code";
              const state = asleep ? `asleep since ${clock(s.asleepSince!, now)}: its Claude process was ended to free memory, and typing in it or messaging it wakes it` : on ? "running" : `exited${s.exitCode !== undefined ? ` (${s.exitCode})` : ""}${s.endedAt ? ` ${new Date(s.endedAt).toLocaleString()}` : ""}`;
              // Working: time in state. Waiting on you: time since you typed, which is what neglect is.
              const ago = on && s.activity ? since(busy(s) ? s.activitySince : s.lastInputAt ?? s.activitySince, now) : "";
              const typed = on && claude ? since(s.lastInputAt, now) : "";
              const nPrompts = on && claude ? bucketPrompts(s.prompts, now).reduce((a, b) => a + b, 0) : 0;
              const yours = on && claude ? `\nyou: ${nPrompts} prompt${nPrompts === 1 ? "" : "s"} in the last 4 h${typed ? `, last typed ${typed} ago` : s.lastInputAt ? ", typing now" : ""}${s.lastSeenAt ? `, last looked ${since(s.lastSeenAt, now) ? `${since(s.lastSeenAt, now)} ago` : "just now"}` : ""}` : "";
              const fade = neglect(s, now);
              const fresh = isUnseen(s);
              // Its chime just played: lit, then fading (styles.css); the parity restarts it.
              const rung = rang.get(s.id);
              const ringing = rung ? ` ring-${rung.n % 2 ? "a" : "b"} ring-${rung.kind}` : "";
              const remindAt = on ? s.remindAt : undefined;
              // The parent's title when it is still listed; a fork outliving it still says it is one.
              const forkedFrom = s.parentSessionId ? sessions.find((x) => x.id === s.parentSessionId)?.title ?? "an earlier session" : undefined;
              const title = rowTitle(s, topics, !!g.topicId);
              const chips = on && !s.topicId ? suggested(s.id) : [];
              const topicName = !g.topicId && !s.coordinator ? topics.find((t) => t.id === s.topicId)?.name : undefined;
              return (
                <div key={g.key + "\n" + s.id} className={"rail-item" + mark + (on ? "" : " off") + (fade ? " neglect-" + fade : "") + (ask.length ? " asking" : "") + (fresh ? " unseen" : "") + (s.id === talkingTo ? " talking" : "") + ringing + drag.dropClass("session", s.id)} onClick={() => { setActive(s.id, g.key); showSession(s.id); }}
                  data-rail-session={s.id} data-rail-in={g.folderId ?? ""}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    setMenu({ x: e.clientX, y: e.clientY, session: s });
                  }}
                  title={`${s.id === talkingTo ? "talk mode is on with this session: what you say goes here\n" : ""}${ask.map((a) => `asking you: ${a.message} (${until(a.deadline, now)})\n`).join("")}${fresh ? `not seen yet${since(s.unseenSince, now) ? `, for ${since(s.unseenSince, now)}` : ""}\n` : ""}${remindAt ? `reminder at ${clock(remindAt, now)}\n` : ""}${forkedFrom ? `forked from ${forkedFrom}\n` : ""}${s.coordinator ? "this topic's coordinator: it reads what the topic's sessions are doing and keeps their brief\n" : topicName ? `in the topic “${topicName}”\n` : ""}${what}, ${state}${on && s.activity ? ` — ${ACTIVITY_TEXT[s.activity]}${ago && busy(s) ? ` for ${ago}` : ""}` : ""}${yours}\n${s.cwd}${s.peer ? `\non ${s.peer} (remote, via its own Henry daemon)` : s.host ? `\non ${s.host}` : ""}${i >= 0 && i < 9 ? `\n${MOD}${i + 1}` : ""}${!byFolder && folderOf(tree, s.id) ? `\nkept in ${folderPath(tree, folderOf(tree, s.id))}` : ""}\nright click: menu${byFolder ? " · drag to move" : ""}`}>
                  {on && claude && <Spark prompts={s.prompts} now={now} />}
                  {/* Idle greys Clawd only once the row has begun to fade: in your working set it is still your move. */}
                  {claude ? <ClaudeMark on={on} asleep={asleep} activity={on ? (s.activity === "idle" && !fade ? "waiting" : s.activity) : undefined} /> : <ShellMark on={on} />}
                  {fresh && <span className="unseen-dot" aria-label="not seen yet" />}
                  {forkedFrom && <span className="forked" aria-label={`forked from ${forkedFrom}`}>⑂</span>}
                  {s.coordinator && <span className="coord" aria-label="coordinator">◆</span>}
                  <span className="title">{title}</span>
                  {s.title !== repo && (showSub || (groupBy === "topic" && !g.topicId)) && !s.coordinator && <span className="sub" style={{ color: hueText(nameHue(repo)) }}>{repo}</span>}
                  {/* A topic's member listed with its topic, on another machine than its own. */}
                  {s.peer !== g.peer && <span className="sub" style={{ color: hueText(nameHue(s.peer ?? host ?? "")) }}>on {s.peer ?? host ?? "this machine"}</span>}
                  {chips.slice(0, 1).map(({ topic, reason }) => (
                    <span key={topic.id} className="sugg" onClick={(e) => e.stopPropagation()}>
                      <button title={`${topic.name}'s coordinator thinks this belongs there: ${reason}\nclick: add it`} onClick={() => answerSuggestion(topic.id, s.id, true)}>→ {topic.name}?</button>
                      <button className="x" title="no: it does not belong there" onClick={() => answerSuggestion(topic.id, s.id, false)}>×</button>
                    </span>
                  ))}
                  {/* The time is in the tooltip: the rail is narrow and the title matters more. */}
                  {remindAt && <span className="remind" aria-label={`reminder at ${clock(remindAt, now)}`}>⏰</span>}
                  {ago && <span className={"act act-" + s.activity}>{ago}</span>}
                  {ask.length > 0 && (
                    <button className="badge ask" title={`${ask.map((a) => `“${a.message}” — ${until(a.deadline, now)}`).join("\n")}\nclick: open it and tell the session you have seen it`}
                      onClick={(e) => { e.stopPropagation(); setActive(s.id, g.key); showSession(s.id); answerAttention(ask.map((a) => a.id)); }}>
                      ❗{ask.length > 1 ? ` ${ask.length}` : ""}
                    </button>
                  )}
                  {u.length > 0 && <span className={"badge flag" + (hasAlarm ? " alarm" : "")}>⚑ {u.length}</span>}
                  {canResume(s) && (
                    <button className="close" title={s.claudeSessionId ? "resume this conversation here" : "start a fresh terminal here"}
                      onClick={(e) => { e.stopPropagation(); resume(s); }}>↻</button>
                  )}
                  {/* A phone has no right click. */}
                  <button className="close more" title="menu" aria-haspopup="menu"
                    onClick={(e) => { e.stopPropagation(); const r = e.currentTarget.getBoundingClientRect(); setMenu({ x: r.left, y: r.bottom, session: s }); }}>⋯</button>
                  {on && (
                    <button className={"close popout" + (out.includes(s.id) ? " out" : "")}
                      title={out.includes(s.id) ? "in its own window: bring that window forward" : "open in its own window; closing that window brings it back here"}
                      onClick={(e) => { e.stopPropagation(); popOutSession(s.id); }}>⧉</button>
                  )}
                  <button className="close hide" title="hide this session from the rail; it keeps running"
                    onClick={(e) => { e.stopPropagation(); hideSessions([s.id]); }}>⊘</button>
                  <button className="close" title={on ? (g.folderId ? "end session; it stays in its folder, to resume later" : "kill session") : g.folderId ? "take it out of its folder and off the rail" : "close"}
                    onClick={(e) => { e.stopPropagation(); killSession(s.id); }}>×</button>
                </div>
              );
            })}
          </div>
        ))}
      </div>
      {menu && <RowMenu {...menu} now={Date.now()} onClose={() => setMenu(null)} onNewTopic={(sessionId) => setNewTopic({ sessionId })}
        onNewFolder={(sessionId) => { setGroupBy("folder"); setRenaming(createFolder("new folder", undefined, sessionId)); }} />}
      {folderMenu && menuFolder && (
        <FolderMenu x={folderMenu.x} y={folderMenu.y} folder={menuFolder} onClose={() => setFolderMenu(null)} onRename={setRenaming}
          onNewIn={() => onFolderPick(menuFolder, false)} onDirectory={() => onFolderPick(menuFolder, true)} />
      )}
      {paneMenu && (
        <ContextMenu x={paneMenu.x} y={paneMenu.y} className="rail-menu" onClose={() => setPaneMenu(null)}>
          <button onClick={() => { onNew(); setPaneMenu(null); }}>new session…</button>
          <button onClick={() => { setGroupBy("folder"); setRenaming(createFolder("new folder")); setPaneMenu(null); }}>new folder</button>
          <button onClick={() => { setNewTopic({}); setPaneMenu(null); }}>new topic…</button>
          <div className="menu-sep" />
          <MenuSection label="group" value={GROUP_LABEL[groupBy]}>
            {(Object.keys(GROUP_LABEL) as GroupBy[]).map((k) => (
              <button key={k} className={k === groupBy ? "on" : undefined} onClick={() => { setGroupBy(k); setPaneMenu(null); }}>{GROUP_LABEL[k]}</button>
            ))}
          </MenuSection>
          {hidden > 0 && <button onClick={() => { showAllSessions(); setPaneMenu(null); }}>show {hidden} hidden</button>}
        </ContextMenu>
      )}
      {drag.ghost}
      {topicOpen && <TopicModal topicId={topicOpen} onClose={() => setTopicOpen(null)} />}
      {newTopic && <NewTopic sessionId={newTopic.sessionId} onClose={() => setNewTopic(null)} />}
      <div className="rail-new-wrap">
        <button className="rail-new" title={`new session (${isMac ? (inShell ? "⌘N" : "⌃N") : inShell ? "Ctrl+N" : "Alt+N"})`} onClick={onNew}>{byFolder ? "+ session" : "+ new session"}</button>
        {byFolder && <button className="rail-new topic" title="a place to keep sessions; folders go inside folders" onClick={() => setRenaming(createFolder("new folder"))}>+ folder</button>}
        {groupBy === "topic" && <button className="rail-new topic" title="a named set of sessions, with a coordinator that keeps them aware of each other" onClick={() => setNewTopic({})}>+ topic</button>}
      </div>
      <div className="rail-foot">
        <span title={`${working} working`}>
          {running} running
          {needsInput > 0 && <span className="needs"> · {needsInput} needs you</span>}
        </span>
        <button className="rail-groupby" title="group the session list" aria-label="group sessions" aria-haspopup="menu"
          onClick={(e) => {
            const r = e.currentTarget.getBoundingClientRect();
            setGroupMenu({ left: r.left, bottom: window.innerHeight - r.top + 4 });
          }}>
          {GROUP_LABEL[groupBy]} ▴
        </button>
        {groupMenu && (
          <>
            <div className="pop-bg" onClick={() => setGroupMenu(null)} />
            <div className="pop files-menu rail-menu" role="menu" style={{ left: groupMenu.left, top: "auto", bottom: groupMenu.bottom }}>
              {(Object.keys(GROUP_LABEL) as GroupBy[]).map((k) => (
                <button key={k} role="menuitemradio" aria-checked={k === groupBy} className={k === groupBy ? "on" : undefined}
                  onClick={() => { setGroupBy(k); setGroupMenu(null); }}>
                  {GROUP_LABEL[k]}
                </button>
              ))}
            </div>
          </>
        )}
        {inactive > 0 && (
          <button className="rail-toggle" onClick={toggleHideInactive}
            title={`running, but idle and not opened or typed into for a day\nclick: ${hideInactive ? "list them again" : "hide them; they keep running, and come back when something happens in them"}`}>
            {inactive} inactive {hideInactive ? "▸" : "▾"}
          </button>
        )}
        {closed > 0 && (
          <button className="rail-toggle" onClick={toggleShowClosed} title={showClosed ? "hide exited sessions" : "list exited sessions below, newest first"}>
            {closed} closed {showClosed ? "▾" : "▸"}
          </button>
        )}
      </div>
    </div>
  );
}
