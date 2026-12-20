// WebSocket protocol (/ws) and REST shapes. Every frame is one JSON object with a `type`.
import type { FolderReplica, FolderTree } from "./folders";
import type { NotesIndex } from "./notes";
import type { Attention, Flag, HenryConfig, HenryEvent, Mail, Notice, PeerStatus, RepoState, Session, SessionKind, SessionUsage, TalkSay, Topic, Usage } from "./types";

export type ClientMessage =
  /** `reqId` is echoed on the pty:scrollback reply; a daemon relaying for several windows needs it, the UI does not. */
  | { type: "attach"; sessionId: string; reqId?: string }
  | { type: "detach"; sessionId: string }
  | { type: "pty:input"; sessionId: string; data: string }
  | {
      type: "pty:resize";
      sessionId: string;
      cols: number;
      rows: number;
      /** The terminal was just shown again: make the program repaint even if the size is
       * unchanged. How is the daemon's call, since it depends on the PTY's platform. */
      redraw?: boolean;
    }
  | {
      type: "session:create";
      cwd: string;
      title?: string;
      /** "claude" (default) or "shell" (the user's $SHELL as a login shell). */
      kind?: SessionKind;
      /** Program to run; overrides `kind`. Tests pass a shell. */
      command?: string;
      args?: string[];
      /** Claude session id to resume (`claude --resume <id>`) instead of starting fresh. */
      resume?: string;
      /** Henry session whose Claude conversation this one starts from as a copy under its own id
       * (`--resume <its id> --fork-session`). The original keeps running untouched. */
      fork?: string;
      /** Echoed back on the resulting session:update so the creator can select it. */
      requestId?: string;
      /** Start it on a paired machine (PeerStatus.name) instead of here. */
      peer?: string;
      /** The folder to keep it in, of the daemon this window is attached to. */
      folderId?: string;
    }
  | { type: "session:kill"; sessionId: string }
  /** Start an exited session again in its own row: the same conversation, or a fresh shell in the
   * same directory. This daemon's own sessions only. */
  | { type: "session:resume"; sessionId: string }
  /** Folders are the same on every paired machine; a window changes them through its own daemon.
   * `id` is made by the window. `before` is the sibling to go before; absent, it goes last. */
  | { type: "folder:create"; id: string; name: string; parentId?: string }
  /** `cwd` null forgets it; `peer` is the machine it is on and goes with it. */
  | { type: "folder:update"; folderId: string; name?: string; private?: boolean; cwd?: string | null; peer?: string }
  | { type: "folder:move"; folderId: string; parentId: string | null; before?: string }
  /** What is in it moves up to the folder it was in. */
  | { type: "folder:delete"; folderId: string }
  /** Keep a session in a folder, or in none (null). */
  | { type: "folder:file"; sessionId: string; folderId: string | null; before?: string }
  /** Between paired daemons only, both ways: the whole folder tree as this machine has it. */
  | { type: "folders:sync"; replica: FolderReplica }
  | { type: "notes:page"; id: string; text: string; stamp: number; base?: string }
  /** End a Claude session's process and start it again on the same conversation, in the same tab
   * and permission mode (sleep.ts restart): new MCP tools, settings and CLAUDE.md are read again. */
  | { type: "session:restart"; sessionId: string }
  | { type: "flags:markRead"; ids: string[] }
  /** You saw a session's ask for you (clicked it, or typed into the session). It stops showing
   * and, if the session is holding a `henry_attention` call open, that call returns. */
  | { type: "attention:answered"; id: string }
  /** You are looking at the session (seen; a window repeats it about once a minute while it stays
   * in view) or marked it unread from the rail's menu (not seen). */
  | { type: "session:seen"; sessionId: string; seen: boolean }
  /** Bring the session back as unseen, with a notice, at `at`; null cancels. Setting one also marks it seen. */
  | { type: "session:remind"; sessionId: string; at: number | null }
  /** Make a topic; its coordinator starts with it. `sessionId` joins that session straight away
   * and the topic is made on that session's machine; otherwise on `peer` (PeerStatus.name), or here. */
  | { type: "topic:create"; name: string; sessionId?: string; peer?: string }
  /** Put a session in a topic, or take it out (null). Coordinators stay where they are. Routed to
   * the session's machine, which records its topic whichever machine the topic is on. */
  | { type: "topic:join"; sessionId: string; topicId: string | null }
  | { type: "topic:brief"; topicId: string; brief: string }
  | { type: "topic:rename"; topicId: string; name: string }
  /** Accept (the session joins) or dismiss a coordinator's suggestion. */
  | { type: "topic:suggestion"; topicId: string; sessionId: string; accept: boolean }
  /** Start the topic's coordinator again when none is running. */
  | { type: "topic:coordinator"; topicId: string }
  /** Close the topic: its coordinator exits and its sessions are in no topic. */
  | { type: "topic:close"; topicId: string }
  | { type: "repo:diff"; sessionId: string; repoPath: string }
  | { type: "state:request" };

