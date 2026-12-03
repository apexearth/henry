// What sessions need from you: questions they are waiting on and things you must not forget,
// written by the sessions themselves with henry_ask (daemon/notes.ts), the same on every paired
// machine. Answering here types the answer into the session that asked, between its turns; ✓
// drops a note without answering. Shown for the topic you are in by default, since a
// coordinator's questions and its members' belong together.
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent } from "react";
import type { Note, Session, Topic } from "@henry/shared";

export interface NotesPanelProps {
  notes: Note[];
  sessions: Session[];
  topics: Topic[];
  activeId: string | null;
  /** This machine's name; a note from elsewhere says where. */
  host: string | null;
  onAnswer(id: string, text: string): void;
  onRemove(id: string, removed: boolean): void;
  /** Not now: to the end of the list. */
  onDefer(id: string): void;
  onOpenSession(id: string): void;
}

type Scope = "topic" | "session" | "all";

/** Sent as the answer when the question cannot be answered from the list as written; the
 * session's reply ends on the question again, and that is taken as a new note. */
const NEED_MORE =
  "I can't answer this from the Needs you list as written. Ask it again so it stands on its own: what it is about, the options spelled out, and what you recommend.";
const UNDO_MS = 8_000;
const SENT_MS = 4_000;

const S = {
  scope: { display: "flex", gap: 4, marginBottom: 10, flexWrap: "wrap" } as CSSProperties,
  scopeBtn: (on: boolean): CSSProperties => ({
    fontSize: 11, padding: "1px 8px", borderRadius: 10, maxWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
    background: on ? "var(--accent)" : "transparent", color: on ? "var(--bg)" : "var(--fg-dim)", border: `1px solid ${on ? "var(--accent)" : "var(--border)"}`,
  }),
  section: { margin: "10px 0 6px", fontSize: 11, color: "var(--fg-dim)", textTransform: "uppercase", letterSpacing: 0.5 } as CSSProperties,
  note: (here: boolean, reminder: boolean): CSSProperties => ({
    display: "flex", gap: 8, alignItems: "flex-start", padding: "6px 8px", marginBottom: 6, borderRadius: 3,
    borderLeft: `2px solid ${reminder ? "var(--border)" : "var(--accent)"}`, background: here ? "var(--bg-3)" : "transparent",
  }),
  text: { whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.4 } as CSSProperties,
  detail: {
    whiteSpace: "pre-wrap", overflowWrap: "anywhere", lineHeight: 1.4, fontSize: 12, color: "var(--fg-dim)", marginTop: 6,
    padding: "4px 8px", borderLeft: "2px solid var(--border)", maxHeight: 260, overflowY: "auto",
  } as CSSProperties,
  link: { background: "none", border: "none", padding: 0, color: "var(--fg-dim)", fontSize: 11, cursor: "pointer", textDecoration: "underline" } as CSSProperties,
  kind: { fontSize: 10, color: "var(--fg-dim)", textTransform: "uppercase", letterSpacing: 0.5, marginRight: 6 } as CSSProperties,
  options: { display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 } as CSSProperties,
  option: { fontSize: 12, padding: "1px 8px", textAlign: "left" } as CSSProperties,
  input: { width: "100%", boxSizing: "border-box", marginTop: 6, font: "inherit", fontSize: 12, resize: "vertical", minHeight: 26, lineHeight: 1.4 } as CSSProperties,
  meta: { display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 4, color: "var(--fg-dim)", fontSize: 11 } as CSSProperties,
  chip: (live: boolean): CSSProperties => ({
    background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 3, padding: "0 5px", fontSize: 11,
    color: live ? "var(--fg)" : "var(--fg-dim)", cursor: live ? "pointer" : "default", maxWidth: 220,
    overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
  }),
  done: { padding: "0 6px", fontSize: 12, lineHeight: "18px", flex: "none" } as CSSProperties,
  flash: { display: "flex", gap: 8, alignItems: "center", padding: "6px 8px", marginBottom: 8, borderRadius: 3, background: "var(--bg-3)", fontSize: 12 } as CSSProperties,
  empty: { color: "var(--fg-dim)", lineHeight: 1.5, padding: "4px 0" } as CSSProperties,
};

