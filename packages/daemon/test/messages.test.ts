// henry_sessions, henry_message and henry_mail with the machines faked: who is listed, who a name
// reaches, and how a message gets in front of its recipient (mail.ts): typed for only when the
// session is idle, carried by its hooks otherwise, kept until read. The link is covered by
// federation.test.ts.
// Run: cd packages/daemon && bun test test/messages.test.ts
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Session } from "@henry/shared";
import { rmScratch } from "./sessiond-helper";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "henry-messages-test-")));
process.env.HENRY_HOME = join(tmp, "home");
process.env.HENRY_PORT = "0";
const messages = await import("../src/messages");
const mail = await import("../src/mail");
const db = await import("../src/db");

const s = (id: string, title: string, extra: Partial<Session> = {}) =>
  ({ id, title, cwd: `/work/${title.toLowerCase().replace(/ /g, "-")}`, status: "running", kind: "claude", activity: "waiting", ...extra }) as Session;
const me = s("me000000-aaaa", "Planner");
const builder = s("b1110000-aaaa", "Builder");
const busy = s("a9990000-aaaa", "Busy", { activity: "working" });
const shell = s("c2220000-aaaa", "zsh", { kind: "shell" });
const coord = s("d3330000-aaaa", "bridge coordinator", { coordinator: true, topicId: "t1" });
const gone = s("e4440000-aaaa", "Old", { status: "exited" });
const macA = s("f5550000-mac", "Reviewer", { peer: "mac", cwd: "/Users/c/code/cto" });
const macB = s("f6660000-mac", "Builder", { peer: "mac" });

let local: Session[] = [];
let typed: { to: string; text: string; send: boolean }[] = [];
let untyped: string[] = [];
let posted: { machine: string; body: Record<string, unknown> }[] = [];
let answer: (() => Response) | undefined = () => Response.json({ outcome: "sent" });

function fake(): void {
  local = [me, builder, busy, shell, coord, gone];
  typed = [];
  untyped = [];
  posted = [];
  answer = () => Response.json({ outcome: "sent" });
  messages.setDepsForTests({ local: () => local, peerSessions: () => [macA, macB], me: () => "desk" });
  mail.setDepsForTests({
    local: () => local,
    type: (to, text, send) => void typed.push({ to: to.id, text, send }),
    typing: () => false,
    untype: (id) => void untyped.push(id),
    input: () => undefined,
    enter: () => {},
    post: (machine, body) => {
      if (!answer) return undefined;
      posted.push({ machine, body: body as Record<string, unknown> });
      return Promise.resolve(answer());
    },
  });
}

const ctx = { sessionId: me.id };
const states = (id: string) => db.mailOf(id, 50).map((m) => m.state);
afterEach(() => {
  messages.setDepsForTests(null);
  mail.setDepsForTests(null);
});
afterAll(() => rmScratch(tmp));

describe("henry_sessions", () => {
  test("every running Claude session here and on paired machines, but not the caller, shells, coordinators or exited ones", () => {
    fake();
    const out = messages.directory("", ctx);
    expect(out).toContain('You are "Planner" [me000000] on desk.');
    expect(out).toContain('"Builder" [b1110000] on desk (this machine) · /work/builder · waiting on the human');
    expect(out).toContain('"Reviewer" [f5550000] on mac · /Users/c/code/cto');
    expect(out).toContain('"Builder" [f6660000] on mac');
    for (const not of ["zsh", "coordinator", "Old", '"Planner" [']) expect(out.split("\n").slice(1).join("\n")).not.toContain(not);
    expect(messages.directory("MAC", ctx).split("\n")).toHaveLength(3);
    expect(messages.directory("nobody", ctx)).toContain('No other session matches "nobody"');
  });

  test("a coordinator, or a caller Henry cannot place, is told so", () => {
    fake();
    expect(() => messages.directory("", { sessionId: coord.id })).toThrow("henry_prompt");
    expect(() => messages.directory("", { sessionId: "" })).toThrow("could not tell");
  });
});

