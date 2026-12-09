// Talk mode through a throwaway daemon (scratch HENRY_HOME, random port): the send marks the
// turn, the prompt hook that follows is told it is being heard, and the Stop hook's reply comes
// back to the window as spoken pieces. The voice is a script that echoes its text; no whisper,
// no model.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClientMessage, ServerMessage } from "@henry/shared";
import { rmScratch, stopSessiond } from "./sessiond-helper";
import { testShell } from "./shell";

const PORT = 47600 + Math.floor(Math.random() * 300);
const home = mkdtempSync(join(tmpdir(), "henry-talk-route-"));
const claudeDir = join(home, "claude-config");
const daemonDir = join(import.meta.dir, "..");
const base = `http://127.0.0.1:${PORT}`;
const cwd = join(home, "repo");
const CLAUDE_ID = "22222222-3333-4444-8555-666666666666";

let daemon: ReturnType<typeof Bun.spawn>;
let ws: WebSocket;
const inbox: ServerMessage[] = [];
const sendMsg = (m: ClientMessage) => ws.send(JSON.stringify(m));

async function next<T extends ServerMessage["type"]>(type: T, pred: (m: Extract<ServerMessage, { type: T }>) => boolean = () => true, ms = 10_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const i = inbox.findIndex((m) => m.type === type && pred(m as Extract<ServerMessage, { type: T }>));
    if (i >= 0) return inbox.splice(i, 1)[0] as Extract<ServerMessage, { type: T }>;
    await Bun.sleep(25);
  }
  throw new Error(`timeout waiting for ${type}`);
}