/** Full snapshot; also the body of GET /api/state (without `type`). */
export interface StateMessage {
  type: "state";
  sessions: Session[];
  repos: Record<string, RepoState[]>;
  flags: Flag[];
  /** Live asks only (daemon/attention.ts); a finished one is history and leaves the snapshot. */
  attention: Attention[];
  /** Open topics: this machine's, and to a window each connected peer's too, tagged `peer`. */
  topics?: Topic[];
  /** This daemon's folders, for its windows; a peer is never sent them. */
  folders?: FolderTree;
  /** Which of your pages of notes have something on them; never sent to a peer either. */
  notes?: NotesIndex;
  usage: Usage;
  config: HenryConfig;
  /** No `reposRoot` in ~/.henry/config.json yet: the UI asks for it before anything else. */
  firstRun: boolean;
  /** This daemon's own name (config.host); sessions without `peer` live here. */
  host?: string;
  /** Paired machines and their link state (federation). */
  peers?: PeerStatus[];
  /** Identity of the ui/dist build the daemon serves (index.html mtime); windows reload when it changes. */
  uiBuild?: string;
}

export type StateSnapshot = Omit<StateMessage, "type">;

export type ServerMessage =
  | StateMessage
  | { type: "pty:data"; sessionId: string; data: string }
  /** `reqId` and `exitCode` are set only when answering an attach that carried a reqId. */
  | { type: "pty:scrollback"; sessionId: string; data: string; reqId?: string; exitCode?: number }
  | { type: "pty:exit"; sessionId: string; exitCode: number }
  | { type: "session:update"; session: Session; requestId?: string }
  | { type: "event"; event: HenryEvent }
  | { type: "flag"; flag: Flag }
  /** A session raised an ask, or one ended (`done` set): windows add or drop the row. */
  | { type: "attention:update"; attention: Attention }
  /** A session needs the user (daemon/notify.ts); a window with permission raises an OS notification. */
  | { type: "notify"; notice: Notice }
  /** A piece of a session's reply to a spoken turn, for the window in talk mode with it to play. */
  | { type: "talk:say"; say: TalkSay }
  /** A message between sessions was stored or changed state (mail.ts). */
  | { type: "mail"; mail: Mail }
  | { type: "repos:update"; sessionId: string; repos: RepoState[] }
  /** The whole table: on connect and when the 7d window moves. */
  | { type: "usage:update"; usage: Usage }
  /** One session's row changed. What a window gets many times a minute, so it is one row, not the table. */
  | { type: "usage:session"; sessionId: string; usage: SessionUsage; updatedAt: number }
  /** The whole list: a handful of rows, changed by hand or by a coordinator. */
  | { type: "topics:update"; topics: Topic[] }
  /** The whole tree, to windows only. */
  | { type: "folders:update"; folders: FolderTree }
  | { type: "folders:sync"; replica: FolderReplica }
  /** A page of notes got its first words, lost its last, or its pinned lines changed. */
  /** `page`: that page's text came from a paired machine, so open windows read it again. */
  | { type: "notes:update"; notes: NotesIndex; page?: string }
  /** Between paired daemons only, both ways: one page of notes as this machine has it. `base`: the
   * text both machines last had in common, which it was written over. */
  | { type: "notes:page"; id: string; text: string; stamp: number; base?: string }
  | { type: "repo:diff"; sessionId: string; repoPath: string; diff: string; baseline: string }
  /** ui/dist was rebuilt; windows served from the daemon reload themselves. */
  | { type: "ui:build"; build: string }
  | { type: "peers:update"; peers: PeerStatus[] }
  /** Something under a folder a files pane is showing was made, changed, moved or removed. */
  | { type: "files:changed"; root: string };

export type ServerMessageOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;
export type ClientMessageOf<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>;