describe("mail for an asleep session", () => {
  const asleep = s("a7770000-aaaa", "Sleeper", { activity: undefined, asleepSince: Date.now() - 3_600_000 });

  test("the line that wakes it is typed, the sender is told it is being woken, and the prompt it fires on waking carries the mail", async () => {
    fake();
    local = [me, asleep];
    const out = await messages.send({ to: "a7770000", text: "are you there?" }, ctx);
    expect(out).toContain("is asleep, so Henry is waking it");
    expect(typed).toEqual([{ to: asleep.id, text: '[mail from "Planner" [me000000]]', send: true }]);
    expect(states(asleep.id)).toEqual(["waiting"]);
    const got = mail.onHook(asleep, "UserPromptSubmit", { prompt: typed[0]!.text }, Date.now());
    expect(got.context).toContain("are you there?");
    expect(states(asleep.id)).toEqual(["delivered"]);
  });

  test("still asleep with the line waiting, it is asked back again, and not sooner than a minute", async () => {
    fake();
    local = [me, asleep];
    const woke: string[] = [];
    let queued = false;
    mail.setDepsForTests({ local: () => local, type: (to, text, send) => void typed.push({ to: to.id, text, send }), typing: () => queued, input: () => undefined, wake: (id) => void woke.push(id), post: () => undefined });
    const t0 = Date.now();
    await messages.send({ to: "a7770000", text: "are you there?" }, ctx);
    queued = true;
    mail.sweep(t0 + 30_000);
    expect(woke).toEqual([]);
    mail.sweep(t0 + 61_000);
    mail.sweep(t0 + 70_000);
    expect(woke).toEqual([asleep.id]);
    expect(typed).toHaveLength(1);
  });
});

