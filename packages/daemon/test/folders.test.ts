// The folder tree (src/folders.ts) and what it means for sessions talking (src/messages.ts).
// Run: cd packages/daemon && bun test test/folders.test.ts
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderDistance, folderPath, folderById, mayTalk, type Session } from "@henry/shared";
import { rmScratch } from "./sessiond-helper";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "henry-folders-test-")));
process.env.HENRY_HOME = join(tmp, "home");
process.env.HENRY_PORT = "0";
const folders = await import("../src/folders");
const messages = await import("../src/messages");
const mail = await import("../src/mail");
const db = await import("../src/db");
afterAll(() => rmScratch(tmp));

const ids = { work: "work-0000", api: "api-00000", web: "web-00000", home: "home-0000" };
const names = (parentId?: string) => folders.tree().folders.filter((f) => f.parentId === parentId).map((f) => f.name);
const inside = (folderId: string) =>
  Object.entries(folders.tree().filed).filter(([, f]) => f.folderId === folderId).sort(([, a], [, b]) => a.pos - b.pos).map(([id]) => id);

// work > (api, web), home
beforeEach(() => {
  db.db.exec("DELETE FROM folders; DELETE FROM filed");
  folders.resetForTests();
  folders.create(ids.work, "Work");
  folders.create(ids.api, "API", ids.work);
  folders.create(ids.web, "Web", ids.work);
  folders.create(ids.home, "Home");
});

describe("the tree", () => {
  test("a path, an order of your own, and no folder inside itself", () => {
    expect(folderPath(folders.tree(), folderById(folders.tree(), ids.api))).toBe("Work / API");
    folders.move(ids.web, ids.work, ids.api);
    expect(names(ids.work)).toEqual(["Web", "API"]);
    folders.move(ids.home, null, ids.work);
    expect(names()).toEqual(["Home", "Work"]);
    expect(() => folders.move(ids.work, ids.api)).toThrow("inside itself");
    expect(() => folders.move(ids.work, ids.work)).toThrow("inside itself");
  });

  test("sessions keep the place they are put in, and are in one folder at most", () => {
    for (const s of ["a", "b", "c"]) folders.file(s, ids.api);
    folders.file("c", ids.api, "a");
    expect(inside(ids.api)).toEqual(["c", "a", "b"]);
    folders.file("a", ids.web);
    expect(inside(ids.api)).toEqual(["c", "b"]);
    folders.file("c", null);
    expect(folders.tree().filed.c).toBeUndefined();
  });

  test("deleting a folder moves what it held up one, and out of folders from the top", () => {
    folders.file("w", ids.work);
    folders.file("a", ids.api);
    folders.create("deep-0000", "Deep", ids.api);
    folders.remove(ids.api);
    expect(names(ids.work)).toEqual(["Web", "Deep"]);
    expect(inside(ids.work)).toEqual(["w", "a"]);
    folders.remove(ids.work);
    expect(names()).toEqual(["Home", "Web", "Deep"]);
    expect(folders.tree().filed).toEqual({});
  });

  test("a name is one line and never empty; a directory goes with its machine", () => {
    folders.update(ids.api, { name: "  the\nAPI " });
    folders.update(ids.api, { name: "   " });
    folders.update(ids.api, { cwd: "/x", peer: "mac" });
    expect(folderById(folders.tree(), ids.api)).toMatchObject({ name: "the API", cwd: "/x", peer: "mac" });
    folders.update(ids.api, { cwd: null });
    expect(folderById(folders.tree(), ids.api)!.peer).toBeUndefined();
  });
});

