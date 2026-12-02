// bun test — notes.ts against a scratch HENRY_HOME: what a machine keeps when a peer's copy of
// a note arrives, and what it passes on. No server, no port.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Note, ServerMessage, Session } from "@henry/shared";
import type { AskInput } from "../src/notes";
import { rmScratch } from "./sessiond-helper";

const home = mkdtempSync(join(tmpdir(), "henry-notes-"));
process.env.HENRY_HOME = home;
delete process.env.HENRY_PORT;

const notes = await import("../src/notes");
const db = await import("../src/db");

afterAll(async () => {
  await rmScratch(home);
});

let windows: ServerMessage[] = [];
let links: Note[][] = [];
let typed: { to: string; text: string }[] = [];
let queueFails = false;
const session = (id: string, over: Partial<Session> = {}) => ({ id, title: `t-${id}`, status: "running", topicId: "top1", ...over }) as Session;
const s1 = session("s1");
beforeEach(() => {
  db.db.exec("DELETE FROM notes");
  windows = [];
  links = [];
  typed = [];
  queueFails = false;
  notes.setOutputs((m) => windows.push(m), (n) => links.push(n));
  notes.setDeps({
    me: () => "desk",
    session: (id) => (id === "s1" ? s1 : undefined),
    queue: (to, text) => (queueFails ? { ok: false, reason: "full" } : (typed.push({ to: to.id, text }), { ok: true })),
  });
});

const peerNote = (over: Partial<Note> = {}): Note => ({ id: "n1", text: "from the laptop", host: "laptop", createdAt: 1000, updatedAt: 1000, ...over });
const asked = (text: string, over: Partial<AskInput> = {}) => {
  const r = notes.ask(s1, { text, ...over });
  if (!r.ok) throw new Error(r.reason);
  return r.note;
};