describe("henry_message", () => {
  test("to an idle session: one short line is typed, and the prompt it fires carries the message", async () => {
    fake();
    const out = await messages.send({ to: "b1110000", text: "is the\nschema done?" }, ctx);
    expect(out).toContain("is idle, so Henry is handing it over now");
    expect(typed).toEqual([{ to: builder.id, text: '[mail from "Planner" [me000000]]', send: true }]);
    // A second one before the line has landed types nothing more.
    await messages.send({ to: "b1110000", text: "and the tests?" }, ctx);
    expect(typed).toHaveLength(1);
    expect(states(builder.id)).toEqual(["waiting", "waiting"]);

    const got = mail.onHook(builder, "UserPromptSubmit", { prompt: typed[0]!.text });
    expect(got.context).toContain('From "Planner" [me000000], just now:\nis the schema done?');
    expect(got.context).toContain("and the tests?");
    expect(got.context).toContain("The line you were sent is Henry telling you it came");
    expect(states(builder.id)).toEqual(["delivered", "delivered"]);
    // The line again with nothing waiting says so, and asks for nothing.
    expect(mail.onHook(builder, "UserPromptSubmit", { prompt: typed[0]!.text }).context).toContain("given it already");
  });

  test("a session whose hooks never answer is not sent empty lines forever: after two, its mail goes back", async () => {
    fake();
    const t0 = Date.now();
    const toIt = () => typed.filter((x) => x.to === builder.id).length;
    await messages.send({ to: "b1110000", text: "are you there?" }, ctx);
    expect(toIt()).toBe(1);
    mail.sweep(t0 + 61_000);
    expect(toIt()).toBe(2);
    mail.sweep(t0 + 122_000);
    expect(toIt()).toBe(2);
    expect(db.mailOf(builder.id, 10).filter((m) => m.to === builder.id).map((m) => m.state)).toEqual(["failed"]);
    // The sender is told, and Henry types it a line to say so.
    expect(db.mailOf(me.id, 10).find((m) => m.to === me.id)?.text).toContain("hooks are not reaching Henry");
    expect(typed.at(-1)!.to).toBe(me.id);
    // Known not to hear: the next one goes back at once, and nothing is typed.
    expect(await messages.send({ to: "b1110000", text: "again?" }, ctx)).toContain("cannot be given it");
    expect(toIt()).toBe(2);
    // Once a hook of it is heard again, it is reached as before.
    mail.onHook(builder, "Stop", {}, t0 + 130_000);
    await messages.send({ to: "b1110000", text: "now?" }, ctx);
    expect(toIt()).toBe(3);
  });

  test("a prompt of the user's carries what waits, and the line that was going to be typed is taken back", async () => {
    fake();
    await messages.send({ to: builder.id, text: "use the new table" }, ctx);
    const got = mail.onHook(builder, "UserPromptSubmit", { prompt: "carry on with the migration" });
    expect(got.context).toContain("their prompt comes first");
    expect(got.context).toContain("use the new table");
    expect(untyped).toEqual([builder.id]);
    expect(mail.onHook(builder, "UserPromptSubmit", { prompt: "and then?" })).toEqual({ resumed: false });
  });

  test("to a working session: nothing is typed; its next tool call carries it, a subagent's does not", async () => {
    fake();
    expect(await messages.send({ to: busy.id, text: "the port moved to 9000" }, ctx)).toContain("mid-turn and gets it at its next step");
    expect(typed).toEqual([]);
    expect(mail.onHook(busy, "PreToolUse", {})).toEqual({});
    expect(mail.onHook(busy, "PostToolUse", { agent_id: "sub" })).toEqual({});
    const got = mail.onHook(busy, "PostToolUse", {});
    expect(got.context).toContain("came while you work");
    expect(got.context).toContain("the port moved to 9000");
    expect(mail.onHook(busy, "PostToolUse", {})).toEqual({ resumed: false });
  });

  test("mail that is there as a turn ends sends the session back to work, and the next Stop is the turn's own", async () => {
    fake();
    await messages.send({ to: busy.id, text: "one more thing" }, ctx);
    const got = mail.onHook(busy, "Stop", {});
    expect(got.block).toContain("came as you were finishing");
    expect(got.block).toContain("one more thing");
    expect(mail.onHook(busy, "Stop", {})).toEqual({ resumed: true });
    expect(mail.onHook(busy, "Stop", {})).toEqual({ resumed: false });
  });

  test("a name must be exact and only one session's; an id settles it", async () => {
    fake();
    await expect(messages.send({ to: "Builder", text: "hi" }, ctx)).rejects.toThrow("names 2 sessions");
    await expect(messages.send({ to: "Build", text: "hi" }, ctx)).rejects.toThrow("no running session");
    await expect(messages.send({ to: "zsh", text: "hi" }, ctx)).rejects.toThrow("no running session");
    await expect(messages.send({ to: coord.id, text: "hi" }, ctx)).rejects.toThrow("no running session");
    await expect(messages.send({ to: me.id, text: "hi" }, ctx)).rejects.toThrow("no running session");
    await expect(messages.send({ to: "builder", text: "  " }, ctx)).rejects.toThrow("required");
    expect(typed).toEqual([]);
    await messages.send({ to: "[f6660000]", text: "hi" }, ctx);
    expect(posted).toEqual([{ machine: "mac", body: { from: me.id, fromTitle: "Planner", to: macB.id, text: "hi" } }]);
  });

  test("to a paired machine: handed over, refused, or kept until the machine is back", async () => {
    fake();
    expect(await messages.send({ to: "reviewer", text: "look at cto" }, ctx)).toContain('mac has it for "Reviewer" [f5550000] on mac');
    answer = () => Response.json({ error: "no such session running here to message" }, { status: 409 });
    await expect(messages.send({ to: "reviewer", text: "again" }, ctx)).rejects.toThrow("mac: no such session");
    answer = undefined;
    expect(await messages.send({ to: "reviewer", text: "later" }, ctx)).toContain("mac is not connected, so Henry keeps this");
    expect(states(me.id)).toEqual(["waiting", "failed", "handed"]);
    answer = () => Response.json({ outcome: "queued" });
    mail.sweep();
    await Bun.sleep(10);
    expect(states(me.id)).toEqual(["handed", "failed", "handed"]);
  });

  test("past the hour's cap, mail waits for a prompt of the user's", async () => {
    fake();
    for (let i = 0; i < mail.MESSAGES_PER_HOUR; i++) {
      await messages.send({ to: busy.id, text: `n${i}` }, ctx);
      expect(mail.onHook(busy, "PostToolUse", {}).context).toContain(`n${i}`);
    }
    expect(await messages.send({ to: busy.id, text: "one more" }, ctx)).toContain("waits for the user to prompt it");
    expect(mail.onHook(busy, "PostToolUse", {})).toEqual({ resumed: false });
    expect(mail.onHook(busy, "Stop", {})).toEqual({ resumed: false });
    expect(typed).toEqual([]);
    // Idle now: told once, in a line that is not sent.
    local = local.map((x) => (x.id === busy.id ? { ...x, activity: "waiting" } : x));
    mail.sweep();
    mail.sweep();
    expect(typed).toHaveLength(1);
    expect(typed[0]).toMatchObject({ to: busy.id, send: false });
    expect(typed[0]!.text).toStartWith("[mail held");
    expect(mail.onHook(busy, "UserPromptSubmit", { prompt: "go on" }).context).toContain("one more");
  });

  test("a message whose recipient ended comes back to its sender as a notice", async () => {
    fake();
    await messages.send({ to: busy.id, text: "are you there?" }, ctx);
    local = local.map((x) => (x.id === busy.id ? { ...x, status: "exited" } : x));
    mail.sweep();
    expect(db.mailOf(busy.id, 5).find((m) => m.to === busy.id)).toMatchObject({ state: "failed", note: "that session ended before reading it" });
    expect(typed).toEqual([{ to: me.id, text: "[mail from Henry]", send: true }]);
    const got = mail.onHook(me, "UserPromptSubmit", { prompt: "[mail from Henry]" }).context;
    expect(got).toContain('your message to "Busy" [a9990000] was not delivered: that session ended before reading it. It said: "are you there?"');
    expect(got).not.toContain("henry_message");
  });
});

