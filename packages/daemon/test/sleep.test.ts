// Sessions with nothing going on are put to sleep and come back when typed into (src/sleep.ts).
//
// The decision is tested on its own; the rest boots a daemon under a scratch HENRY_HOME on a random
// port with a fake `claude` first on its PATH (fake-claude.mjs), so no real Claude Code runs. Never
// touches ~/.henry or :14711. Run: bun test test/sleep.test.ts
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { ClientMessage, ServerMessage, Session, StateSnapshot } from "@henry/shared";
import { pidAlive, readSessiondInfo, rmScratch, stopSessiond, waitFor } from "./sessiond-helper";
import { isWindows } from "./shell";

const unitHome = mkdtempSync(join(tmpdir(), "henry-sleep-unit-"));
process.env.HENRY_HOME = join(unitHome, "home");
process.env.HENRY_PORT = "0";
// Imported after HENRY_HOME is set (static imports would hoist above the assignment).
const sleep = await import("../src/sleep");
const activity = await import("../src/activity");
const { sessions } = await import("../src/sessions");

const MIN = 60_000;
const HOUR = 60 * MIN;
const NOW = 1_800_000_000_000;

function candidate(over: Partial<Session> = {}, facts: Partial<import("../src/activity").SleepFacts> = {}, rest: Partial<import("../src/sleep").Candidate> = {}) {
  const session: Session = {
    id: "s1",
    claudeSessionId: "s1",
    cwd: "/x",
    title: "x",
    createdAt: NOW - 3 * HOUR,
    status: "running",
    kind: "claude",
    command: isWindows ? "C:/bin/claude.exe" : "/bin/claude",
    activity: "idle",
    ...over,
  };
  return { session, facts: { turnEndedAt: NOW - 61 * MIN, compacting: false, openTasks: 0, scheduled: false, ...facts }, asking: false, queued: 0, draft: false, unread: false, ...rest };
}

describe("sleepy", () => {
  test("a session whose turn has been over for the hour, with nothing open, sleeps", () => {
    expect(sleep.sleepy(candidate(), HOUR, NOW)).toBe(true);
    expect(sleep.sleepy(candidate({ activity: "waiting" }), HOUR, NOW)).toBe(true);
  });

  test("not before the hour, counted from the turn, your last key or your last look", () => {
    expect(sleep.sleepy(candidate({}, { turnEndedAt: NOW - 59 * MIN }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ lastInputAt: NOW - 10 * MIN }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ lastSeenAt: NOW - MIN }), HOUR, NOW)).toBe(false);
  });

  test("never while something is going on in it or on its way to it", () => {
    for (const activity of ["working", "needsInput", "background", undefined] as const) expect(sleep.sleepy(candidate({ activity }), HOUR, NOW)).toBe(false);
    // An idle that is a silent turn, not a finished one, has no end.
    expect(sleep.sleepy(candidate({}, { turnEndedAt: undefined }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, { compacting: true }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, { openTasks: 1 }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, { scheduled: true }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, {}, { asking: true }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, {}, { queued: 1 }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({}, {}, { draft: true }), HOUR, NOW)).toBe(false);
    // After a restart, until its transcript has said what it left running.
    expect(sleep.sleepy(candidate({}, {}, { unread: true }), HOUR, NOW)).toBe(false);
  });

  test("only Henry's own Claude sessions, here, awake, and only when sleeping is on", () => {
    expect(sleep.sleepy(candidate({ kind: "shell" }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ command: "external" }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ claudeSessionId: undefined }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ peer: "mac" }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ asleepSince: NOW - HOUR }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate({ status: "exited" }), HOUR, NOW)).toBe(false);
    expect(sleep.sleepy(candidate(), 0, NOW)).toBe(false);
  });
});

