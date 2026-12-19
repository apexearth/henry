// "+ new": one text box, type to filter, ↑↓ to pick, Enter to open. Rows are every repo (and
// plain folder under reposRoot) as a Claude session, then the same and ~ as a plain terminal;
// a typed path offers both.
import { useEffect, useMemo, useRef, useState } from "react";
import type { Folder, RepoPickerEntry, SessionKind } from "@henry/shared";
import { baseName } from "./platform";
import { hueText, nameHue } from "./theme";
import { createSession, useStore } from "./ws";

interface Row {
  key: string;
  kind: SessionKind;
  path: string;
  label: string;
  /** The repo name inside the label, coloured like the rail; absent for the home row. */
  name?: string;
  /** Lower-cased haystack the query tokens must all appear in. */
  search: string;
}

const base = baseName;

/** A finger, not a mouse. Not the phone layout (`?mobile=1` fakes that on a desktop): this is
 * about how the picker is actually driven, so it also covers a tablet on the wide layout. */
const coarse = typeof matchMedia === "function" && matchMedia("(pointer: coarse)").matches;

function labelOf(r: RepoPickerEntry) {
  return r.name + (r.isWorktree ? " (worktree)" : r.folder ? " (folder)" : "");
}

function searchOf(r: RepoPickerEntry) {
  return `${r.name} ${r.path}${r.isWorktree ? " worktree" : r.folder ? " folder" : ""}`;
}