describe("notes", () => {
  test("a session's ask is kept, told to windows and peers, and carries its session, topic and options", () => {
    const n = asked("  squash or   merge?  ", { options: ["squash", "merge", "squash"] });
    expect(n).toMatchObject({ text: "squash or merge?", host: "desk", sessionId: "s1", sessionTitle: "t-s1", topicId: "top1", options: ["squash", "merge"] });
    expect(notes.list()).toEqual([n]);
    expect(windows).toEqual([{ type: "notes:update", notes: [n] }]);
    expect(links).toEqual([[n]]);
    expect(notes.ask(s1, { text: "   " }).ok).toBe(false);
  });

  test("the same words twice is one note, and a session's open notes are capped", () => {
    const a = asked("which port?");
    expect(notes.ask(s1, { text: "which port?" })).toMatchObject({ ok: true, already: true, note: a });
    for (let i = 1; i < notes.MAX_OPEN_PER_SESSION; i++) asked(`q${i}`);
    expect(notes.ask(s1, { text: "one too many" }).ok).toBe(false);
  });

  test("an answer from the list closes the note and is typed into the session that asked", () => {
    const n = asked("squash or merge?", { options: ["squash", "merge"] });
    const done = notes.answer(n.id, "squash")!;
    expect(done).toMatchObject({ deleted: true, answer: "squash" });
    expect(typed).toEqual([{ to: "s1", text: `[your answer to "squash or merge?" (henry_ask ${n.id})] squash` }]);
    expect(notes.answer(n.id, "again")).toBeUndefined();
  });

  test("an answer that cannot be typed in opens the note again rather than being lost", () => {
    const n = asked("which port?");
    queueFails = true;
    notes.answer(n.id, "4000");
    expect(db.getNote(n.id)).toMatchObject({ deleted: undefined, answer: undefined });
  });

  test("an answer given on another machine is typed in only by the asking session's machine", () => {
    const mine = asked("which port?");
    notes.merge([{ ...mine, answer: "4000", deleted: true, updatedAt: mine.updatedAt + 5 }]);
    expect(typed.map((t) => t.text)).toEqual([`[your answer to "which port?" (henry_ask ${mine.id})] 4000`]);
    typed = [];
    notes.merge([peerNote({ sessionId: "far", answer: "yes", deleted: true })]);
    expect(typed).toEqual([]);
  });

  test("henry_ask asks, withdraws its own notes only, and each prompt reminds the session of what is open", () => {
    expect(notes.askCall({ text: "deploy now?", options: ["yes", "no"] }, { sessionId: "" })).toContain("could not tell");
    const out = notes.askCall({ text: "deploy now?", options: ["yes", "no"] }, { sessionId: "s1" });
    const id = notes.openFor("s1")[0]!.id;
    expect(out).toContain(id);
    notes.askCall({ text: "the staging key expires Friday", fyi: true }, { sessionId: "s1" });
    const reminder = notes.reminderFor("s1")!;
    expect(reminder).toContain(`[${id}] deploy now? (options: yes / no)`);
    expect(reminder).toContain("(to keep in mind) the staging key expires Friday");
    expect(notes.reminderFor("nobody")).toBeUndefined();

    notes.merge([peerNote({ id: "far1", sessionId: "far" })]);
    expect(notes.askCall({ done: "far1" }, { sessionId: "s1" })).toContain("another session's");
    expect(notes.askCall({ done: id }, { sessionId: "s1" })).toContain("removed");
    expect(notes.openFor("s1").map((n) => n.text)).toEqual(["the staging key expires Friday"]);
  });

  test("a removal is a change that wins over the older copy, and undo brings it back", () => {
    const n = asked("remember the flag");
    const gone = notes.remove(n.id, true)!;
    expect(gone.deleted).toBe(true);
    expect(gone.updatedAt).toBeGreaterThan(n.updatedAt);
    // A peer that never heard of the removal sends its old copy: nothing changes, nothing echoes.
    windows = [];
    expect(notes.merge([n])).toEqual([]);
    expect(windows).toEqual([]);
    expect(notes.remove(n.id, false)!.deleted).toBeUndefined();
  });

  test("the list is a queue: new notes join the end, and a put-off one goes behind them all", () => {
    const a = asked("first");
    const b = asked("second");
    expect(notes.list().map((n) => n.text)).toEqual(["first", "second"]);
    links = [];
    const later = notes.defer(a.id)!;
    expect(later.queuedAt).toBeGreaterThan(b.createdAt);
    expect(notes.list().map((n) => n.text)).toEqual(["second", "first"]);
    // A move is a change like any other: it goes to the other machines.
    expect(links).toEqual([[later]]);
    expect(notes.merge([later])).toEqual([]);
  });

  test("a peer's newer copy replaces ours and is passed on; the same copy again is not", () => {
    notes.merge([peerNote()]);
    links = [];
    const edited = peerNote({ text: "from the laptop, edited", updatedAt: 2000 });
    expect(notes.merge([edited])).toEqual([edited]);
    expect(links).toEqual([[edited]]);
    expect(notes.merge([edited])).toEqual([]);
    expect(db.getNote("n1")!.text).toBe("from the laptop, edited");
  });

  test("two copies changed at the same moment settle the same way on both machines", () => {
    const a = peerNote({ text: "a", updatedAt: 5 });
    const b = peerNote({ text: "b", updatedAt: 5, deleted: true });
    expect(notes.newer(b, a)).toBe(true);
    expect(notes.newer(a, b)).toBe(false);
  });

  test("junk from a peer is dropped", () => {
    expect(notes.merge([{ id: "x" }, null, "nope", peerNote({ text: "" })])).toEqual([]);
    expect(notes.merge("not a list")).toEqual([]);
    expect(notes.list()).toEqual([]);
  });

  test("old tombstones are swept; live notes never are", () => {
    notes.merge([peerNote({ id: "old-gone", deleted: true, updatedAt: 1 }), peerNote({ id: "old-live", updatedAt: 1 })]);
    expect(notes.prune()).toBe(1);
    expect(notes.list().map((n) => n.id)).toEqual(["old-live"]);
  });
});
