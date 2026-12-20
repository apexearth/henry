// Federation: the handshake primitives, then two throwaway daemons (alpha, beta) under
// scratch homes on loopback ports that pair, relay a session from beta into alpha's state,
// drive its PTY through alpha, proxy /api/*, and part ways. Never touches ~/.henry or :14711.
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, FederationStatus, ServerMessage, StateSnapshot } from "@henry/shared";
import { Channel, Handshake, fingerprint, isHello, newIdentity, newPairingCode, normalizeCode, proofsEqual, signTranscript, verifyTranscript, type Derived, type IdentityKeys } from "../src/fed-crypto";
import { stopSessiond, waitFor } from "./sessiond-helper";
import { echoExpr, isWindows, testShell } from "./shell";

describe("fed-crypto", () => {
  const a = newIdentity();
  const b = newIdentity();

  test("both sides derive the same channel and can talk both ways", () => {
    const hc = new Handshake("client", a, "alpha");
    const hs = new Handshake("server", b, "beta");
    const dc = hc.derive(hs.hello());
    const ds = hs.derive(hc.hello());
    expect(dc.transcript.equals(ds.transcript)).toBe(true);
    const frame = dc.channel.seal({ hi: 1 });
    expect(ds.channel.open(frame)).toEqual({ hi: 1 });
    expect(dc.channel.open(ds.channel.seal(["back"]))).toEqual(["back"]);
    // Replay: the same frame again is out of order.
    expect(() => ds.channel.open(frame)).toThrow();
    // Tampering fails the tag.
    const bad = dc.channel.seal({ x: 2 });
    bad[bad.length - 1] ^= 1;
    expect(() => ds.channel.open(bad)).toThrow();
  });

  test("a different ephemeral key on one side (a man in the middle) breaks the transcript", () => {
    const hc = new Handshake("client", a, "alpha");
    const hs = new Handshake("server", b, "beta");
    const mitm = new Handshake("server", b, "beta");
    const dc = hc.derive(mitm.hello());
    const ds = hs.derive(hc.hello());
    expect(dc.transcript.equals(ds.transcript)).toBe(false);
    const sig = signTranscript(a, "client", dc.transcript);
    expect(verifyTranscript(a.publicKey, "client", ds.transcript, sig)).toBe(false);
  });

  test("signatures bind identity, role and transcript", () => {
    const hc = new Handshake("client", a, "alpha");
    const hs = new Handshake("server", b, "beta");
    const { transcript } = hc.derive(hs.hello());
    const sig = signTranscript(a, "client", transcript);
    expect(verifyTranscript(a.publicKey, "client", transcript, sig)).toBe(true);
    expect(verifyTranscript(b.publicKey, "client", transcript, sig)).toBe(false);
    expect(verifyTranscript(a.publicKey, "server", transcript, sig)).toBe(false);
    expect(verifyTranscript(a.publicKey, "client", transcript, "nope")).toBe(false);
    expect(verifyTranscript(a.publicKey, "client", transcript, 42)).toBe(false);
  });

  test("pairing proof needs the shared secret and the exact code", () => {
    const hc = new Handshake("client", a, "alpha");
    const hs = new Handshake("server", b, "beta");
    const dc = hc.derive(hs.hello());
    const ds = hs.derive(hc.hello());
    const code = newPairingCode();
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect(normalizeCode(code.toLowerCase().replace(/-/g, " "))).toBe(code.replace(/-/g, ""));
    const proof = dc.pairProof(code, "client").toString("base64url");
    expect(proofsEqual(ds.pairProof(code, "client"), proof)).toBe(true);
    expect(proofsEqual(ds.pairProof(newPairingCode(), "client"), proof)).toBe(false);
    const other = new Handshake("server", b, "beta").derive(hc.hello());
    expect(proofsEqual(other.pairProof(code, "client"), proof)).toBe(false);
    // The listener's proof is a different value: the joiner's cannot be echoed back as it.
    expect(proofsEqual(ds.pairProof(code, "server"), proof)).toBe(false);
    expect(proofsEqual(dc.pairProof(code, "server"), ds.pairProof(code, "server").toString("base64url"))).toBe(true);
  });

  test("fingerprints are stable and short", () => {
    expect(fingerprint(a.publicKey)).toBe(fingerprint(a.publicKey));
    expect(fingerprint(a.publicKey)).toMatch(/^[0-9a-f]{4}( [0-9a-f]{4}){3}$/);
    expect(fingerprint(a.publicKey)).not.toBe(fingerprint(b.publicKey));
    expect(new Channel(Buffer.alloc(32, 1), Buffer.alloc(32, 2)).seal("x").length).toBeGreaterThan(28);
  });
});

// ---- two daemons ----

const daemonDir = join(import.meta.dir, "..");
const usedPorts = new Set<number>();
const randomPort = () => {
  let p: number;
  do p = 48000 + Math.floor(Math.random() * 500);
  while (usedPorts.has(p));
  usedPorts.add(p);
  return p;
};

interface Daemon {
  name: string;
  home: string;
  port: number;
  fedPort: number;
  base: string;
  proc: ReturnType<typeof Bun.spawn>;
}
const daemons: Daemon[] = [];

/** A `claude` that only waits, first on the daemons' PATH: a topic starts its coordinator as a
 * Claude session, and a test must not launch the real one. */
const fakeBin = mkdtempSync(join(tmpdir(), "henry-fed-bin-"));
if (isWindows) writeFileSync(join(fakeBin, "claude.cmd"), "@ping -n 600 127.0.0.1 >nul\r\n");
else {
  writeFileSync(join(fakeBin, "claude"), "#!/bin/sh\nsleep 600\n");
  chmodSync(join(fakeBin, "claude"), 0o755);
}
const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
const fakePath = `${fakeBin}${isWindows ? ";" : ":"}${process.env[pathKey] ?? ""}`;

