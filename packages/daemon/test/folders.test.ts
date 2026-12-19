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
  for (const f of folders.tree().folders) folders.remove(f.id);
  db.db.exec("DELETE FROM filed");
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