describe("sleepFacts", () => {
  let n = 0;
  const external = () => {
    const s: Session = { id: `f${++n}-${crypto.randomUUID()}`, cwd: "/x", title: "x", createdAt: NOW, status: "running", command: "external" };
    sessions.registerExternal(s);
    return s.id;
  };

  test("the turn's end, and none while one runs", () => {
    const id = external();
    activity.note(id, "SessionStart", { source: "startup" }, NOW);
    expect(activity.sleepFacts(id, NOW).turnEndedAt).toBe(NOW);
    activity.note(id, "UserPromptSubmit", {}, NOW + 1000);
    expect(activity.sleepFacts(id, NOW).turnEndedAt).toBeUndefined();
    activity.note(id, "Stop", { stop_hook_active: true }, NOW + 2000);
    expect(activity.sleepFacts(id, NOW).turnEndedAt).toBeUndefined();
    activity.note(id, "Stop", {}, NOW + 3000);
    expect(activity.sleepFacts(id, NOW).turnEndedAt).toBe(NOW + 3000);
  });

  test("a compaction runs from PreCompact until its SessionStart", () => {
    const id = external();
    activity.note(id, "SessionStart", { source: "startup" }, NOW);
    activity.note(id, "Stop", {}, NOW + 1000);
    activity.note(id, "PreCompact", { trigger: "auto" }, NOW + 55 * MIN);
    expect(activity.sleepFacts(id, NOW + 56 * MIN).compacting).toBe(true);
    // The turn is still the one that ended before it.
    expect(activity.sleepFacts(id, NOW + 56 * MIN).turnEndedAt).toBe(NOW + 1000);
    activity.note(id, "SessionStart", { source: "compact" }, NOW + 57 * MIN);
    expect(activity.sleepFacts(id, NOW + 57 * MIN).compacting).toBe(false);
  });

  // `since` is when the current process was spawned (sessions.startedAt).
  test("background work counts until it ends, however long, but only this process's", () => {
    const id = external();
    activity.backgroundStarted(id, "old", NOW - HOUR);
    activity.backgroundStarted(id, "dev-server", NOW + 1000);
    // /clear fires a SessionStart in the same process; the dev server is still its child.
    activity.note(id, "SessionStart", { source: "clear" }, NOW + 2000);
    expect(activity.sleepFacts(id, NOW + 5 * HOUR, NOW).openTasks).toBe(1);
    activity.backgroundEnded(id, "dev-server", NOW + 3000);
    expect(activity.sleepFacts(id, NOW + 5 * HOUR, NOW).openTasks).toBe(0);
  });

  test("a session that scheduled its own return stays up until a new process", () => {
    const id = external();
    activity.note(id, "SessionStart", { source: "startup" }, NOW);
    activity.note(id, "PreToolUse", { tool_name: "ScheduleWakeup", tool_use_id: "t1" }, NOW + 1000);
    activity.note(id, "SessionStart", { source: "clear" }, NOW + 1500);
    expect(activity.sleepFacts(id, NOW + 2000, NOW).scheduled).toBe(true);
    expect(activity.sleepFacts(id, NOW + 3000, NOW + 2000).scheduled).toBe(false);
  });
});

describe("after a daemon restart", () => {
  test("a session that sends no hook still has its transcript read, and what it left running known", async () => {
    const transcript = await import("../src/transcript");
    const db = await import("../src/db");
    const id = `boot-${crypto.randomUUID()}`;
    const path = join(unitHome, `${id}.jsonl`);
    const at = new Date(NOW + 1000).toISOString();
    writeFileSync(
      path,
      [
        { type: "assistant", timestamp: at, message: { content: [{ type: "tool_use", id: "m1", name: "Monitor", input: {} }] } },
        { type: "user", timestamp: at, toolUseResult: { backgroundTaskId: "b1" }, message: { content: [{ type: "tool_result", tool_use_id: "t1" }] } },
      ]
        .map((l) => JSON.stringify(l))
        .join("\n") + "\n",
    );
    sessions.registerExternal({ id, claudeSessionId: id, cwd: "/x", title: "x", createdAt: NOW, status: "running", command: "external" });
    db.insertEvent({ id: crypto.randomUUID(), sessionId: id, ts: NOW, kind: "hook", hookEvent: "Stop", cwd: "/x", payload: { transcript_path: path }, severity: "info", summary: "" });
    expect(transcript.readThrough(id)).toBe(false);
    transcript.resume();
    expect(transcript.readThrough(id)).toBe(true);
    const facts = activity.sleepFacts(id, NOW + HOUR, NOW);
    expect(facts.openTasks).toBe(1);
    expect(facts.scheduled).toBe(true);
    transcript.stopTailing(id);
  });
});

describe("a message to an asleep session", () => {
  test("waits in the queue and wakes it; Claude's SessionStart is what lets it in", async () => {
    const topics = await import("../src/topics");
    const s: Session = { ...candidate().session, id: "asleep-1", activity: undefined, asleepSince: NOW - HOUR };
    const woke: string[] = [];
    const typed: string[] = [];
    topics.setDepsForTests({ list: () => [s], wake: (id) => woke.push(id), write: (_id, data) => typed.push(data) });
    try {
      const r = topics.queueText(s, "[message] hi", true, 5);
      expect(r).toEqual({ ok: true, value: "queued" });
      expect(woke).toEqual(["asleep-1"]);
      expect(typed).toEqual([]);
      expect(topics.queuedFor("asleep-1")).toBe(1);
    } finally {
      topics.setDepsForTests(null);
    }
  });
});