describe("near and private", () => {
  const s = (id: string, extra: Partial<Session> = {}) =>
    ({ id: `${id}0000000-x`, title: id, cwd: `/w/${id}`, status: "running", kind: "claude", activity: "waiting", ...extra }) as Session;
  const [lead, api, api2, web, home, loose] = ["lead", "apia", "apib", "webs", "home", "free"].map((n) => s(n));
  const far = s("maca", { peer: "mac" });
  const ask = (from: Session, to: Session) => messages.send({ to: to!.id, text: "hi" }, { sessionId: from!.id });

  beforeEach(() => {
    messages.setDepsForTests({ local: () => [lead!, api!, api2!, web!, home!, loose!], peerSessions: () => [far], me: () => "desk" });
    mail.setDepsForTests({ local: () => [], type: () => {}, typing: () => false, untype: () => {}, input: () => undefined, enter: () => {}, post: () => Promise.resolve(Response.json({ outcome: "sent" })) });
    folders.file(lead!.id, ids.work);
    for (const x of [api!, api2!, far]) folders.file(x.id, ids.api);
    folders.file(web!.id, ids.web);
    folders.file(home!.id, ids.home);
  });

  test("the list is nearest first, and counts the rest until asked for", () => {
    const out = messages.directory("", { sessionId: api!.id });
    expect(out).toContain('in the user\'s folder "Work / API"');
    expect(out.split("\n").slice(1, -1).map((l) => l.match(/"(\w+)"/)![1])).toEqual(["apib", "maca", "lead", "webs"]);
    expect(out).toContain('(2 more outside "Work"; find them with filter)');
    expect(messages.directory("home", { sessionId: api!.id })).toContain('"home" [home0000] on desk (this machine) · in "Home"');
    expect(messages.directory("", { sessionId: loose!.id }).split("\n")).toHaveLength(7);
  });

  test("a session is told who is beside it, once, until that changes", () => {
    const first = messages.neighbours(api!.id)!;
    expect(first).toContain('"Work / API"');
    expect(first).toContain('"apib" [apib0000], "maca" [maca0000], "lead" [lead0000] in "Work"');
    expect(first).not.toContain("webs");
    expect(messages.neighbours(api!.id)).toBeUndefined();
    folders.file(api2!.id, null);
    expect(messages.neighbours(api!.id)).not.toContain("apib");
    expect(messages.neighbours(home!.id)).toBeUndefined();
    expect(messages.neighbours(loose!.id)).toBeUndefined();
  });

  test("a private folder is a wall both ways, whichever machine is asking", async () => {
    folders.update(ids.api, { private: true });
    expect(await ask(api!, api2!)).toContain("in the mailbox");
    expect(await ask(api!, far)).toContain("mac has it");
    for (const [a, b] of [[api!, lead!], [lead!, api!], [loose!, api!], [api!, loose!], [web!, far]] as const) await expect(ask(a, b)).rejects.toThrow("private folder");
    expect(messages.directory("", { sessionId: lead!.id })).not.toContain("apia");
    expect(messages.directory("", { sessionId: api!.id })).toContain("The folder is private");
    expect(messages.fromPeer("mac", { from: far.id, to: web!.id, text: "hi" })).toMatchObject({ ok: false });
    expect(messages.fromPeer("mac", { from: "stranger", to: api!.id, text: "hi" })).toMatchObject({ ok: false });
    expect(messages.fromPeer("mac", { from: far.id, to: api!.id, text: "hi" })).toMatchObject({ ok: true });
  });

  test("one private folder inside another keeps its own to itself", () => {
    folders.update(ids.work, { private: true });
    const t = () => folders.tree();
    expect(mayTalk(t(), lead!.id, api!.id)).toBe(true);
    expect(mayTalk(t(), lead!.id, home!.id)).toBe(false);
    folders.update(ids.api, { private: true });
    expect(mayTalk(t(), lead!.id, api!.id)).toBe(false);
    expect(folderDistance(t(), web!.id, api!.id)).toBe(2);
    expect(folderDistance(t(), loose!.id, api!.id)).toBe(Infinity);
  });
});

