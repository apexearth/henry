// The dialing side of a federation link: connects to a paired daemon, authenticates, then
// mirrors that daemon's sessions (tagged `peer`) and relays PTY traffic and requests for
// the windows attached here. When the link drops, its sessions leave the rail until it is
// back; nothing about them is persisted here, the peer's own DB has all of it.
import type { Attention, Flag, Note, RepoState, ServerMessage, Session, StateSnapshot, Topic, Usage } from "@henry/shared";
import { FED_VERSION, Handshake, fingerprint, isHello, proofsEqual, signTranscript, verifyTranscript, type Channel, type Derived, type IdentityKeys } from "./fed-crypto";
import type { FedRequest, FedResponse, PeerRecord } from "./federation";

/** A slice of a file read from a peer: base64 of it, in JSON, fits one 16 MB link frame. */
export const RELAYED_SLICE_BYTES = 8 * 1024 * 1024;
/** The most a file read in slices may come to: memory in the window that shows it, not the link. */
export const RELAYED_FILE_CAP = 1024 * 1024 * 1024;

/** What one daemon shows another: its own state minus config and window concerns. */
export type FedState = Omit<StateSnapshot, "config" | "uiBuild" | "peers" | "host" | "firstRun">;

export interface LinkDeps {
  /** Every window of this daemon, and nobody else (relayed messages must not fan back out). */
  toWindows(msg: ServerMessage): void;
  /** PTY traffic to the windows attached to one session. */
  publishSession(sessionId: string, msg: ServerMessage): void;
  /** The merged snapshot windows expect (server.buildState). */
  buildState(): StateSnapshot;
  /** Notes the peer holds; every machine keeps the same list (notes.ts). */
  mergeNotes(notes: unknown): void;
  /** Every note here, removed ones too: what the peer is sent when the link comes up. */
  localNotes(): Note[];
}

export interface LinkIdentity {
  identity: IdentityKeys;
  name: string;
}

type Status = "connecting" | "connected" | "offline";
type Handshaken = { ws: WebSocket; channel: Channel; theirName: string; theirKey: string };

const CONNECT_TIMEOUT_MS = 10_000;
const BACKOFF_MIN_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
const KEEP_FLAGS = 500;

/**
 * Open a socket to `url` and run the handshake as the client. `auth` pins a known identity;
 * `pair` proves a pairing code and accepts whatever identity answers (the caller stores it).
 */
async function dial(
  url: string,
  me: LinkIdentity,
  mode: { t: "auth"; publicKey: string } | { t: "pair"; code: string; listenUrl?: string },
): Promise<Handshaken> {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const hs = new Handshake("client", me.identity, me.name);
  let derived: Derived | undefined;
  let theirHello: ReturnType<Handshake["hello"]> | undefined;
  return new Promise<Handshaken>((resolve, reject) => {
    const timer = setTimeout(() => fail(new Error("handshake timeout")), CONNECT_TIMEOUT_MS);
    let done = false;
    // Reject before closing: Bun runs onclose synchronously inside close(), and that must
    // not overwrite the real reason with "closed (1000)".
    const fail = (e: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(e);
      try {
        ws.close();
      } catch {}
    };
    ws.onerror = () => fail(new Error(`cannot reach ${url}`));
    ws.onclose = (ev) => fail(new Error(ev.reason || `closed (${ev.code})`));
    ws.onopen = () => ws.send(JSON.stringify(hs.hello()));
    ws.onmessage = (ev) => {
      try {
        if (typeof ev.data === "string") {
          if (derived) throw new Error("second hello");
          const m = JSON.parse(ev.data);
          if (!isHello(m)) throw new Error("bad hello");
          if (m.v !== FED_VERSION) throw new Error(`peer speaks protocol v${m.v}, this daemon v${FED_VERSION}`);
          if (mode.t === "auth" && m.id !== mode.publicKey) throw new Error(`identity changed: ${fingerprint(m.id)} is not the paired ${fingerprint(mode.publicKey)}`);
          theirHello = m;
          derived = hs.derive(m);
          const sig = signTranscript(me.identity, "client", derived.transcript);
          const auth =
            mode.t === "auth" ? { t: "auth", sig } : { t: "pair", sig, proof: derived.pairProof(mode.code, "client").toString("base64url"), listenUrl: mode.listenUrl };
          ws.send(derived.channel.seal(auth));
          return;
        }
        if (!derived || !theirHello) throw new Error("binary before hello");
        const m = derived.channel.open(new Uint8Array(ev.data as ArrayBuffer)) as { t?: string; reason?: string; sig?: unknown; name?: string; proof?: unknown };
        if (m.t === "err") throw new Error(m.reason || "refused");
        if (m.t !== "ok") throw new Error("expected ok");
        if (!verifyTranscript(theirHello.id, "server", derived.transcript, m.sig)) throw new Error("peer failed to prove its identity");
        // Whoever answered must hold the code too; otherwise we would pin a stranger's key.
        if (mode.t === "pair" && !proofsEqual(derived.pairProof(mode.code, "server"), m.proof)) throw new Error("the daemon at that address does not know this pairing code");
        clearTimeout(timer);
        done = true;
        ws.onerror = ws.onclose = ws.onmessage = null;
        resolve({ ws, channel: derived.channel, theirName: typeof m.name === "string" ? m.name : theirHello.name, theirKey: theirHello.id });
      } catch (e) {
        fail(e as Error);
      }
    };
  });
}