// ---- end to end: a daemon, a fake claude, sleep and wake ----

const home = mkdtempSync(join(tmpdir(), "henry-sleep-"));
const cwd = mkdtempSync(join(home, "cwd-"));
const bin = mkdtempSync(join(home, "bin-"));
const daemonDir = join(import.meta.dir, "..");
const fake = join(import.meta.dir, "fake-claude.mjs");
const node = Bun.which("node") ?? "node";
// Asleep 2.4 s after the turn ends, checked every 600 ms.
writeFileSync(join(home, "config.json"), JSON.stringify({ sleepAfterMinutes: 0.04, reposRoot: cwd, defaultRepo: cwd }));
if (isWindows) writeFileSync(join(bin, "claude.cmd"), `@"${node}" "${fake}" %*\r\n`);
else {
  writeFileSync(join(bin, "claude"), `#!/bin/sh\nexec "${node}" "${fake}" "$@"\n`);
  chmodSync(join(bin, "claude"), 0o755);
}

const PORT_A = 46200 + Math.floor(Math.random() * 300);
const daemons: ReturnType<typeof Bun.spawn>[] = [];

async function startDaemon(port: number): Promise<void> {
  const env: Record<string, string | undefined> = { ...process.env, HENRY_NO_PUBLIC_LISTENERS: "1", HENRY_HOME: home, HENRY_PORT: String(port), CLAUDE_CONFIG_DIR: join(home, "claude-config") };
  // Windows spells it Path; a second PATH beside it would be the one nobody reads.
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${bin}${delimiter}${env[pathKey] ?? ""}`;
  const proc = Bun.spawn(["bun", "src/index.ts", "start"], { cwd: daemonDir, env, stdout: "pipe", stderr: "pipe" });
  daemons.push(proc);
  const drain = async (s: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
    for await (const chunk of s) if (process.env.HENRY_TEST_VERBOSE) to.write(chunk);
  };
  void drain(proc.stdout as ReadableStream<Uint8Array>, process.stdout);
  void drain(proc.stderr as ReadableStream<Uint8Array>, process.stderr);
  await waitFor(`daemon on ${port}`, async () => {
    try {
      return (await fetch(`http://127.0.0.1:${port}/api/state`)).ok || undefined;
    } catch {
      return undefined;
    }
  }, 15000);
}

async function stopDaemon(): Promise<void> {
  const d = daemons.pop();
  d?.kill();
  await d?.exited;
}

/** A window: its inbox, a send, and what the terminal has shown for one session. */
async function openWindow(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
  const inbox: ServerMessage[] = [];
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)) as ServerMessage);
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  const send = (m: ClientMessage) => ws.send(JSON.stringify(m));
  const screen = (id: string) =>
    inbox.map((m) => ((m.type === "pty:data" || m.type === "pty:scrollback") && m.sessionId === id ? m.data : "")).join("");
  const latest = (id: string) => [...inbox].reverse().find((m) => m.type === "session:update" && m.session.id === id) as Extract<ServerMessage, { type: "session:update" }> | undefined;
  return { send, inbox, screen, latest, close: () => ws.close() };
}

const state = (port: number) => fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json()) as Promise<StateSnapshot>;

afterAll(async () => {
  while (daemons.length) await stopDaemon();
  await stopSessiond(home);
  await rmScratch(home);
  await rmScratch(unitHome);
});