async function startDaemon(name: string): Promise<Daemon> {
  const home = mkdtempSync(join(tmpdir(), `henry-fed-${name}-`));
  const port = randomPort();
  const fedPort = randomPort();
  writeFileSync(join(home, "config.json"), JSON.stringify({ host: name, federation: { listen: "127.0.0.1", port: fedPort } }));
  const proc = Bun.spawn(["bun", "src/index.ts", "start"], {
    cwd: daemonDir,
    env: { ...process.env, [pathKey]: fakePath, HENRY_NO_PUBLIC_LISTENERS: "1", HENRY_HOME: home, HENRY_PORT: String(port) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const drain = async (s: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
    for await (const chunk of s) if (process.env.HENRY_TEST_VERBOSE) to.write(chunk);
  };
  void drain(proc.stdout as ReadableStream<Uint8Array>, process.stdout);
  void drain(proc.stderr as ReadableStream<Uint8Array>, process.stderr);
  const d: Daemon = { name, home, port, fedPort, base: `http://127.0.0.1:${port}`, proc };
  daemons.push(d);
  await waitFor(`daemon ${name}`, async () => {
    try {
      return (await fetch(`${d.base}/api/state`)).ok || undefined;
    } catch {
      return undefined;
    }
  }, 15000);
  return d;
}

const state = (d: Daemon) => fetch(`${d.base}/api/state`).then((r) => r.json()) as Promise<StateSnapshot>;
const fedStatus = (d: Daemon) => fetch(`${d.base}/api/federation/status`).then((r) => r.json()) as Promise<FederationStatus>;
const post = (d: Daemon, path: string, body: unknown = {}) =>
  fetch(`${d.base}${path}`, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });

class Win {
  inbox: ServerMessage[] = [];
  ws!: WebSocket;
  output = new Map<string, string>();
  async open(d: Daemon): Promise<this> {
    this.ws = new WebSocket(`ws://127.0.0.1:${d.port}/ws`);
    this.ws.onmessage = (e) => {
      const m = JSON.parse(String(e.data)) as ServerMessage;
      if (m.type === "pty:data") this.output.set(m.sessionId, (this.output.get(m.sessionId) ?? "") + m.data);
      this.inbox.push(m);
    };
    await new Promise<void>((res, rej) => {
      this.ws.onopen = () => res();
      this.ws.onerror = (e) => rej(e);
    });
    await this.next("state");
    return this;
  }
  send(m: ClientMessage): void {
    this.ws.send(JSON.stringify(m));
  }
  next<T extends ServerMessage["type"]>(type: T, pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, ms = 10000) {
    return waitFor(type, () => {
      const i = this.inbox.findIndex((m) => m.type === type && pred(m as Extract<ServerMessage, { type: T }>));
      return i >= 0 ? (this.inbox.splice(i, 1)[0] as Extract<ServerMessage, { type: T }>) : undefined;
    }, ms);
  }
  seen(id: string, needle: string, ms = 10000) {
    return waitFor(`output ${needle}`, () => ((this.output.get(id) ?? "").includes(needle) ? true : undefined), ms);
  }
  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

/**
 * A daemon dialed in to `url` as `me`, speaking the wire protocol directly (what a peer's
 * daemon would send). Lets a test send frames no well-behaved daemon emits.
 */
async function rawPeer(url: string, me: IdentityKeys, name: string): Promise<{ send(m: unknown): void; next(type: string, ms?: number): Promise<Record<string, unknown> | undefined>; close(): void }> {
  const ws = new WebSocket(url);
  ws.binaryType = "arraybuffer";
  const hs = new Handshake("client", me, name);
  const inbox: Record<string, unknown>[] = [];
  let derived: Derived | undefined;
  await new Promise<void>((resolve, reject) => {
    ws.onerror = () => reject(new Error(`cannot reach ${url}`));
    ws.onclose = (ev) => reject(new Error(ev.reason || `closed (${ev.code})`));
    ws.onopen = () => ws.send(JSON.stringify(hs.hello()));
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") {
        const m = JSON.parse(ev.data);
        if (!isHello(m)) return reject(new Error("bad hello"));
        derived = hs.derive(m);
        ws.send(derived.channel.seal({ t: "auth", sig: signTranscript(me, "client", derived.transcript) }));
        return;
      }
      const m = derived!.channel.open(new Uint8Array(ev.data as ArrayBuffer)) as Record<string, unknown>;
      if (m.t === "err") return reject(new Error(String(m.reason)));
      if (m.t === "ok") return resolve();
      inbox.push(m);
    };
  });
  ws.onclose = null;
  return {
    send: (m) => ws.send(derived!.channel.seal(m)),
    next: (type, ms = 1500) =>
      waitFor(type, () => {
        const i = inbox.findIndex((m) => m.type === type);
        return i >= 0 ? inbox.splice(i, 1)[0] : undefined;
      }, ms).catch(() => undefined),
    close: () => ws.close(),
  };
}

/** A listener that runs the handshake correctly but accepts any pairing: it never saw the code. */
function fakeListener(): { port: number; stop(): void } {
  const id = newIdentity();
  const srv = Bun.serve<{ hs: Handshake; derived?: Derived }>({
    hostname: "127.0.0.1",
    port: randomPort(),
    fetch(req, s) {
      return s.upgrade(req, { data: { hs: new Handshake("server", id, "impostor") } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      message(ws, raw) {
        if (typeof raw === "string") {
          const m = JSON.parse(raw);
          ws.send(JSON.stringify(ws.data.hs.hello()));
          ws.data.derived = ws.data.hs.derive(m);
          return;
        }
        const d = ws.data.derived!;
        d.channel.open(raw as Uint8Array);
        ws.send(d.channel.seal({ t: "ok", name: "impostor", sig: signTranscript(id, "server", d.transcript) }));
      },
    },
  });
  return { port: srv.port!, stop: () => srv.stop(true) };
}

afterAll(async () => {
  for (const d of daemons) {
    try {
      d.proc.kill();
      await d.proc.exited;
    } catch {}
  }
  for (const d of daemons) {
    await stopSessiond(d.home);
    rmSync(d.home, { recursive: true, force: true });
  }
  rmSync(fakeBin, { recursive: true, force: true });
});

/** A statusline body with a context reading: `pct` percent of a 200k window. */
function statuslinePayload(claudeId: string, pct: number, sevenDayPct?: number): Record<string, unknown> {
  return {
    hook_event_name: "Status",
    session_id: claudeId,
    model: { id: "claude-opus-5", display_name: "Opus" },
    cost: { total_cost_usd: 1 },
    context_window: { total_input_tokens: 1000, total_output_tokens: 100, context_window_size: 200000, used_percentage: pct },
    ...(sevenDayPct === undefined ? {} : { rate_limits: { seven_day: { used_percentage: sevenDayPct } } }),
  };
}

describe("two daemons", () => {
  let alpha: Daemon;
  let beta: Daemon;
  let betaSession = "";

  test("both listen on loopback with their own identity, 0600 on disk", async () => {
    [alpha, beta] = await Promise.all([startDaemon("alpha"), startDaemon("beta")]);
    const [sa, sb] = await Promise.all([fedStatus(alpha), fedStatus(beta)]);
    expect(sa.listening).toEqual({ address: "127.0.0.1", port: alpha.fedPort });
    expect(sb.listening).toEqual({ address: "127.0.0.1", port: beta.fedPort });
    expect(sa.fingerprint).not.toBe(sb.fingerprint);
    expect(sa.peers).toEqual([]);
    // Windows has no POSIX mode bits to check.
    if (process.platform !== "win32") expect(statSync(join(alpha.home, "federation.json")).mode & 0o777).toBe(0o600);
    const s = await state(alpha);
    expect(s.host).toBe("alpha");
    expect(s.peers).toEqual([]);
  }, 30000);

  test("pairing needs an open window and the right code; a wrong code is refused", async () => {
    const early = await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${beta.fedPort}`, code: "AAAA-AAAA-AAAA" });
    expect(early.status).toBe(502);
    expect(((await early.json()) as { error: string }).error).toContain("no pairing in progress");

    const { code } = (await (await post(beta, "/api/federation/pairing/start")).json()) as { code: string };
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);
    expect((await fedStatus(beta)).pairing?.code).toBe(code);

    const wrong = await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${beta.fedPort}`, code: "AAAA-AAAA-AAAA" });
    expect(wrong.status).toBe(502);
    expect(((await wrong.json()) as { error: string }).error).toContain("wrong pairing code");
    expect((await fedStatus(alpha)).peers).toEqual([]);

    const ok = await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${beta.fedPort}`, code: code.toLowerCase() });
    expect(ok.status).toBe(200);
    const { peer } = (await ok.json()) as { peer: { name: string; fingerprint: string; url: string } };
    expect(peer.name).toBe("beta");
    expect(peer.fingerprint).toBe((await fedStatus(beta)).fingerprint);
    expect(peer.url).toBe(`ws://127.0.0.1:${beta.fedPort}/fed`);
    // The code is spent.
    expect((await fedStatus(beta)).pairing).toBeUndefined();
    const again = await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${beta.fedPort}`, code });
    expect(again.status).toBe(502);
  }, 30000);

  test("links come up both ways: alpha dials beta, beta dials the url alpha advertised", async () => {
    await waitFor("alpha → beta", async () => ((await fedStatus(alpha)).peers[0]?.link === "connected" ? true : undefined));
    await waitFor("beta → alpha", async () => {
      const p = (await fedStatus(beta)).peers.find((x) => x.name === "alpha");
      return p?.link === "connected" && p.inbound ? true : undefined;
    });
    const sa = await fedStatus(alpha);
    expect(sa.peers[0]).toMatchObject({ name: "beta", link: "connected", inbound: true, enabled: true, sessions: 0 });
  }, 30000);

  test("a session on beta shows up in alpha tagged with the peer, and its terminal works through alpha", async () => {
    const wb = await new Win().open(beta);
    wb.send({ type: "session:create", cwd: beta.home, title: "on-beta", command: testShell.command, args: testShell.args, requestId: "b1" });
    const created = await wb.next("session:update", (m) => m.requestId === "b1");
    betaSession = created.session.id;
    expect(created.session.peer).toBeUndefined();
    expect(created.session.host).toBe("beta");

    const wa = await new Win().open(alpha);
    const relayed = await waitFor("session in alpha", async () => (await state(alpha)).sessions.find((s) => s.id === betaSession));
    expect(relayed.peer).toBe("beta");
    expect(relayed.host).toBe("beta");
    // The ConPTY build of the machine hosting the PTY travels with the session: the window
    // drawing it may be on another machine, and only the host knows. (One machine here, so
    // both daemons say the same thing; off Windows both say nothing.)
    expect(relayed.windowsBuild).toBe(created.session.windowsBuild);
    if (isWindows) expect(relayed.windowsBuild).toBeGreaterThan(0);
    expect(relayed.title).toBe("on-beta");
    expect((await fedStatus(alpha)).peers[0]?.sessions).toBe(1);
    // Beta's own view never carries a peer tag for its own session, and alpha's sessions are not on beta.
    expect((await state(beta)).sessions.find((s) => s.id === betaSession)?.peer).toBeUndefined();

    wa.send({ type: "attach", sessionId: betaSession });
    const sb = await wa.next("pty:scrollback", (m) => m.sessionId === betaSession);
    expect(typeof sb.data).toBe("string");
    wa.send({ type: "pty:resize", sessionId: betaSession, cols: 90, rows: 24 });
    wa.send({ type: "pty:input", sessionId: betaSession, data: echoExpr("fed", "40+2") });
    await wa.seen(betaSession, "fed-42");
    wa.send({ type: "pty:input", sessionId: betaSession, data: isWindows ? 'echo "size=$($host.UI.RawUI.WindowSize.Height) $($host.UI.RawUI.WindowSize.Width)"\r' : "echo size=$(stty size)\r" });
    await wa.seen(betaSession, "size=24 90");

    // A second window attaching gets its own scrollback with the echo in it.
    const wa2 = await new Win().open(alpha);
    wa2.send({ type: "attach", sessionId: betaSession });
    const sb2 = await wa2.next("pty:scrollback", (m) => m.sessionId === betaSession);
    expect(sb2.data).toContain("fed-42");
    wa2.send({ type: "detach", sessionId: betaSession });
    // The first window still streams after the second detached.
    wa.send({ type: "pty:input", sessionId: betaSession, data: echoExpr("still", "1+1") });
    await wa.seen(betaSession, "still-2");
    wa2.close();
    wa.close();
    wb.close();
  }, 30000);

  test("a window keeps the peer's usage when one of this daemon's own sessions reports its own", async () => {
    const wa = await new Win().open(alpha);
    wa.send({ type: "session:create", cwd: alpha.home, title: "on-alpha", command: testShell.command, args: testShell.args, requestId: "a1" });
    const local = (await wa.next("session:update", (m) => m.requestId === "a1")).session.id;

    await post(beta, "/statusline", { henrySession: betaSession, payload: statuslinePayload("beta-claude", 23) });
    const relayed = await wa.next("usage:update", (m) => m.usage.perSession[betaSession]?.contextTokens !== undefined);
    expect(relayed.usage.perSession[betaSession]?.contextTokens).toBe(46000);

    // alpha's own row lands next. What alpha sends a *peer* is its own rows alone, but what it
    // sends a window must cover every session in that window's rail: handed the local half,
    // the window would blank the context of everything federated until beta spoke again.
    await post(alpha, "/statusline", { henrySession: local, payload: statuslinePayload("alpha-claude", 50) });
    const after = await wa.next("usage:update", (m) => m.usage.perSession[local]?.contextTokens !== undefined);
    expect(after.usage.perSession[local]?.contextTokens).toBe(100000);
    expect(after.usage.perSession[betaSession]?.contextTokens).toBe(46000);

    // Each machine meters its own subscription, so a window is shown both machines' windows,
    // keyed by machine. A peer is still sent our own and no `hosts` at all: its own merge
    // names us, and trust is not transitive.
    await post(beta, "/statusline", { henrySession: betaSession, payload: statuslinePayload("beta-claude", 23, 80) });
    await post(alpha, "/statusline", { henrySession: local, payload: statuslinePayload("alpha-claude", 50, 20) });
    const windows = await wa.next("usage:update", (m) => m.usage.hosts?.alpha?.sevenDay !== undefined && m.usage.hosts?.beta?.sevenDay !== undefined);
    expect(windows.usage.hosts!.alpha!.sevenDay!.utilization).toBeCloseTo(0.2);
    expect(windows.usage.hosts!.beta!.sevenDay!.utilization).toBeCloseTo(0.8);
    // The flat window stays this daemon's own, so a peer reading it is reading alpha.
    expect(windows.usage.sevenDay!.utilization).toBeCloseTo(0.2);
    const onBeta = await state(beta);
    expect(onBeta.usage.hosts?.alpha?.sevenDay?.utilization).toBeCloseTo(0.2);
    expect(onBeta.usage.hosts?.beta?.sevenDay?.utilization).toBeCloseTo(0.8);

    // Put alpha back to no sessions of its own: what it relays is counted further down.
    wa.send({ type: "session:kill", sessionId: local });
    await wa.next("session:update", (m) => m.session.id === local && m.session.status === "exited");
    wa.send({ type: "session:kill", sessionId: local });
    await waitFor("alpha's own session dismissed", async () => ((await state(alpha)).sessions.some((x) => x.id === local) ? undefined : true));
    wa.close();
  }, 30000);

  test("/api/* for a peer's session is answered by the peer; federation endpoints never are", async () => {
    const files = (await (await fetch(`${alpha.base}/api/session/files?sessionId=${betaSession}`)).json()) as { sessionId: string; repos: unknown[] };
    expect(files.sessionId).toBe(betaSession);
    const repos = await fetch(`${alpha.base}/api/repos?peer=beta`);
    expect(repos.status).toBe(200);
    expect(Array.isArray(await repos.json())).toBe(true);
    const peek = (await (await fetch(`${alpha.base}/api/file?peer=beta&path=${encodeURIComponent(join(beta.home, "config.json"))}`)).json()) as { content: string };
    expect(peek.content).toContain('"host":"beta"');
    // Voice on alpha asks beta for its half of the picture; beta's voice being off is no bar.
    const slice = (await (await fetch(`${alpha.base}/api/voice/context?peer=beta`)).json()) as { sessions: { id: string; detail: string; activity: string }[]; repos: unknown[] };
    expect(slice.sessions.map((s) => s.id)).toContain(betaSession);
    expect(slice.sessions.find((s) => s.id === betaSession)?.detail).toContain("repos:");
    expect(Array.isArray(slice.repos)).toBe(true);
    const nope = await fetch(`${alpha.base}/api/repos?peer=gamma`);
    expect(nope.status).toBe(502);
    const forbidden = await fetch(`${alpha.base}/api/federation/status?peer=beta`);
    expect(forbidden.status).toBe(200);
    expect(((await forbidden.json()) as FederationStatus).name).toBe("alpha");
    // A peer is never handed the config (it can hold an API key) and may not change ours.
    const relayedState = (await (await fetch(`${alpha.base}/api/state?peer=beta`)).json()) as Record<string, unknown>;
    expect(relayedState.config).toBeUndefined();
    expect(Array.isArray(relayedState.sessions)).toBe(true);
    const write = await fetch(`${alpha.base}/api/config?peer=beta`, { method: "POST", body: JSON.stringify({ reposRoot: "/tmp" }), headers: { "content-type": "application/json" } });
    expect(write.status).toBe(403);
  }, 30000);

  test("an image for a peer's session crosses the link as bytes and lands on the peer", async () => {
    const image = new Uint8Array(70_000).map((_, i) => (i * 7) & 255);
    const res = await fetch(`${alpha.base}/api/attach?session=${betaSession}`, { method: "POST", body: image, headers: { "content-type": "image/png" } });
    expect(res.status).toBe(200);
    const { path } = (await res.json()) as { path: string };
    expect(path.startsWith(join(beta.home, "attachments", betaSession))).toBe(true);
    expect(new Uint8Array(readFileSync(path))).toEqual(image);
    const notImage = await fetch(`${alpha.base}/api/attach?session=${betaSession}`, { method: "POST", body: "{}", headers: { "content-type": "application/json" } });
    expect(notImage.status).toBe(415);
  }, 30000);

  test("a peer's model file crosses the link in slices, past what one frame holds", async () => {
    const model = new Uint8Array(20 * 1024 * 1024 + 123).map((_, i) => (i * 13) & 255);
    const path = join(beta.home, "part.stl");
    writeFileSync(path, model);
    const res = await fetch(`${alpha.base}/api/file/bytes?peer=beta&path=${encodeURIComponent(path)}`);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(model);
    // A small file is one slice.
    writeFileSync(path, model.subarray(0, 1000));
    expect(new Uint8Array(await (await fetch(`${alpha.base}/api/file/bytes?peer=beta&path=${encodeURIComponent(path)}`)).arrayBuffer())).toEqual(model.subarray(0, 1000));
  }, 60000);

  test("a session fetches a file from a paired machine onto its own: the other one is only read", async () => {
    const mcp = async (method: string, params: Record<string, unknown> = {}) =>
      ((await (await post(alpha, "/mcp?as=session", { jsonrpc: "2.0", id: 1, method, params })).json()) as { result: { tools?: { name: string }[]; content?: { text: string }[]; isError?: boolean } }).result;
    expect((await mcp("tools/list")).tools!.map((t) => t.name)).toContain("henry_fetch_file");
    const there = join(beta.home, "plan.bin");
    const bytes = new Uint8Array(300_000).map((_, i) => (i * 7) & 255);
    writeFileSync(there, bytes);
    const here = join(alpha.home, "fetched", "plan.bin");
    const fetchIt = (path: string) => mcp("tools/call", { name: "henry_fetch_file", arguments: { from: "beta", path, to: here } });
    const done = await fetchIt(there);
    expect(done.isError).toBeFalsy();
    expect(new Uint8Array(readFileSync(here))).toEqual(bytes);
    expect((await fetchIt(there)).content![0]!.text).toContain("already exists");
    rmSync(here);
    expect((await fetchIt(join(beta.home, "nope.bin"))).content![0]!.text).toContain("beta: not found");
  }, 30000);

  test("a session finds one on a paired machine and messages it; that machine names the sender and takes only its own", async () => {
    // Two Claude sessions (the waiting fake on PATH), one on each machine.
    const make = async (d: Daemon, title: string) => {
      const w = await new Win().open(d);
      w.send({ type: "session:create", cwd: d.home, title, requestId: title });
      const id = (await w.next("session:update", (m) => m.requestId === title)).session.id;
      w.close();
      return id;
    };
    const asker = await make(alpha, "asker");
    const helper = await make(beta, "helper");
    await waitFor("alpha sees helper", async () => (await state(alpha)).sessions.find((s) => s.id === helper));
    const mcp = async (name: string, args: Record<string, unknown>) =>
      ((await (await post(alpha, `/mcp?as=session&session=${asker}`, { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } })).json()) as { result: { content: { text: string }[]; isError?: boolean } }).result;

    const listed = await mcp("henry_sessions", { filter: "helper" });
    expect(listed.content[0]!.text).toContain(`"helper" [${helper.slice(0, 8)}] on beta`);
    // beta takes it into helper's mailbox; from there it is beta's to deliver.
    const sent = await mcp("henry_message", { to: helper, text: "where is the plan?" });
    expect(sent.isError).toBeFalsy();
    expect(sent.content[0]!.text).toContain(`beta has it for "helper" [${helper.slice(0, 8)}] on beta`);
    expect((await (await fetch(`${beta.base}/api/mail?sessionId=${helper}`)).json()) as unknown[]).toMatchObject([{ from: asker, fromMachine: "alpha", text: "where is the plan?", state: "waiting" }]);

    // Over the link, beta takes a message only for its own sessions; a window cannot send one.
    const alphaId = (JSON.parse(readFileSync(join(alpha.home, "federation.json"), "utf8")) as { identity: IdentityKeys }).identity;
    const asAlpha = await rawPeer((await fedStatus(alpha)).peers.find((p) => p.name === "beta")!.url!, alphaId, "alpha");
    asAlpha.send({ type: "http", id: "m1", method: "POST", path: "/api/message", body: JSON.stringify({ from: asker, to: asker, text: "loop" }) });
    expect(((await asAlpha.next("http:res", 5000)) as { status: number }).status).toBe(409);
    asAlpha.close();
    expect((await post(beta, "/api/message", { from: asker, to: helper, text: "hi" })).status).toBe(403);

    // Gone from both again, so what later tests count is theirs.
    for (const [d, id] of [[alpha, asker], [beta, helper]] as const) {
      const w = await new Win().open(d);
      w.send({ type: "session:kill", sessionId: id });
      await w.next("session:update", (m) => m.session.id === id && m.session.status === "exited");
      w.send({ type: "session:kill", sessionId: id });
      await waitFor("message test's session dismissed", async () => ((await state(d)).sessions.some((x) => x.id === id) ? undefined : true));
      w.close();
    }
  }, 30000);

  test("a listener that does not know the code cannot get itself paired", async () => {
    const fake = fakeListener();
    try {
      const before = (await fedStatus(alpha)).peers.length;
      const res = await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${fake.port}`, code: newPairingCode() });
      expect(res.status).toBe(502);
      expect(((await res.json()) as { error: string }).error).toContain("does not know this pairing code");
      expect((await fedStatus(alpha)).peers.length).toBe(before);
    } finally {
      fake.stop();
    }
  }, 30000);

  test("a peer cannot reach our other peers through us", async () => {
    // gamma pairs with alpha only. beta, dialed in to alpha, must not see or drive gamma.
    const gamma = await startDaemon("gamma");
    const { code } = (await (await post(gamma, "/api/federation/pairing/start")).json()) as { code: string };
    expect((await post(alpha, "/api/federation/pair", { address: `127.0.0.1:${gamma.fedPort}`, code })).status).toBe(200);
    await waitFor("alpha → gamma", async () => ((await fedStatus(alpha)).peers.find((p) => p.name === "gamma")?.link === "connected" ? true : undefined));
    const wg = await new Win().open(gamma);
    wg.send({ type: "session:create", cwd: gamma.home, title: "on-gamma", command: testShell.command, args: testShell.args, requestId: "g1" });
    const gammaSession = (await wg.next("session:update", (m) => m.requestId === "g1")).session.id;
    await waitFor("gamma's session in alpha", async () => (await state(alpha)).sessions.find((s) => s.id === gammaSession));

    const betaId = (JSON.parse(readFileSync(join(beta.home, "federation.json"), "utf8")) as { identity: IdentityKeys }).identity;
    const alphaUrl = (await fedStatus(beta)).peers.find((p) => p.name === "alpha")!.url!;
    const asBeta = await rawPeer(alphaUrl, betaId, "beta");
    // What alpha shows a peer is its own state: gamma's session is not in it.
    const shown = (await asBeta.next("state", 5000)) as { sessions: { id: string }[] };
    expect(shown.sessions.some((s) => s.id === gammaSession)).toBe(false);

    asBeta.send({ type: "session:create", peer: "gamma", cwd: gamma.home, title: "via-alpha", command: testShell.command, args: testShell.args, requestId: "x1" });
    asBeta.send({ type: "attach", sessionId: gammaSession, reqId: "x2" });
    asBeta.send({ type: "pty:input", sessionId: gammaSession, data: echoExpr("leaked", "5+5") });
    asBeta.send({ type: "http", id: "x3", method: "POST", path: `/api/attach?session=${gammaSession}`, bytes: Buffer.from("png").toString("base64"), contentType: "image/png" });
    expect(((await asBeta.next("http:res", 5000)) as { status: number }).status).toBe(403);
    expect(await asBeta.next("session:update")).toBeUndefined();
    expect(await asBeta.next("pty:scrollback")).toBeUndefined();
    // The channel itself is fine: a request for alpha's own state is answered.
    asBeta.send({ type: "state:request" });
    expect(await asBeta.next("state", 5000)).toBeDefined();
    expect((await state(gamma)).sessions.length).toBe(1);
    wg.send({ type: "attach", sessionId: gammaSession });
    await wg.next("pty:scrollback");
    wg.send({ type: "pty:input", sessionId: gammaSession, data: echoExpr("mine", "1+1") });
    await wg.seen(gammaSession, "mine-2");
    expect(wg.output.get(gammaSession)).not.toContain("leaked-10");
    // Gamma's topics are relayed to alpha's windows, but beta cannot make or close one through alpha.
    wg.send({ type: "topic:create", name: "gamma's" });
    const gTopic = await waitFor("gamma's topic in alpha", async () => (await state(alpha)).topics?.find((t) => t.peer === "gamma"));
    asBeta.send({ type: "topic:close", topicId: gTopic.id });
    asBeta.send({ type: "topic:create", name: "via-alpha", peer: "gamma" });
    asBeta.send({ type: "state:request" });
    await asBeta.next("state", 5000);
    expect((await state(gamma)).topics?.map((t) => t.name)).toEqual(["gamma's"]);
    asBeta.close();
    wg.close();
  }, 60000);

  test("a window on alpha makes a topic on beta and drives it there", async () => {
    const wa = await new Win().open(alpha);
    wa.send({ type: "topic:create", name: "fortress", peer: "beta" });
    const listed = await wa.next("topics:update", (m) => m.topics.some((t) => t.name === "fortress"));
    const topic = listed.topics.find((t) => t.name === "fortress")!;
    expect(topic.peer).toBe("beta");
    const onBeta = (await state(beta)).topics?.find((t) => t.id === topic.id);
    expect(onBeta?.peer).toBeUndefined();
    // Nothing was made here, and the coordinator runs on beta.
    expect((await state(alpha)).topics?.filter((t) => !t.peer)).toEqual([]);
    const coord = await waitFor("coordinator on beta", async () => (await state(beta)).sessions.find((s) => s.topicId === topic.id && s.coordinator));
    expect((await state(alpha)).sessions.find((s) => s.id === coord.id)?.peer).toBe("beta");

    wa.send({ type: "topic:brief", topicId: topic.id, brief: "goal: the fortress" });
    await wa.next("topics:update", (m) => m.topics.some((t) => t.id === topic.id && t.brief === "goal: the fortress"));
    expect((await state(beta)).topics?.find((t) => t.id === topic.id)?.brief).toBe("goal: the fortress");
    wa.send({ type: "topic:join", sessionId: betaSession, topicId: topic.id });
    await waitFor("beta's session joined", async () => ((await state(beta)).sessions.find((s) => s.id === betaSession)?.topicId === topic.id ? true : undefined));

    wa.send({ type: "topic:close", topicId: topic.id });
    await wa.next("topics:update", (m) => !m.topics.some((t) => t.id === topic.id));
    const after = await state(beta);
    expect(after.topics).toEqual([]);
    expect(after.sessions.find((s) => s.id === betaSession)?.topicId).toBeUndefined();
    await waitFor("coordinator exited", async () => ((await state(beta)).sessions.find((s) => s.id === coord.id)?.status !== "running" ? true : undefined));
    wa.close();
  }, 30000);

  test("a topic on alpha takes a session on beta: its prompts carry the brief, and the coordinator reads and reaches it", async () => {
    const wa = await new Win().open(alpha);
    wa.send({ type: "topic:create", name: "bridge" });
    const topic = (await wa.next("topics:update", (m) => m.topics.some((t) => t.name === "bridge" && !t.peer))).topics.find((t) => t.name === "bridge" && !t.peer)!;
    wa.send({ type: "topic:brief", topicId: topic.id, brief: "goal: across the bridge" });
    await waitFor("beta mirrors the brief", async () => ((await state(beta)).topics?.find((t) => t.id === topic.id)?.brief === "goal: across the bridge" ? true : undefined));

    // Asked on alpha, made on beta: a session's own machine records its topic.
    wa.send({ type: "topic:join", sessionId: betaSession, topicId: topic.id });
    await waitFor("beta's session in alpha's topic", async () => ((await state(beta)).sessions.find((s) => s.id === betaSession)?.topicId === topic.id ? true : undefined));
    await waitFor("alpha sees the member", async () => ((await state(alpha)).sessions.find((s) => s.id === betaSession)?.topicId === topic.id ? true : undefined));

    const hook = (event: string, extra: Record<string, unknown>) =>
      post(beta, "/hook", { henrySession: betaSession, henryHookEvent: event, payload: { session_id: "beta-claude", cwd: beta.home, hook_event_name: event, ...extra } });
    const answer = (await (await hook("UserPromptSubmit", { prompt: "what is the plan?" })).json()) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(answer.hookSpecificOutput?.additionalContext).toContain('topic "bridge"');
    expect(answer.hookSpecificOutput?.additionalContext).toContain("its coordinator runs on alpha");
    expect(answer.hookSpecificOutput?.additionalContext).toContain("goal: across the bridge");

    // What alpha's coordinator reads of it is built on beta, where its transcript and git are.
    const member = (await (await fetch(`${alpha.base}/api/topic/member?peer=beta&session=${betaSession}`)).json()) as { lines: string[] };
    expect(member.lines[0]).toContain(`[${betaSession.slice(0, 8)}]`);

    // A prompt from alpha's coordinator meets beta's checks over the link: one that does not say
    // whose it is goes nowhere. A window cannot send one at all.
    const alphaId = (JSON.parse(readFileSync(join(alpha.home, "federation.json"), "utf8")) as { identity: IdentityKeys }).identity;
    const betaUrl = (await fedStatus(alpha)).peers.find((p) => p.name === "beta")!.url!;
    const asAlpha = await rawPeer(betaUrl, alphaId, "alpha");
    asAlpha.send({ type: "http", id: "d1", method: "POST", path: "/api/topic/deliver", body: JSON.stringify({ topicId: topic.id, sessionId: betaSession, text: "unlabelled", send: false }) });
    const delivered = (await asAlpha.next("http:res", 5000)) as { status: number; body: string };
    expect(delivered.status).toBe(409);
    expect(delivered.body).toContain("label");
    asAlpha.close();
    expect((await post(beta, "/api/topic/deliver", { topicId: topic.id, sessionId: betaSession, text: '[from the "bridge" coordinator] hello' })).status).toBe(403);

    // Closing it on alpha takes beta's session out on beta.
    wa.send({ type: "topic:close", topicId: topic.id });
    await waitFor("beta's session out of the topic", async () => ((await state(beta)).sessions.find((s) => s.id === betaSession)?.topicId === undefined ? true : undefined));
    wa.close();
  }, 30000);

  test("notes are the same pages on both machines, and their sessions are shown them; no peer reads them over http", async () => {
    const wa = await new Win().open(alpha);
    wa.send({ type: "folder:create", id: "bridge-folder", name: "Bridge" });
    wa.send({ type: "folder:file", sessionId: betaSession, folderId: "bridge-folder" });
    await wa.next("folders:update", (m) => m.folders.filed[betaSession]?.folderId === "bridge-folder");
    const { pages } = (await (await fetch(`${alpha.base}/api/notes`)).json()) as { pages: { id: string; version: string }[] };
    const base = pages.find((p) => p.id === "bridge-folder")!.version;
    expect((await post(alpha, "/api/notes", { id: "bridge-folder", text: "the toll is two coins", base })).status).toBe(200);
    expect((await wa.next("notes:update")).notes["bridge-folder"]).toEqual({ pins: [] });
    const shown = await waitFor("beta's session is shown it", async () => {
      const r = await post(beta, "/hook", { henrySession: betaSession, henryHookEvent: "UserPromptSubmit", payload: { session_id: "beta-claude", cwd: beta.home, hook_event_name: "UserPromptSubmit", prompt: "hi" } });
      const text = ((await r.json()) as { hookSpecificOutput?: { additionalContext?: string } }).hookSpecificOutput?.additionalContext;
      return text?.includes("two coins") ? text : undefined;
    });
    // From beta's own copy of the page.
    expect(shown).toContain(beta.home);
    expect((await state(beta)).notes).toEqual({ "bridge-folder": { pins: [] } });
    // Written on beta, it is alpha's page too, and alpha's windows are told to read it again.
    const onBeta = ((await (await fetch(`${beta.base}/api/notes`)).json()) as { pages: { id: string; text: string; version: string }[] }).pages.find((p) => p.id === "bridge-folder")!;
    expect(onBeta.text).toBe("the toll is two coins");
    expect((await post(beta, "/api/notes", { id: "bridge-folder", text: "! the toll is three coins", base: onBeta.version })).status).toBe(200);
    expect((await wa.next("notes:update", (m) => m.page === "bridge-folder")).notes["bridge-folder"]).toEqual({ pins: ["the toll is three coins"] });
    const onAlpha = ((await (await fetch(`${alpha.base}/api/notes`)).json()) as { pages: { id: string; text: string; days: string[] }[] }).pages.find((p) => p.id === "bridge-folder")!;
    expect(onAlpha.text).toBe("! the toll is three coins");
    expect(onAlpha.days.length).toBeGreaterThan(0);

    const alphaId = (JSON.parse(readFileSync(join(alpha.home, "federation.json"), "utf8")) as { identity: IdentityKeys }).identity;
    const asAlpha = await rawPeer((await fedStatus(alpha)).peers.find((p) => p.name === "beta")!.url!, alphaId, "alpha");
    asAlpha.send({ type: "http", id: "n1", method: "GET", path: "/api/notes" });
    expect(((await asAlpha.next("http:res", 5000)) as { status: number }).status).toBe(403);
    // Asking for the state again gives a peer what it was given first: no config, folders or notes.
    asAlpha.send({ type: "state:request" });
    asAlpha.send({ type: "state:request" });
    for (let i = 0; i < 3; i++) {
      const given = await asAlpha.next("state", 5000);
      expect(given).toBeDefined();
      for (const key of ["config", "folders", "notes", "peers"]) expect(given).not.toHaveProperty(key);
    }
    asAlpha.close();
    wa.close();
  }, 30000);

  test("both machines keep the same folders: made, renamed, filed, deleted on either", async () => {
    const wa = await new Win().open(alpha);
    const wb = await new Win().open(beta);
    const on = (d: Daemon, what: string, ok: (f: StateSnapshot["folders"]) => boolean) => waitFor(what, async () => ok((await state(d)).folders) || undefined);
    wa.send({ type: "folder:create", id: "kept-on-both", name: "Kept" });
    wa.send({ type: "folder:create", id: "kept-inner-1", name: "Inner", parentId: "kept-on-both" });
    wa.send({ type: "folder:file", sessionId: betaSession, folderId: "kept-inner-1" });
    // A directory on beta, as alpha names it, is this machine's own on beta; alpha's own is "alpha" there.
    wa.send({ type: "folder:update", folderId: "kept-inner-1", cwd: beta.home, peer: "beta" });
    wa.send({ type: "folder:update", folderId: "kept-on-both", cwd: alpha.home });
    await on(beta, "beta has alpha's folders", (f) => f?.filed[betaSession]?.folderId === "kept-inner-1" && !!f.folders.find((x) => x.id === "kept-on-both")?.cwd && !!f.folders.find((x) => x.id === "kept-inner-1")?.cwd);
    const there = (await state(beta)).folders!;
    expect(there.folders.find((x) => x.id === "kept-inner-1")).toMatchObject({ name: "Inner", parentId: "kept-on-both", cwd: beta.home });
    expect(there.folders.find((x) => x.id === "kept-inner-1")!.peer).toBeUndefined();
    expect(there.folders.find((x) => x.id === "kept-on-both")).toMatchObject({ cwd: alpha.home, peer: "alpha" });

    wb.send({ type: "folder:update", folderId: "kept-on-both", name: "Kept on both" });
    wb.send({ type: "folder:create", id: "made-on-beta", name: "From beta" });
    await on(alpha, "alpha sees beta's rename and folder", (f) => f?.folders.find((x) => x.id === "kept-on-both")?.name === "Kept on both" && !!f.folders.find((x) => x.id === "made-on-beta"));
    wb.send({ type: "folder:delete", folderId: "kept-inner-1" });
    await on(alpha, "the delete reaches alpha, and the session moves up", (f) => !f?.folders.find((x) => x.id === "kept-inner-1") && f?.filed[betaSession]?.folderId === "kept-on-both");
    wa.send({ type: "folder:file", sessionId: betaSession, folderId: null });
    await on(beta, "taken out of folders on beta too", (f) => !!f && !f.filed[betaSession]);
    wa.close();
    wb.close();
  }, 30000);

  test("re-pointing a peer redials the new address without pairing again", async () => {
    const wrong = `127.0.0.1:${beta.fedPort + 1000}`;
    expect((await post(alpha, "/api/federation/peer/url", { name: "beta", address: wrong })).status).toBe(200);
    await waitFor("link dropped for the dead address", async () => {
      const p = (await fedStatus(alpha)).peers[0];
      return p?.url === `ws://${wrong}/fed` && p.link !== "connected" ? true : undefined;
    });
    expect((await post(alpha, "/api/federation/peer/url", { name: "beta", address: "not a host!" })).status).toBe(400);
    expect((await post(alpha, "/api/federation/peer/url", { name: "nobody", address: wrong })).status).toBe(404);
    // Back to the real port: the pinned key still matches, so it connects.
    expect((await post(alpha, "/api/federation/peer/url", { name: "beta", address: `ws://127.0.0.1:${beta.fedPort}/fed` })).status).toBe(200);
    await waitFor("link back up", async () => ((await fedStatus(alpha)).peers[0]?.link === "connected" ? true : undefined));
    expect((await state(alpha)).sessions.some((s) => s.id === betaSession)).toBe(true);
    // An empty address stops dialing; beta's own link to us is unaffected.
    expect((await post(alpha, "/api/federation/peer/url", { name: "beta", address: "" })).status).toBe(200);
    await waitFor("not dialing", async () => {
      const p = (await fedStatus(alpha)).peers[0];
      return p && !p.url && p.link === "off" ? true : undefined;
    });
    expect(readFileSync(join(alpha.home, "federation.json"), "utf8")).not.toContain(`${beta.fedPort}/fed`);
    expect((await post(alpha, "/api/federation/peer/url", { name: "beta", address: `127.0.0.1:${beta.fedPort}` })).status).toBe(200);
    await waitFor("link back up again", async () => ((await fedStatus(alpha)).peers[0]?.link === "connected" ? true : undefined));
  }, 30000);

  test("killing through alpha ends the session on beta; forgetting the peer drops its sessions", async () => {
    const wa = await new Win().open(alpha);
    wa.send({ type: "session:kill", sessionId: betaSession });
    const ended = await wa.next("session:update", (m) => m.session.id === betaSession && m.session.status === "exited");
    expect(ended.session.peer).toBe("beta");
    expect((await state(beta)).sessions.find((s) => s.id === betaSession)?.status).toBe("exited");

    expect((await post(alpha, "/api/federation/peer/forget", { name: "beta" })).status).toBe(200);
    await wa.next("peers:update", (m) => !m.peers.some((p) => p.name === "beta"));
    expect((await state(alpha)).sessions.find((s) => s.id === betaSession)).toBeUndefined();
    // Beta still remembers alpha but can no longer connect: alpha refuses the unknown key.
    await waitFor("beta's redial refused as unpaired", async () => {
      const p = (await fedStatus(beta)).peers.find((x) => x.name === "alpha");
      return p && p.link !== "connected" && !p.inbound && p.error?.includes("not paired") ? true : undefined;
    });
    wa.close();
  }, 30000);
});
