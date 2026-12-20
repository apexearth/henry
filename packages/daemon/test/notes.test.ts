// The user's notes (src/notes.ts): the files, what is kept of them, and what sessions are shown.
// Run: cd packages/daemon && bun test test/notes.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERAL, pinsOf, type ServerMessage, type Session } from "@henry/shared";
import { rmScratch } from "./sessiond-helper";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "henry-notes-test-")));
process.env.HENRY_HOME = join(tmp, "home");
process.env.HENRY_PORT = "0";
const folders = await import("../src/folders");
const notes = await import("../src/notes");
afterAll(() => rmScratch(tmp));

const WORK = "work-0000";
const API = "api-00000";
const page = (id: string) => notes.pages().find((p) => p.id === id)!;
const put = (id: string, text: string) => notes.save(id, text, page(id).version);
const s = (id: string, extra: Partial<Session> = {}) => ({ id, title: id, cwd: `/w/${id}`, status: "running", kind: "claude", ...extra }) as Session;

let posted: { machine: string; body: { notes: Record<string, string> } }[] = [];
let said: ServerMessage[] = [];
let up = true;

beforeEach(() => {
  rmSync(notes.notesDir, { recursive: true, force: true });
  for (const f of folders.tree().folders) folders.remove(f.id);
  folders.create(WORK, "Work");
  folders.create(API, "The API", WORK);
  for (const x of ["here", "there", "loose"]) folders.file(x, null);
  folders.file("here", API);
  folders.file("there", API);
  posted = [];
  said = [];
  up = true;
  notes.setDepsForTests({
    local: () => [s("here"), s("loose")],
    peerSessions: () => [s("there", { peer: "pc" })],
    me: () => "mac",
    post: (machine, body) => (up ? (posted.push({ machine, body: body as never }), Promise.resolve(Response.json({}))) : undefined),
  });
  notes.setBroadcast((m) => said.push(m));
});

describe("the pages", () => {
  test("a page is a readable file that follows its folder's name", () => {
    expect(put(API, "rotate the keys")).toMatchObject({ ok: true });
    expect(readFileSync(join(notes.notesDir, "the-api-api-0000.md"), "utf8")).toBe("rotate the keys");
    folders.update(API, { name: "Gateway" });
    notes.renamed(API);
    expect(readdirSync(notes.notesDir).filter((f) => f.endsWith(".md"))).toEqual(["gateway-api-0000.md"]);
    expect(page(API)).toMatchObject({ name: "Work / Gateway", text: "rotate the keys" });
  });

  test("a save over a page that changed since replaces nothing and says what is there", () => {
    const { version } = page(GENERAL);
    put(GENERAL, "from the phone");
    expect(notes.save(GENERAL, "from the desk", version)).toMatchObject({ ok: false, status: 409, text: "from the phone" });
    expect(page(GENERAL).text).toBe("from the phone");
    // The same text twice is one save, whatever it was written over.
    expect(notes.save(GENERAL, "from the phone", version)).toMatchObject({ ok: true });
    expect(notes.save("no-such-folder", "x", "")).toMatchObject({ ok: false, status: 404 });
    expect(put(GENERAL, "x".repeat(300_000))).toMatchObject({ ok: false, status: 413 });
  });

  test("the page as it was before today's first change is kept, even once emptied", () => {
    put(API, "first");
    put(API, "second");
    put(API, "");
    const [day] = page(API).days;
    expect(page(API).days).toHaveLength(1);
    expect(notes.earlier(API, day!)).toBe("first");
    expect(notes.earlier(API, "../../config")).toBeUndefined();
  });

  test("a deleted folder's page goes to the archive; an empty one just goes", () => {
    put(API, "still true");
    notes.archive(API);
    folders.remove(API);
    const kept = notes.pages().filter((p) => p.archived);
    expect(kept).toMatchObject([{ name: "the-api-api-0000", text: "still true" }]);
    notes.archive(WORK);
    expect(notes.pages().filter((p) => p.archived)).toHaveLength(1);
  });

  test("windows hear which pages have something, and their pinned lines, when that changes", () => {
    expect(pinsOf("! call Sam\nplain\n  ! two\n![img](x)\n!")).toEqual(["call Sam", "two"]);
    put(API, "a");
    put(API, "a b");
    put(API, "a b\n! ship it");
    const last = said.filter((m) => m.type === "notes:update");
    expect(last.length).toBe(2);
    expect(last.at(-1)).toMatchObject({ notes: { [API]: { pins: ["ship it"] } } });
  });
});

describe("what sessions are shown", () => {
  test("its folder's page and those around it, once, until they change", () => {
    put(WORK, "freeze on Friday");
    put(API, "keys rotate monthly");
    const first = notes.contextFor("here")!;
    expect(first).toContain("not a request");
    expect(first).toContain("freeze on Friday");
    expect(first).toContain('"Work / The API"');
    expect(notes.contextFor("here")).toBeUndefined();
    put(API, "keys rotate weekly");
    expect(notes.contextFor("here")).toContain("weekly");
    put(API, "");
    put(WORK, "");
    expect(notes.contextFor("here")).toContain("no longer apply");
    expect(notes.contextFor("here")).toBeUndefined();
  });

  test("the general page is pointed at, never shown; a session in no folder gets only that", () => {
    put(API, "for the api");
    expect(notes.contextFor("loose")).toBeUndefined();
    put(GENERAL, "buy milk");
    const told = notes.contextFor("loose")!;
    expect(told).toContain("general.md");
    expect(told).not.toContain("buy milk");
    expect(told).not.toContain("for the api");
  });

  test("a long page shows its end and its pinned lines", () => {
    put(API, `! never drop the table\nthe oldest line\n${"filler line\n".repeat(400)}the newest line`);
    const text = notes.contextFor("here")!;
    expect(text).toContain("! never drop the table");
    expect(text).toContain("the newest line");
    expect(text).not.toContain("the oldest line");
    expect(text.length).toBeLessThan(4_000);
  });

  test("a session on a paired machine: its machine is sent the page, again when the link returns", () => {
    notes.push();
    expect(posted).toEqual([]);
    put(API, "for both machines");
    expect(posted).toHaveLength(1);
    expect(posted[0]).toMatchObject({ machine: "pc" });
    expect(posted[0]!.body.notes.there).toContain("for both machines");
    expect(posted[0]!.body.notes.there).toContain("on mac");
    notes.push();
    expect(posted).toHaveLength(1);
    notes.push(true);
    expect(posted).toHaveLength(2);
    up = false;
    put(API, "written while it was away");
    up = true;
    notes.push();
    expect(posted.at(-1)!.body.notes.there).toContain("while it was away");
    folders.file("there", null);
    notes.push();
    expect(posted.at(-1)!.body.notes).toEqual({});
  });

  test("what a paired machine says reaches its session here, and only sessions here", () => {
    expect(notes.fromPeer("pc", { notes: { here: "theirs", nobody: "x", loose: 5 } })).toBe(true);
    expect(notes.contextFor("here")).toBe("theirs");
    expect(notes.contextFor("loose")).toBeUndefined();
    expect(notes.fromPeer("pc", { notes: [] })).toBe(false);
    expect(existsSync(join(notes.notesDir, "general.md"))).toBe(false);
  });

  test("a file edited in another editor counts as well", () => {
    put(API, "mine");
    writeFileSync(join(notes.notesDir, "the-api-api-0000.md"), "from zed");
    expect(notes.contextFor("here")).toContain("from zed");
  });
});