describe("the same tree on another machine", () => {
  const sent: unknown[] = [];
  const gone: [string, string | undefined, boolean][] = [];
  folders.init({
    machines: { own: () => "KEY-HERE", keyOf: (n) => (n === "pc" ? "KEY-PC" : undefined), nameOf: (k) => (k === "KEY-PC" ? "pc" : undefined) },
    toPeers: (m) => sent.push(m),
    gone: (id, into, merged) => gone.push([id, into, merged]),
  });
  const theirs = () => structuredClone(folders.replica());
  const rec = (id: string, name: string, extra: object = {}) => ({ id, name, pos: 0, stamp: 1, placed: 1, ...extra });
  const settle = () => new Promise((ok) => setTimeout(ok, 150));

  test("the first time two trees meet, folders of the same name in the same place become one", async () => {
    folders.file("s-here", ids.api);
    folders.merge({
      folders: [rec("aaa-work-pc", "work"), rec("pc-api-0000", "API", { parentId: "aaa-work-pc" }), rec("pc-only-000", "Games")],
      filed: [{ sessionId: "s-pc", folderId: "pc-api-0000", pos: 0, stamp: 1 }],
    });
    // "aaa-work-pc" is the lower id: it is what both become. Its API and ours are the same folder too.
    expect(names().sort()).toEqual(["Games", "Home", "work"]);
    expect(names("aaa-work-pc")).toEqual(["API", "Web"]);
    const api = folders.tree().folders.find((f) => f.name === "API")!.id;
    expect(api).toBe(ids.api);
    expect(inside(api).sort()).toEqual(["s-here", "s-pc"]);
    expect(gone).toContainEqual([ids.work, "aaa-work-pc", true]);
    expect(gone).toContainEqual(["pc-api-0000", ids.api, true]);
    sent.length = 0;
    await settle();
    expect(sent).toHaveLength(1);
  });

  test("the later change wins, a rename and a move each on their own clock", () => {
    const r = theirs();
    const api = r.folders.find((f) => f.id === ids.api)!;
    api.name = "Gateway";
    api.stamp = Date.now() + 10_000;
    folders.move(ids.api, ids.home);
    folders.merge(r);
    expect(folderById(folders.tree(), ids.api)).toMatchObject({ name: "Gateway", parentId: ids.home });
    const old = theirs();
    old.folders.find((f) => f.id === ids.api)!.name = "Too late";
    old.folders.find((f) => f.id === ids.api)!.stamp = 5;
    folders.merge(old);
    expect(folderById(folders.tree(), ids.api)!.name).toBe("Gateway");
  });

  test("a folder deleted there is deleted here, and what was filed in it here moves where its contents went", () => {
    folders.file("late", ids.api);
    const r = theirs();
    const api = r.folders.find((f) => f.id === ids.api)!;
    Object.assign(api, { gone: true, into: ids.work, stamp: Date.now() + 20_000 });
    folders.merge(r);
    expect(folderById(folders.tree(), ids.api)).toBeUndefined();
    expect(folders.tree().filed.late?.folderId).toBe(ids.work);
    expect(gone.at(-1)).toEqual([ids.api, ids.work, false]);
    // A change to its name made later elsewhere does not bring it back.
    const again = theirs();
    Object.assign(again.folders.find((f) => f.id === ids.api)!, { gone: undefined, name: "back?", stamp: Date.now() + 99_000 });
    folders.merge(again);
    expect(folderById(folders.tree(), ids.api)).toBeUndefined();
  });

  test("each moved into the other on two machines at once: the later move gives way", () => {
    folders.move(ids.home, ids.web);
    const r = theirs();
    Object.assign(r.folders.find((f) => f.id === ids.work)!, { parentId: ids.home, placed: Date.now() + 30_000 });
    folders.merge(r);
    const t = folders.tree();
    expect(folderById(t, ids.work)!.parentId).toBeUndefined();
    expect(folderPath(t, folderById(t, ids.home))).toBe("Work / Web / Home");
  });

  test("a directory names its machine by key on the wire and by name here", () => {
    folders.update(ids.web, { cwd: "/w", peer: "pc" });
    folders.update(ids.home, { cwd: "/h" });
    const r = theirs();
    expect(r.folders.find((f) => f.id === ids.web)!.machine).toBe("KEY-PC");
    expect(r.folders.find((f) => f.id === ids.home)!.machine).toBe("KEY-HERE");
    Object.assign(r.folders.find((f) => f.id === ids.web)!, { machine: "KEY-HERE", stamp: Date.now() + 40_000 });
    Object.assign(r.folders.find((f) => f.id === ids.home)!, { machine: "KEY-THIRD", stamp: Date.now() + 40_000 });
    folders.merge(r);
    expect(folderById(folders.tree(), ids.web)!.peer).toBeUndefined();
    expect(folderById(folders.tree(), ids.home)!.peer).toBe("machine KEY-THIR");
    expect(theirs().folders.find((f) => f.id === ids.home)!.machine).toBe("KEY-THIRD");
  });

  test("the same tree is not sent back; a tree that is not one is ignored", async () => {
    await settle();
    sent.length = 0;
    folders.merge(theirs());
    folders.merge({ folders: "nope" });
    folders.merge({ folders: [{ id: "../x", name: 1 }], filed: [] });
    await settle();
    expect(sent).toHaveLength(0);
    expect(folderById(folders.tree(), "../x")).toBeUndefined();
  });
});
