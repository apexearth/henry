// The user's notes (src/notes.ts): the files, what is kept of them, and what sessions are shown.
// Run: cd packages/daemon && bun test test/notes.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { GENERAL, pinsOf, type ServerMessage, type Session } from "@henry/shared";
import { rmScratch } from "./sessiond-helper";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "henry-notes-test-")));
process.env.HENRY_HOME = join(tmp, "home");
process.env.HENRY_PORT = "0";
const folders = await import("../src/folders");
const notes = await import("../src/notes");
const db = await import("../src/db");
afterAll(() => rmScratch(tmp));

const WORK = "work-0000";
const API = "api-00000";
const page = (id: string) => notes.pages().find((p) => p.id === id)!;
const put = (id: string, text: string) => notes.save(id, text, page(id).version);
const s = (id: string, extra: Partial<Session> = {}) => ({ id, title: id, cwd: `/w/${id}`, status: "running", kind: "claude", ...extra }) as Session;

let sent: Extract<ServerMessage, { type: "notes:page" }>[] = [];
let said: ServerMessage[] = [];

beforeEach(() => {
  rmSync(notes.notesDir, { recursive: true, force: true });
  db.db.exec("DELETE FROM folders; DELETE FROM filed");
  folders.resetForTests();
  folders.create(WORK, "Work");
  folders.create(API, "The API", WORK);
  for (const x of ["here", "there", "loose"]) folders.file(x, null);
  folders.file("here", API);
  folders.file("there", API);
  sent = [];
  said = [];
  notes.setDepsForTests({
    local: () => [s("here"), s("loose")],
    toPeers: (m) => void (m.type === "notes:page" && sent.push(m)),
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

  test("a copy is asked for by a page's id, and nothing else is a path", () => {
    writeFileSync(join(tmp, "2026-01-01.md"), "not a note");
    writeFileSync(join(tmp, "home", "2026-01-01.md"), "not a note");
    for (const id of ["../../..", "../..", "..", ".", "", "archive/x"]) expect(notes.earlier(id, "2026-01-01")).toBeUndefined();
  });

  test("a text replaced on purpose is copied first, whatever was copied today", () => {
    put(API, "yesterday");
    put(API, "all of today's writing");
    expect(notes.save(API, "yesterday", page(API).version, true)).toMatchObject({ ok: true });
    expect(page(API).days.map((d) => notes.earlier(API, d)).sort()).toEqual(["all of today's writing", "yesterday"]);
    // Twice within a second is two copies.
    notes.save(API, "third", page(API).version, true);
    notes.save(API, "fourth", page(API).version, true);
    expect(page(API).days).toHaveLength(4);
  });

  test("a page that cannot be read takes nothing else down, and is not written over", () => {
    put(API, "fine");
    mkdirSync(join(notes.notesDir, "general.md"));
    expect(page(API).text).toBe("fine");
    expect(Object.keys(notes.index())).toEqual([API]);
    expect(() => put(GENERAL, "x")).toThrow();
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
    put(API, `${"word ".repeat(700)}the point\nask Sam`);
    const prose = notes.contextFor("here")!;
    expect(prose).toContain("the point\nask Sam");
    expect(prose.length).toBeGreaterThan(2_500);
    put(API, `! ${"long ".repeat(40)}pin\n${"x".repeat(2_450)}`);
    expect(notes.contextFor("here")).toContain(`! ${"long ".repeat(40)}pin`);
  });

  test("shown again once Claude has lost its context", () => {
    put(API, "freeze on Friday");
    notes.contextFor("here");
    expect(notes.contextFor("here")).toBeUndefined();
    notes.forget("here");
    expect(notes.contextFor("here")).toContain("freeze on Friday");
  });

});

describe("the same pages on a paired machine", () => {
  const from = (id: string, text: string, stamp: number) => notes.fromPeer({ id, text, stamp });

  test("a page written here goes to the other machines with a clock, an untouched one does not", () => {
    expect(notes.greeting()).toEqual([]);
    put(API, "for both machines");
    expect(sent).toEqual([expect.objectContaining({ id: API, text: "for both machines" })]);
    const first = sent[0]!.stamp;
    writeFileSync(join(notes.notesDir, "the-api-api-0000.md"), "edited in zed");
    notes.changed();
    expect(sent[1]).toMatchObject({ id: API, text: "edited in zed" });
    expect(sent[1]!.stamp).toBeGreaterThan(first);
    expect(notes.greeting().map((m) => (m as { id: string }).id)).toEqual([API]);
  });

  test("the later change wins, and the page it replaced is kept under earlier", () => {
    put(API, "mine");
    const mine = sent[0]!.stamp;
    from(API, "mine", mine);
    from(API, "theirs, later", mine + 10);
    expect(page(API).text).toBe("theirs, later");
    expect(page(API).days.map((d) => notes.earlier(API, d))).toContain("mine");
    expect(said.at(-1)).toMatchObject({ type: "notes:update", page: API });
    sent = [];
    from(API, "theirs, older", mine + 5);
    expect(page(API).text).toBe("theirs, later");
    // Ours is the later one: it goes back, so the other machine catches up.
    expect(sent).toEqual([expect.objectContaining({ id: API, text: "theirs, later" })]);
  });

  test("the first time two copies meet, both are kept on one page", () => {
    put(GENERAL, "buy milk");
    from(GENERAL, "call Sam", 1);
    expect(page(GENERAL).text).toBe("buy milk\n\ncall Sam");
    expect(sent.at(-1)).toMatchObject({ id: GENERAL, text: "buy milk\n\ncall Sam" });
    // From then on they are one page: the later wins.
    from(GENERAL, "only this", sent.at(-1)!.stamp + 1);
    expect(page(GENERAL).text).toBe("only this");
  });

  test("an edit made over what both had replaces it, whatever the clocks say; one behind is sent ours", () => {
    put(API, "agreed");
    const v = page(API).version;
    from(API, "agreed", 1);
    notes.fromPeer({ id: API, text: "agreed, then edited there", stamp: 2, base: v });
    expect(page(API).text).toBe("agreed, then edited there");
    put(API, "edited here after");
    sent = [];
    from(API, "agreed, then edited there", 99_999_999_999_999);
    expect(page(API).text).toBe("edited here after");
    expect(sent).toEqual([expect.objectContaining({ text: "edited here after" })]);
  });

  test("an empty page here takes theirs; a page for a folder unknown here, or too big, is left", () => {
    from(API, "from the pc", 5);
    expect(page(API).text).toBe("from the pc");
    expect(sent).toEqual([]);
    from("not-a-folder-x", "x", 9);
    from(GENERAL, "x".repeat(300_000), 9);
    notes.fromPeer({ id: GENERAL, text: 5, stamp: 1 });
    expect(existsSync(join(notes.notesDir, "general.md"))).toBe(false);
  });

  test("a file edited in another editor counts as well", () => {
    put(API, "mine");
    writeFileSync(join(notes.notesDir, "the-api-api-0000.md"), "from zed");
    expect(notes.contextFor("here")).toContain("from zed");
  });
});