export class PeerLink {
  status: Status = "connecting";
  error?: string;
  readonly url: string;
  /** The peer's sessions, already tagged with `peer`. */
  sessions = new Map<string, Session>();
  repos: Record<string, RepoState[]> = {};
  flags: Flag[] = [];
  /** Live asks from the peer's sessions, tagged with `peer` like the sessions they name. */
  attention: Attention[] = [];
  /** The peer's whole usage: its rows and its own 7d window, which is not ours. */
  usage: Usage = { perSession: {}, updatedAt: 0 };
  /** The peer's open topics, tagged with `peer`: their coordinators and members run there. */
  topics: Topic[] = [];

  private ws?: WebSocket;
  private channel?: Channel;
  private closed = false;
  private backoff = BACKOFF_MIN_MS;
  private retry?: ReturnType<typeof setTimeout>;
  private attachWaiters = new Map<string, (data: string, exitCode?: number) => void>();
  private attachCount = new Map<string, number>();
  private createWaiters = new Map<string, (s: Session) => void>();
  private httpWaiters = new Map<string, (r: Extract<FedResponse, { type: "http:res" }>) => void>();

  constructor(
    readonly rec: PeerRecord,
    private readonly me: LinkIdentity,
    private readonly deps: LinkDeps,
    private readonly on: { onStatus(): void; onConnected(): void },
  ) {
    this.url = rec.url!;
  }

  /** One-shot: pair with the daemon at `url`. Resolves with its identity; the socket is closed. */
  static async pair(url: string, code: string, me: LinkIdentity, listenUrl: string | undefined): Promise<{ name: string; publicKey: string }> {
    const h = await dial(url, me, { t: "pair", code, listenUrl });
    try {
      h.ws.close();
    } catch {}
    return { name: h.theirName, publicKey: h.theirKey };
  }

  connect(): void {
    if (this.closed) return;
    this.setStatus("connecting");
    dial(this.url, this.me, { t: "auth", publicKey: this.rec.publicKey })
      .then((h) => this.attach_(h))
      .catch((e: Error) => this.lost(e.message));
  }

  private attach_(h: Handshaken): void {
    if (this.closed) {
      h.ws.close();
      return;
    }
    this.ws = h.ws;
    this.channel = h.channel;
    this.backoff = BACKOFF_MIN_MS;
    this.error = undefined;
    h.ws.onmessage = (ev) => {
      try {
        if (typeof ev.data === "string") throw new Error("text frame after handshake");
        this.handle(this.channel!.open(new Uint8Array(ev.data as ArrayBuffer)) as FedResponse);
      } catch (e) {
        console.error(`[fed] ${this.rec.name}: ${(e as Error).message}`);
        h.ws.close();
      }
    };
    h.ws.onclose = (ev) => this.lost(ev.reason || "connection closed");
    h.ws.onerror = () => h.ws.close();
    this.setStatus("connected");
    this.on.onConnected();
    // Its notes arrive with its state; ours go the other way, which a link that only one side
    // dials is the sole way to send.
    this.send({ type: "notes:merge", notes: this.deps.localNotes() });
    console.log(`[fed] connected to ${this.rec.name} at ${this.url}`);
  }