const post = (path: string, body: unknown) => fetch(base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const hook = (sessionId: string, name: string, extra: Record<string, unknown> = {}) =>
  post("/hook", { henrySession: sessionId, henryHookEvent: name, payload: { session_id: CLAUDE_ID, cwd, transcript_path: transcript, hook_event_name: name, ...extra } });
const transcript = join(home, "transcript.jsonl");
/** The session writes a message to the user, as Claude Code records it. */
const writes = (text: string, at = Date.now()) =>
  appendFileSync(transcript, `${JSON.stringify({ type: "assistant", timestamp: new Date(at).toISOString(), message: { id: crypto.randomUUID(), content: [{ type: "text", text }] } })}\n`);

beforeAll(async () => {
  mkdirSync(cwd, { recursive: true });
  mkdirSync(claudeDir, { recursive: true });
  const voice = join(home, "voice.mjs");
  writeFileSync(voice, `let t = ""; for await (const c of process.stdin) t += c; process.stdout.write("WAV:" + t);\n`);
  // The loaded voice: a line in, a line out, and one thing it cannot say.
  const serve = join(home, "serve.mjs");
  writeFileSync(
    serve,
    `for await (const line of console) { const { text } = JSON.parse(line); console.log(text.includes("unspeakable") ? "!cannot" : Buffer.from("WARM:" + text).toString("base64")); }\n`,
  );
  // An absolute `stt` is taken as installed; nothing here transcribes.
  const exe = process.execPath;
  writeFileSync(join(home, "config.json"), JSON.stringify({ reposRoot: home, voice: { enabled: true, stt: exe, sttModel: "none", tts: `${exe} ${voice}`, ttsServe: `${exe} ${serve}` } }));
  daemon = Bun.spawn(["bun", "src/index.ts", "start"], {
    cwd: daemonDir,
    env: { ...process.env, HENRY_NO_PUBLIC_LISTENERS: "1", HENRY_HOME: home, HENRY_PORT: String(PORT), CLAUDE_CONFIG_DIR: claudeDir },
    stdout: "pipe",
    stderr: "inherit",
  });
  void (async () => {
    for await (const chunk of daemon.stdout as ReadableStream<Uint8Array>) if (process.env.HENRY_TEST_VERBOSE) process.stdout.write(chunk);
  })();
  const t0 = Date.now();
  while (Date.now() - t0 < 10_000) {
    if (await fetch(`${base}/api/state`).then((r) => r.ok, () => false)) break;
    await Bun.sleep(50);
  }
  ws = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
  ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
  await new Promise<void>((res, rej) => {
    ws.onopen = () => res();
    ws.onerror = (e) => rej(e);
  });
  await next("state");
});

afterAll(async () => {
  try {
    ws?.close();
  } catch {}
  daemon?.kill();
  await daemon?.exited;
  await stopSessiond(home);
  await rmScratch(home);
});

describe("talk mode", () => {
  let sessionId: string;
  const said = "How does the segmenter decide where to cut?";

  test("a session without Claude in it is refused, and so is a send with no words", async () => {
    sendMsg({ type: "session:create", cwd, kind: "shell", command: testShell.command, args: testShell.args, requestId: "shell" });
    const shell = (await next("session:update", (m) => m.requestId === "shell")).session;
    expect((await post("/api/voice/talk", { sessionId: shell.id, text: said })).status).toBe(409);
    expect((await post("/api/voice/talk", { sessionId: shell.id, text: "  " })).status).toBe(400);
    expect((await post("/api/voice/talk", { sessionId: "nope", text: said })).status).toBe(409);
  });

  test("a typed prompt is told nothing; the spoken one is told it is being heard", async () => {
    sendMsg({ type: "session:create", cwd, title: "talk-test", command: testShell.command, args: testShell.args, requestId: "claude" });
    sessionId = (await next("session:update", (m) => m.requestId === "claude")).session.id;
    await hook(sessionId, "SessionStart", { source: "startup" });
    await next("session:update", (m) => m.session.id === sessionId && !!m.session.claudeActive);

    expect(await (await hook(sessionId, "UserPromptSubmit", { prompt: "typed by hand" })).json()).toEqual({ ok: true });
    expect((await post("/api/voice/talk", { sessionId, text: said })).status).toBe(200);
    const out = (await (await hook(sessionId, "UserPromptSubmit", { prompt: said })).json()) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(out.hookSpecificOutput?.additionalContext).toContain("talk mode");
  });

  test("the opening of its reply comes back as spoken pieces, and the table does not", async () => {
    const reply = "At each pause. A pause of seven tenths of a second ends a clip, and the comparison is on screen.\n\n| pause | cut |\n|---|---|\n| 700 ms | yes |";
    await hook(sessionId, "Stop", { last_assistant_message: reply });
    const first = (await next("talk:say", (m) => m.say.sessionId === sessionId && m.say.seq === 0)).say;
    const pieces = [first];
    while (!pieces[pieces.length - 1]!.last) pieces.push((await next("talk:say", (m) => m.say.turn === first.turn && m.say.seq === pieces.length)).say);
    const text = pieces.map((p) => p.text).join(" ");
    expect(text).toBe("At each pause. A pause of seven tenths of a second ends a clip, and the comparison is on screen.");
    // Sending the turn loaded the voice, so the pieces come from it.
    expect(pieces.map((p) => Buffer.from(p.audio ?? "", "base64").toString())).toEqual(pieces.map((p) => `WARM:${p.text}`));
    expect(pieces[pieces.length - 1]!.more).toBe(true);
  });

  const spokenReply = async (reply: string) => {
    expect((await post("/api/voice/talk", { sessionId, text: said })).status).toBe(200);
    await hook(sessionId, "UserPromptSubmit", { prompt: said });
    await hook(sessionId, "Stop", { last_assistant_message: reply });
    return Buffer.from((await next("talk:say", (m) => m.say.sessionId === sessionId)).say.audio ?? "", "base64").toString();
  };

  test("what the loaded voice cannot say, and anything after talk mode ends, is rendered per answer", async () => {
    expect(await spokenReply("This one is unspeakable.")).toBe("WAV:This one is unspeakable.");
    expect(await spokenReply("Still loaded.")).toBe("WARM:Still loaded.");
    expect((await post("/api/voice/talk/mode", { on: false })).status).toBe(200);
    // The send loads it again; the turn that follows is answered by the fresh one.
    expect(await spokenReply("Loaded again.")).toBe("WARM:Loaded again.");
  });

  test("what it writes on the way is said as it is written, and the final message is not said twice", async () => {
    const heard = async () => Buffer.from((await next("talk:say", (m) => m.say.sessionId === sessionId)).say.audio ?? "", "base64").toString();
    writes("An old line, from before the daemon was looking.", Date.now() - 60_000);
    writes("Typed turns are not read out.");
    // The line and the prompt after it must not share a millisecond.
    await Bun.sleep(20);
    expect((await post("/api/voice/talk", { sessionId, text: said })).status).toBe(200);
    await hook(sessionId, "UserPromptSubmit", { prompt: said });
    writes("Let me check that.");
    expect(await heard()).toBe("WARM:Let me check that.");
    writes("```\nonly code\n```");
    writes("It cuts at each pause.");
    expect(await heard()).toBe("WARM:It cuts at each pause.");
    await hook(sessionId, "Stop", { last_assistant_message: "It cuts at each pause." });
    await Bun.sleep(400);
    expect(inbox.some((m) => m.type === "talk:say")).toBe(false);
  });

  test("the turn after it, typed, is silent", async () => {
    await hook(sessionId, "UserPromptSubmit", { prompt: "typed again" });
    await hook(sessionId, "Stop", { last_assistant_message: "Done." });
    await Bun.sleep(400);
    expect(inbox.some((m) => m.type === "talk:say")).toBe(false);
  });

  test("words still in the window are typed by the send, and their turn is a spoken one", async () => {
    const res = await post("/api/voice/talk", { sessionId, text: "echo heard", type: true });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { text?: string }).text).toBe("echo heard");
    const out = (await (await hook(sessionId, "UserPromptSubmit", { prompt: "echo heard" })).json()) as { hookSpecificOutput?: { additionalContext?: string } };
    expect(out.hookSpecificOutput?.additionalContext).toContain("talk mode");
  });

  test("a few words come back from tidying as they were heard, on one line", async () => {
    const res = await post("/api/voice/tidy", { sessionId, text: "go\nahead" });
    expect(((await res.json()) as { text?: string }).text).toBe("go ahead");
    expect((await post("/api/voice/tidy", { text: " " })).status).toBe(400);
  });
});