function buildRows(repos: RepoPickerEntry[], preferred: string, query: string): Row[] {
  const rows: Row[] = [];
  const q = query.trim();
  // A typed path (absolute, `C:\`, or ~) is offered as-is, ahead of the repo list.
  if (/^(~|[\\/]|[A-Za-z]:[\\/])/.test(q)) {
    rows.push({ key: `claude:${q}`, kind: "claude", path: q, label: base(q), name: base(q), search: `claude ${q}` });
    rows.push({ key: `shell:${q}`, kind: "shell", path: q, label: base(q), name: base(q), search: `terminal shell $ ${q}` });
  }
  const sorted = [...repos].sort((a, b) => (a.path === preferred ? -1 : b.path === preferred ? 1 : a.name.localeCompare(b.name)));
  // The repo you are already in may live outside reposRoot; offer it anyway, first.
  if (preferred && !repos.some((r) => r.path === preferred)) {
    sorted.unshift({ path: preferred, name: base(preferred), isWorktree: false });
  }
  for (const r of sorted) {
    rows.push({ key: `claude:${r.path}`, kind: "claude", path: r.path, label: labelOf(r), name: r.name, search: `claude ${searchOf(r)}` });
  }
  rows.push({ key: "shell:~", kind: "shell", path: "~", label: "~", search: "terminal shell $ ~ home" });
  for (const r of sorted) {
    rows.push({ key: `shell:${r.path}`, kind: "shell", path: r.path, label: labelOf(r), name: r.name, search: `terminal shell $ ${searchOf(r)}` });
  }
  const tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
  const matched = rows.filter((row) => {
    const hay = row.search.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  if (!tokens.length) return matched;
  // Rank by how the query hits the name, not where the row sat in the resting order: an exact
  // name match outranks a prefix, which outranks a substring, which outranks a path-only hit.
  // Stable, so ties keep the preferred-first, alphabetical, Claude-before-terminal order.
  const rank = (row: Row) => {
    const name = row.name?.toLowerCase() ?? "";
    return tokens.reduce((n, t) => n + (name === t ? 3 : name.startsWith(t) ? 2 : name.includes(t) ? 1 : 0), 0);
  };
  return matched.map((row, i) => ({ row, i, r: rank(row) })).sort((a, b) => b.r - a.r || a.i - b.i).map((x) => x.row);
}

/** `folder`: the new session is kept there. `onChoose`: only a directory is wanted, and no session starts. */
export function RepoPicker({ onClose, folder, onChoose }: { onClose: () => void; folder?: Folder; onChoose?: (cwd: string, peer?: string) => void }) {
  // Start on the repo of the session you are in; fall back to the configured default.
  const activeSession = useStore((s) => s.sessions.find((x) => x.id === s.activeSessionId));
  const defaultRepo = useStore((s) => s.config?.defaultRepo ?? "");
  const localHost = useStore((s) => s.host);
  // Paired machines with a live link can host the new session too; start on the active session's.
  const peers = useStore((s) => s.peers);
  const machines = useMemo(() => peers.filter((p) => p.link === "connected").map((p) => p.name), [peers]);
  const [peer, setPeer] = useState<string | undefined>(activeSession?.peer);
  const onPeer = peer && machines.includes(peer) ? peer : undefined;
  const preferred = activeSession?.peer === onPeer ? activeSession?.cwd ?? (onPeer ? "" : defaultRepo) : onPeer ? "" : defaultRepo;
  const [repos, setRepos] = useState<RepoPickerEntry[]>([]);
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let on = true;
    setRepos([]);
    fetch(onPeer ? `/api/repos?peer=${encodeURIComponent(onPeer)}` : "/api/repos")
      .then((r) => r.json())
      .then((list: RepoPickerEntry[]) => on && setRepos(Array.isArray(list) ? list : []))
      .catch(() => on && setRepos([]));
    return () => {
      on = false;
    };
  }, [onPeer]);

  const rows = useMemo(() => buildRows(repos, preferred, query).filter((r) => !onChoose || r.kind === "claude"), [repos, preferred, query, !onChoose]);
  const sel = Math.min(index, Math.max(rows.length - 1, 0));

  useEffect(() => {
    listRef.current?.children[sel]?.scrollIntoView({ block: "nearest" });
  }, [sel, rows]);

  const open = (row: Row | undefined) => {
    if (!row) return;
    if (onChoose) onChoose(row.path, onPeer);
    else void createSession(row.path, undefined, row.kind, onPeer, folder?.id);
    onClose();
  };

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") return onClose();
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setIndex(Math.min(sel + 1, rows.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setIndex(Math.max(sel - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      open(rows[sel]);
    }
  };

  return (
    // Close on a press that starts on the backdrop itself. Pointer events rather than mouse ones
    // so a tap is a first-class press, not a synthesised echo of one.
    <div className="modal-bg" onPointerDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal">
        {folder && <div className="picker-for">{onChoose ? <>new sessions in <b>{folder.name}</b> start in</> : <>new session in the folder <b>{folder.name}</b></>}</div>}
        {machines.length > 0 && (
          <div className="picker-machines" role="radiogroup" aria-label="machine">
            <span className="hint">on</span>
            {[undefined, ...machines].map((m) => (
              <button key={m ?? ""} className={"chip" + (onPeer === m ? " sel" : "")} onClick={() => { setPeer(m); setIndex(0); }}
                style={m ? { color: hueText(nameHue(m)) } : undefined} title={m ? `start the session on ${m}` : "start the session here"}>
                {m ?? localHost ?? "this machine"}
              </button>
            ))}
          </div>
        )}
        {/* A form, so the phone keyboard's "go" opens the row: Android reports Enter as a
            composition key (keyCode 229) in a text field and no keydown handler ever sees it. */}
        <form className="picker-form" onSubmit={(e) => { e.preventDefault(); open(rows[sel]); }}>
          {/* Not focused under a finger: iOS zooms the page into a focused field and every tap
              after that lands somewhere else. On a phone the list is what you came for; the box
              is one tap away. */}
          <input className="picker-input" autoFocus={!coarse} value={query} spellCheck={false}
            autoCapitalize="off" autoCorrect="off" autoComplete="off" enterKeyHint="go"
            placeholder={coarse ? "repo name, “terminal”, or a path" : "repo name, “terminal”, or a path — ↑↓ then Enter"}
            onChange={(e) => { setQuery(e.target.value); setIndex(0); }} onKeyDown={onKey} />
        </form>
        <div className="list" ref={listRef}>
          {rows.map((r, i) => (
            // Hover is a mouse's way of aiming; a touch "hover" fires in the same tick as the tap
            // and would scroll the list out from under the finger.
            <div key={r.key} className={"row" + (i === sel ? " sel" : "")}
              onPointerEnter={(e) => e.pointerType === "mouse" && setIndex(i)} onClick={() => open(r)}>
              <span>
                {!onChoose && <span className={"kind " + r.kind}>{r.kind === "claude" ? "✦" : "$"}</span>}
                {r.name ? <><span style={{ color: hueText(nameHue(r.name)) }}>{r.name}</span>{r.label.slice(r.name.length)}</> : r.label}
                {!onChoose && <span className="kind-word">{r.kind === "claude" ? "claude" : "terminal"}</span>}
              </span>
              <span className="path">{r.path}</span>
            </div>
          ))}
          {!rows.length && <div className="row placeholder">{repos.length ? "no match" : "no repos found under reposRoot; type a path"}</div>}
        </div>
        <div className="foot hint">
          <span>✦ Claude Code · $ terminal ({"$SHELL -l"})</span>
          {coarse ? <button className="chip" onClick={onClose}>close</button> : <span>Esc to close</span>}
        </div>
      </div>
    </div>
  );
}