describe("henry_mail", () => {
  test("gives what has not been read, then what was sent and where it stands", async () => {
    fake();
    await messages.send({ to: busy.id, text: "first" }, { sessionId: builder.id });
    await messages.send({ to: me.id, text: "for the planner" }, { sessionId: builder.id });
    const mine = await messages.mailTool.run({}, ctx);
    expect(mine).toContain('From "Builder" [b1110000], just now:\nfor the planner');
    expect(mine).toContain("You have sent nothing.");
    expect(await messages.mailTool.run({}, ctx)).toContain("No new mail.");
    const theirs = await messages.mailTool.run({}, { sessionId: builder.id });
    expect(theirs).toContain('- to "Planner" [me000000], just now, read: for the planner');
    expect(theirs).toContain('- to "Busy" [a9990000], just now, not read yet: first');
  });
});

describe("a message from a paired machine", () => {
  test("names the machine it came over and the sender as this machine sees it", () => {
    fake();
    expect(messages.fromPeer("mac", { from: macA.id, fromTitle: "Pretender", to: builder.id, text: "done" })).toEqual({ ok: true, value: "sent" });
    expect(typed[0]!.text).toBe('[mail from "Reviewer" [f5550000] on mac]');
    // One this machine has no view of keeps its own title, with nothing in it that closes the label.
    messages.fromPeer("mac", { from: 'zz"] x', fromTitle: 'Odd "one"', to: busy.id, text: "hi" });
    expect(mail.onHook(busy, "PostToolUse", {}).context).toContain(`From "Odd 'one'" [zzx] on mac, just now:\nhi`);
  });

  test("only to this machine's own running Claude sessions", () => {
    fake();
    for (const to of [macA.id, coord.id, shell.id, gone.id, "nope"]) expect(messages.fromPeer("mac", { from: macA.id, to, text: "hi" }).ok).toBe(false);
    expect(messages.fromPeer("mac", { from: macA.id, to: builder.id }).ok).toBe(false);
    expect(typed).toEqual([]);
  });
});