function age(ts: number, now: number): string {
  const m = Math.max(0, Math.round((now - ts) / 60_000));
  if (m < 1) return "now";
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h}h` : `${Math.round(h / 24)}d`;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

export function NotesPanel({ notes, sessions, topics, activeId, host, onAnswer, onRemove, onDefer, onOpenSession }: NotesPanelProps) {
  const active = sessions.find((s) => s.id === activeId);
  const topic = active?.topicId ? topics.find((t) => t.id === active.topicId) : undefined;
  const [scope, setScope] = useState<Scope>(topic ? "topic" : "all");
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<Note | null>(null);
  const [sent, setSent] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const undoTimer = useRef<ReturnType<typeof setTimeout>>();
  const sentTimer = useRef<ReturnType<typeof setTimeout>>();
  const now = Date.now();

  // A different topic in view is a new default: its notes, or everything when it has none.
  useEffect(() => setScope(topic ? "topic" : "all"), [topic?.id]);
  useEffect(() => () => {
    clearTimeout(undoTimer.current);
    clearTimeout(sentTimer.current);
  }, []);

  const byId = new Map(sessions.map((s) => [s.id, s]));
  const topicOf = (n: Note) => (n.sessionId && byId.get(n.sessionId)?.topicId) || n.topicId;
  const effective: Scope = scope === "topic" && !topic ? "all" : scope === "session" && !active ? "all" : scope;
  const shown = notes.filter((n) => (effective === "all" ? true : effective === "session" ? n.sessionId === active?.id : topicOf(n) === topic?.id));
  const here = effective === "session" || !active ? [] : shown.filter((n) => n.sessionId === active.id);
  const rest = effective === "session" ? shown : shown.filter((n) => n.sessionId !== active?.id);
  const elsewhere = notes.some((n) => host && n.host !== host);

  const answer = (n: Note, text: string) => {
    const t = text.trim();
    if (!t) return;
    onAnswer(n.id, t);
    setDrafts(({ [n.id]: _gone, ...d }) => d);
    const who = (n.sessionId && byId.get(n.sessionId)?.title) || n.sessionTitle || "the session";
    setSent(`“${clip(t, 60)}” → ${who}`);
    clearTimeout(sentTimer.current);
    sentTimer.current = setTimeout(() => setSent(null), SENT_MS);
  };
  const remove = (n: Note) => {
    onRemove(n.id, true);
    setRemoved(n);
    clearTimeout(undoTimer.current);
    undoTimer.current = setTimeout(() => setRemoved(null), UNDO_MS);
  };
  const undo = () => {
    if (!removed) return;
    onRemove(removed.id, false);
    setRemoved(null);
  };
  const keys = (e: KeyboardEvent, n: Note) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      answer(n, drafts[n.id] ?? "");
    }
  };

  const row = (n: Note, inView: boolean) => {
    const s = n.sessionId ? byId.get(n.sessionId) : undefined;
    const live = s?.status === "running";
    const title = s?.title ?? n.sessionTitle;
    return (
      <div key={n.id} style={S.note(inView, !!n.reminder)}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={S.text}>
            {n.reminder && <span style={S.kind}>keep in mind</span>}
            {n.text}
          </div>
          {n.detail && expanded[n.id] && <div style={S.detail}>{n.detail}</div>}
          {!n.reminder && live && (
            <>
              <div style={S.options}>
                {n.options?.map((o) => (
                  <button key={o} style={S.option} title={`answer “${o}”`} onClick={() => answer(n, o)}>{o}</button>
                ))}
                <button
                  style={{ ...S.option, color: "var(--fg-dim)" }}
                  title="ask the session to put the question again with what you need to decide it"
                  onClick={() => answer(n, NEED_MORE)}
                >
                  need more info
                </button>
              </div>
              <textarea
                style={S.input}
                rows={1}
                placeholder={n.options ? "or type an answer… (enter sends)" : "answer… (enter sends, shift+enter for a new line)"}
                value={drafts[n.id] ?? ""}
                onChange={(e) => setDrafts((d) => ({ ...d, [n.id]: e.target.value }))}
                onKeyDown={(e) => keys(e, n)}
              />
            </>
          )}
          <div style={S.meta}>
            {n.detail && (
              <button style={S.link} onClick={() => setExpanded((e) => ({ ...e, [n.id]: !e[n.id] }))}>
                {expanded[n.id] ? "less" : "more"}
              </button>
            )}
            {title && !inView && (
              <span style={S.chip(!!s)} title={s ? `go to ${title}` : `${title} is not running anywhere connected`} onClick={() => s && onOpenSession(s.id)}>
                {title}
              </span>
            )}
            {!n.reminder && !live && <span>{title ?? "its session"} is not running; ✓ drops it</span>}
            {elsewhere && n.host !== host && <span>on {n.host}</span>}
            <span title={new Date(n.createdAt).toLocaleString()}>{age(n.createdAt, now)}</span>
          </div>
        </div>
        <div style={{ display: "flex", gap: 4, flex: "none" }}>
          <button style={S.done} title="later: to the end of the list" aria-label="move to the end" onClick={() => onDefer(n.id)}>later</button>
          <button style={S.done} title={n.reminder ? "done: tick it off" : "drop it without answering"} aria-label="remove" onClick={() => remove(n)}>✓</button>
        </div>
      </div>
    );
  };

  const count = (sc: Scope) =>
    notes.filter((n) => (sc === "all" ? true : sc === "session" ? n.sessionId === active?.id : topicOf(n) === topic?.id)).length;

  return (
    <div>
      <div style={S.scope}>
        {topic && <button style={S.scopeBtn(effective === "topic")} title={`notes from sessions in “${topic.name}”`} onClick={() => setScope("topic")}>{topic.name} ({count("topic")})</button>}
        {active && <button style={S.scopeBtn(effective === "session")} title={`notes from ${active.title}`} onClick={() => setScope("session")}>this session ({count("session")})</button>}
        <button style={S.scopeBtn(effective === "all")} onClick={() => setScope("all")}>all ({notes.length})</button>
      </div>

      {sent && <div style={S.flash}><span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>sent {sent}</span></div>}
      {removed && (
        <div style={S.flash}>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>dropped “{removed.text}”</span>
          <button style={S.done} onClick={undo}>undo</button>
        </div>
      )}

      {!shown.length && (
        <div style={S.empty}>
          {notes.length
            ? "Nothing here; other sessions have notes under “all”."
            : "Nothing needs you. When a session is waiting on your decision, or wants you not to forget something, it puts it here, where the terminal's scrolling cannot bury it. Answer here or in the session; either clears it."}
        </div>
      )}

      {here.length > 0 && (
        <>
          <div style={S.section}>this session</div>
          {here.map((n) => row(n, true))}
        </>
      )}
      {rest.length > 0 && (
        <>
          {here.length > 0 && <div style={S.section}>{effective === "topic" ? "rest of the topic" : "everything else"}</div>}
          {rest.map((n) => row(n, effective === "session"))}
        </>
      )}
    </div>
  );
}
