// The tool panels wired to the store, so the Dockview tabs and the phone's panel sheet
// show the same thing. The panels themselves stay pure: props in, no store.
import { FlagsPanel } from "./Flags";
import { HistoryPanel } from "./History";
import { NotesPanel } from "./Notes";
import { UsagePanel } from "./Usage";
import { useHistory, useMail } from "../history";
import { showSession } from "../dock";
import { answerNote, deferNote, markFlagsRead, removeNote, setActive, useStore } from "../ws";

/** The active session's flags, and how many of them are unread (the dock tab's badge). */
export function useSessionFlags() {
  const active = useStore((s) => s.activeSessionId);
  const flags = useStore((s) => s.flags);
  const mine = flags.filter((f) => !active || f.sessionId === active);
  return { active, flags: mine, unread: mine.filter((f) => !f.read).length };
}

export function BoundFlags() {
  const { active, flags } = useSessionFlags();
  const events = useStore((s) => s.events);
  return <FlagsPanel sessionId={active} flags={flags} events={events} onMarkRead={markFlagsRead} />;
}

export function BoundNotes() {
  const active = useStore((s) => s.activeSessionId);
  const notes = useStore((s) => s.notes);
  const sessions = useStore((s) => s.sessions);
  const host = useStore((s) => s.host);
  const topics = useStore((s) => s.topics);
  return (
    <NotesPanel
      notes={notes}
      sessions={sessions}
      topics={topics}
      activeId={active}
      host={host}
      onAnswer={answerNote}
      onRemove={removeNote}
      onDefer={deferNote}
      onOpenSession={(id) => {
        setActive(id);
        showSession(id);
      }}
    />
  );
}

export function BoundHistory() {
  const active = useStore((s) => s.activeSessionId);
  const { history, loading, refresh } = useHistory(active);
  const mail = useMail(active);
  return <HistoryPanel sessionId={active} history={history} mail={mail} loading={loading} onRefresh={refresh} />;
}

export function BoundUsage() {
  const active = useStore((s) => s.activeSessionId);
  const usage = useStore((s) => s.usage);
  return <UsagePanel sessionId={active} usage={usage} />;
}