  private lost(why: string): void {
    const had = this.status === "connected";
    this.ws = undefined;
    this.channel = undefined;
    this.error = why;
    const gone = this.sessions.size > 0;
    this.sessions.clear();
    this.repos = {};
    this.flags = [];
    this.attention = [];
    this.usage = { perSession: {}, updatedAt: 0 };
    const hadTopics = this.topics.length > 0;
    this.topics = [];
    for (const w of this.httpWaiters.values()) w({ type: "http:res", id: "", status: 502, contentType: "application/json", body: JSON.stringify({ error: `${this.rec.name}: ${why}` }) });
    this.httpWaiters.clear();
    this.attachWaiters.clear();
    this.attachCount.clear();
    this.createWaiters.clear();
    if (this.closed) return;
    if (had) console.error(`[fed] lost ${this.rec.name}: ${why}`);
    this.setStatus("offline");
    if (gone || hadTopics) this.deps.toWindows({ type: "state", ...this.deps.buildState() });
    this.retry = setTimeout(() => this.connect(), this.backoff);
    this.backoff = Math.min(this.backoff * 2, BACKOFF_MAX_MS);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.retry);
    const ws = this.ws;
    this.ws = undefined;
    try {
      ws?.close(1000, "link closed");
    } catch {}
    const gone = this.sessions.size > 0 || this.topics.length > 0;
    this.sessions.clear();
    this.topics = [];
    if (gone) this.deps.toWindows({ type: "state", ...this.deps.buildState() });
  }

  private setStatus(s: Status): void {
    if (this.status === s) return;
    this.status = s;
    this.on.onStatus();
  }

  send(msg: FedRequest): void {
    if (this.ws?.readyState === 1 && this.channel) this.ws.send(this.channel.seal(msg));
  }

  private tag(s: Session): Session {
    return { ...s, peer: this.rec.name };
  }

  private tagTopics(topics: Topic[]): Topic[] {
    return topics.map((t) => ({ ...t, peer: this.rec.name }));
  }

  private tagAsk(a: Attention): Attention {
    return { ...a, peer: this.rec.name };
  }

  private handle(m: FedResponse): void {
    switch (m.type) {
      case "state": {
        this.sessions = new Map(m.sessions.map((s) => [s.id, this.tag(s)]));
        this.repos = m.repos;
        this.flags = m.flags;
        // A peer from before asks existed sends none; treat that as "nothing to show".
        this.attention = (m.attention ?? []).map((a) => this.tagAsk(a));
        this.usage = m.usage;
        // Merged into our own list, which windows get from us like any other change.
        if (m.notes) this.deps.mergeNotes(m.notes);
        // A peer from before topics sends none.
        this.topics = this.tagTopics(m.topics ?? []);
        this.deps.toWindows({ type: "state", ...this.deps.buildState() });
        return;
      }
      case "session:update": {
        const session = this.tag(m.session);
        this.sessions.set(session.id, session);
        const waiter = m.requestId !== undefined ? this.createWaiters.get(m.requestId) : undefined;
        if (waiter) {
          this.createWaiters.delete(m.requestId!);
          waiter(session);
        } else this.deps.toWindows({ type: "session:update", session });
        return;
      }
      case "pty:data":
      case "pty:exit":
        this.deps.publishSession(m.sessionId, m);
        return;
      case "pty:scrollback": {
        const w = m.reqId !== undefined ? this.attachWaiters.get(m.reqId) : undefined;
        if (!w) return;
        this.attachWaiters.delete(m.reqId!);
        w(m.data, m.exitCode);
        return;
      }
      case "repos:update":
        this.repos = { ...this.repos, [m.sessionId]: m.repos };
        this.deps.toWindows(m);
        return;
      case "usage:update":
        this.usage = m.usage;
        this.deps.toWindows({ type: "usage:update", usage: this.deps.buildState().usage });
        return;
      case "usage:session":
        this.usage = {
          ...this.usage,
          perSession: { ...this.usage.perSession, [m.sessionId]: m.usage },
          updatedAt: Math.max(this.usage.updatedAt, m.updatedAt),
        };
        this.deps.toWindows(m);
        return;
      case "flag":
        this.flags = [m.flag, ...this.flags.filter((f) => f.id !== m.flag.id)].slice(0, KEEP_FLAGS);
        this.deps.toWindows(m);
        return;
      case "attention:update": {
        const ask = this.tagAsk(m.attention);
        this.attention = ask.done ? this.attention.filter((a) => a.id !== ask.id) : [...this.attention.filter((a) => a.id !== ask.id), ask];
        this.deps.toWindows({ type: "attention:update", attention: ask });
        return;
      }
      case "topics:update":
        this.topics = this.tagTopics(m.topics);
        // A window replaces its whole list, so it gets every machine's.
        this.deps.toWindows({ type: "topics:update", topics: this.deps.buildState().topics ?? [] });
        return;
      case "notes:update":
        this.deps.mergeNotes(m.notes);
        return;
      case "notify":
        this.deps.toWindows({ type: "notify", notice: { ...m.notice, peer: this.rec.name } });
        return;
      case "event":
      case "repo:diff":
        this.deps.toWindows(m);
        return;
      case "http:res": {
        const w = this.httpWaiters.get(m.id);
        if (w) {
          this.httpWaiters.delete(m.id);
          w(m);
        }
        return;
      }
      case "peers:update":
      case "ui:build":
        return;
    }
  }

  /** Scrollback for one window; live output for the session keeps flowing while any window is attached. */
  attach(sessionId: string, cb: (data: string, exitCode?: number) => void): void {
    const reqId = crypto.randomUUID();
    this.attachWaiters.set(reqId, cb);
    this.attachCount.set(sessionId, (this.attachCount.get(sessionId) ?? 0) + 1);
    this.send({ type: "attach", sessionId, reqId });
  }

  detach(sessionId: string): void {
    const n = (this.attachCount.get(sessionId) ?? 1) - 1;
    if (n > 0) {
      this.attachCount.set(sessionId, n);
      return;
    }
    this.attachCount.delete(sessionId);
    this.send({ type: "detach", sessionId });
  }

  create(msg: Extract<FedRequest, { type: "session:create" }>, cb: (s: Session) => void): void {
    const requestId = msg.requestId ?? crypto.randomUUID();
    this.createWaiters.set(requestId, cb);
    this.send({ ...msg, requestId, peer: undefined });
  }

  markRead(ids: string[]): void {
    this.flags = this.flags.map((f) => (ids.includes(f.id) ? { ...f, read: true } : f));
    this.send({ type: "flags:markRead", ids });
  }

  /** You answered an ask raised over there; the peer clears it and its session is told. */
  answerAttention(id: string): void {
    this.attention = this.attention.filter((a) => a.id !== id);
    this.send({ type: "attention:answered", id });
  }

  /** Run an /api/* request on the peer. `path` includes the query string. A JSON body is text;
   * anything else goes as `bytes` with its type. */
  http(method: string, path: string, body?: string | { bytes: Uint8Array; contentType: string }): Promise<Response> {
    return new Promise((resolve) => {
      if (this.status !== "connected") {
        resolve(new Response(JSON.stringify({ error: `${this.rec.name} is ${this.status}` }), { status: 502, headers: { "content-type": "application/json" } }));
        return;
      }
      const id = crypto.randomUUID();
      this.httpWaiters.set(id, (r) => {
        const headers: Record<string, string> = { "content-type": r.contentType };
        if (r.size !== undefined) headers["x-henry-size"] = String(r.size);
        resolve(new Response(r.bytes !== undefined ? Buffer.from(r.bytes, "base64") : r.body, { status: r.status, headers }));
      });
      if (typeof body === "object") this.send({ type: "http", id, method, path, bytes: Buffer.from(body.bytes).toString("base64"), contentType: body.contentType });
      else this.send({ type: "http", id, method, path, body });
    });
  }

  /** A file's bytes from the peer, of any size up to RELAYED_FILE_CAP: asked for a slice at a
   * time, since a whole file has to fit one frame, and handed on as one body while the rest
   * comes. A peer too old to slice ignores the ask and answers whole, up to its own cap. */
  async bytes(path: string): Promise<Response> {
    const at = (offset: number) => this.http("GET", `/api/file/bytes?${new URLSearchParams({ path, offset: String(offset), length: String(RELAYED_SLICE_BYTES) })}`);
    const first = await at(0);
    const total = Number(first.headers.get("x-henry-size"));
    if (!first.ok || !first.headers.has("x-henry-size") || !Number.isSafeInteger(total)) return first;
    if (total > RELAYED_FILE_CAP) return Response.json({ error: `${total} bytes, over the ${RELAYED_FILE_CAP} a relayed file carries` }, { status: 413 });
    const head = new Uint8Array(await first.arrayBuffer());
    const headers = { "content-type": "application/octet-stream", "cache-control": "no-store" };
    if (head.length >= total) return new Response(head, { headers });
    let offset = head.length;
    const name = this.rec.name;
    return new Response(
      new ReadableStream<Uint8Array>({
        start: (c) => c.enqueue(head),
        pull: async (c) => {
          const r = await at(offset);
          const next = r.ok ? new Uint8Array(await r.arrayBuffer()) : undefined;
          // A file that shrank or vanished mid-read would otherwise ask for the same slice forever.
          if (!next?.length) return c.error(new Error(`${name}: ${r.status} reading ${path} at byte ${offset}`));
          offset += next.length;
          c.enqueue(next);
          if (offset >= total) c.close();
        },
      }),
      { headers },
    );
  }
}