describe("a quiet session sleeps and wakes", () => {
  let id = "";
  let firstPid = 0;

  test("it falls asleep once its turn has been over long enough, and its process ends", async () => {
    await startDaemon(PORT_A);
    const w = await openWindow(PORT_A);
    w.send({ type: "session:create", cwd, title: "sleepy", kind: "claude", requestId: "r1" });
    const created = await waitFor("session:update r1", () => w.inbox.find((m) => m.type === "session:update" && m.requestId === "r1") as Extract<ServerMessage, { type: "session:update" }> | undefined);
    id = created.session.id;
    w.send({ type: "attach", sessionId: id });
    await waitFor("fake claude started", () => (w.screen(id).includes("fake-claude fresh") ? true : undefined));
    firstPid = (await waitFor("its pid", async () => (await state(PORT_A)).sessions.find((s) => s.id === id)?.pid)) as number;
    const asleep = await waitFor("asleep", () => (w.latest(id)?.session.asleepSince ? w.latest(id)!.session : undefined), 15000);
    expect(asleep.status).toBe("running");
    await waitFor("process gone", () => (pidAlive(firstPid) ? undefined : true));
    expect(existsSync(join(home, "asleep", `${id}.ans`))).toBe(true);
    // The window was told, over what it showed, and still has the screen.
    await waitFor("asleep banner", () => (w.screen(id).includes("[henry] asleep since") ? true : undefined));
    w.close();
  }, 30000);

  test("a window attaching gets the screen it had, and the rail still lists it", async () => {
    const w = await openWindow(PORT_A);
    w.send({ type: "attach", sessionId: id });
    const back = await waitFor("scrollback", () => w.inbox.find((m) => m.type === "pty:scrollback" && m.sessionId === id) as Extract<ServerMessage, { type: "pty:scrollback" }> | undefined);
    expect(back.data).toContain("fake-claude fresh");
    expect(back.data).toContain("asleep since");
    // Its saved screen leaves the window with no mode that would answer a scroll as input.
    expect(back.data.endsWith("\x1b[0m")).toBe(true);
    expect(w.inbox.some((m) => m.type === "pty:exit" && m.sessionId === id)).toBe(false);
    w.close();
  });

  test("a terminal reply does not wake it; typing does, and what was typed reaches Claude", async () => {
    const w = await openWindow(PORT_A);
    w.send({ type: "attach", sessionId: id });
    await waitFor("attached", () => w.inbox.find((m) => m.type === "pty:scrollback" && m.sessionId === id));
    w.send({ type: "pty:input", sessionId: id, data: "\x1b[I" });
    // The window is resized while it sleeps; the wake starts at that size.
    w.send({ type: "pty:resize", sessionId: id, cols: 101, rows: 31 });
    await Bun.sleep(500);
    expect((await state(PORT_A)).sessions.find((s) => s.id === id)?.asleepSince).toBeDefined();
    // A window types a key at a time: the first wakes it, and the rest of the line comes while
    // Claude is starting. It must reach Claude in the order it was typed.
    w.send({ type: "pty:input", sessionId: id, data: "h" });
    await waitFor("waking note", () => (w.screen(id).includes("[henry] waking it") ? true : undefined));
    // Resumed on its conversation, in the mode it was in.
    await waitFor("resumed", () => (w.screen(id).includes("fake-claude resumed mode=auto size=101x31") ? true : undefined), 15000);
    w.send({ type: "pty:input", sessionId: id, data: "ello\r" });
    await waitFor("typed line delivered", () => (w.screen(id).includes("got:") ? true : undefined), 15000);
    await Bun.sleep(300);
    expect(w.screen(id)).toContain("got:hello");
    const awake = (await state(PORT_A)).sessions.find((s) => s.id === id)!;
    expect(awake.asleepSince).toBeUndefined();
    expect(awake.pid).toBeDefined();
    expect(awake.pid).not.toBe(firstPid);
    expect(existsSync(join(home, "asleep", `${id}.ans`))).toBe(false);
    w.close();
  }, 30000);

  test("asleep through a daemon restart and a new sessiond: not brought back, not ended", async () => {
    const w = await openWindow(PORT_A);
    await waitFor("asleep again", async () => ((await state(PORT_A)).sessions.find((s) => s.id === id)?.asleepSince ? true : undefined), 15000);
    w.close();
    await stopDaemon();
    // A new sessiond is what restore.ts reads as the machine having gone down.
    await stopSessiond(home);
    await startDaemon(PORT_A + 1);
    const s = (await state(PORT_A + 1)).sessions.find((x) => x.id === id);
    expect(s?.status).toBe("running");
    expect(s?.asleepSince).toBeDefined();
    // restore.ts staggers starts by 1.5 s; give it the time it would take, and nothing comes.
    await Bun.sleep(3000);
    expect((await state(PORT_A + 1)).sessions.find((x) => x.id === id)?.pid).toBeUndefined();
    expect(readSessiondInfo(home)).toBeDefined();
    const w2 = await openWindow(PORT_A + 1);
    w2.send({ type: "attach", sessionId: id });
    const back = await waitFor("scrollback", () => w2.inbox.find((m) => m.type === "pty:scrollback" && m.sessionId === id) as Extract<ServerMessage, { type: "pty:scrollback" }> | undefined);
    expect(back.data).toContain("asleep since");
    w2.close();
  }, 45000);

  test("closing an asleep session ends it", async () => {
    const w = await openWindow(PORT_A + 1);
    w.send({ type: "session:kill", sessionId: id } as ClientMessage);
    await waitFor("exited", async () => ((await state(PORT_A + 1)).sessions.find((s) => s.id === id)?.status === "exited" ? true : undefined));
    const s = (await state(PORT_A + 1)).sessions.find((x) => x.id === id)!;
    expect(s.asleepSince).toBeUndefined();
    expect(existsSync(join(home, "asleep", `${id}.ans`))).toBe(false);
    w.close();
  });

  test("restart ends its Claude and resumes the same conversation in the same row", async () => {
    const port = PORT_A + 1;
    const w = await openWindow(port);
    w.send({ type: "session:create", cwd, title: "restartable", kind: "claude", requestId: "rr" });
    const made = await waitFor("session:update rr", () => w.inbox.find((m) => m.type === "session:update" && m.requestId === "rr") as Extract<ServerMessage, { type: "session:update" }> | undefined);
    const rid = made.session.id;
    w.send({ type: "attach", sessionId: rid });
    await waitFor("fake claude started", () => (w.screen(rid).includes("fake-claude fresh") ? true : undefined));
    const pid = (await waitFor("its pid", async () => (await state(port)).sessions.find((s) => s.id === rid)?.pid)) as number;
    await waitFor("its conversation", async () => (await state(port)).sessions.find((s) => s.id === rid)?.claudeSessionId);
    w.send({ type: "session:restart", sessionId: rid });
    // Started again in the same row and the mode it was in. (This daemon's sleep threshold is
    // seconds, so it may doze off again right after; the restart is what is checked.)
    await waitFor("started again", () => (/waking it[\s\S]*fake-claude \w+ mode=auto/.test(w.screen(rid)) ? true : undefined), 15000);
    await waitFor("old process gone", () => (pidAlive(pid) ? undefined : true));
    expect((await state(port)).sessions.find((s) => s.id === rid)!.status).toBe("running");
    w.send({ type: "session:kill", sessionId: rid });
    w.close();
  }, 30000);

  test("an ended session in a folder keeps its place for good, and resumes in it", async () => {
    const port = PORT_A + 2;
    const before = await openWindow(PORT_A + 1);
    const folder = crypto.randomUUID();
    before.send({ type: "folder:create", id: folder, name: "Later" });
    before.send({ type: "folder:file", sessionId: id, folderId: folder });
    await waitFor("filed", async () => (await state(PORT_A + 1)).folders?.filed[id]);
    before.close();
    await stopDaemon();
    // Long past the day an exited session is otherwise listed for.
    const { Database } = await import("bun:sqlite");
    const raw = new Database(join(home, "henry.db"));
    raw.prepare("UPDATE sessions SET ended_at = ?, created_at = ? WHERE id = ?").run(NOW - 30 * 24 * HOUR, NOW - 31 * 24 * HOUR, id);
    raw.close();

    await startDaemon(port);
    const s = await state(port);
    expect(s.sessions.find((x) => x.id === id)?.status).toBe("exited");
    expect(s.folders).toMatchObject({ folders: [{ name: "Later" }], filed: { [id]: { folderId: folder } } });

    const w = await openWindow(port);
    w.send({ type: "attach", sessionId: id });
    const resumed = () => w.screen(id).split("fake-claude resumed").length - 1;
    const status = async () => (await state(port)).sessions.find((x) => x.id === id)?.status;
    w.send({ type: "session:resume", sessionId: id });
    await waitFor("resumed", () => (resumed() === 1 ? true : undefined), 15000);
    expect(await status()).toBe("running");
    // Ended under this sessiond, which still keeps its record, and resumed again.
    w.send({ type: "session:kill", sessionId: id });
    await waitFor("ended", async () => ((await status()) === "exited" ? true : undefined), 15000);
    w.send({ type: "session:resume", sessionId: id });
    await waitFor("resumed again", () => (resumed() === 2 ? true : undefined), 15000);
    const after = await state(port);
    expect(after.sessions.filter((x) => x.claudeSessionId === id)).toHaveLength(1);
    expect(after.folders!.filed[id]!.folderId).toBe(folder);
    w.send({ type: "session:kill", sessionId: id });
    w.close();
  }, 60000);
});
