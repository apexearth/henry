import { describe, expect, test } from "bun:test";
import type { FolderTree } from "@henry/shared";
import { dropFor } from "../src/filing";

// work > (api, web), home; a and b in api
const tree: FolderTree = {
  folders: [{ id: "work", name: "Work" }, { id: "api", name: "API", parentId: "work" }, { id: "web", name: "Web", parentId: "work" }, { id: "home", name: "Home" }],
  filed: { a: { folderId: "api", pos: 0 }, b: { folderId: "api", pos: 1 } },
};
const session = (id: string) => ({ kind: "session", id }) as const;
const folder = (id: string) => ({ kind: "folder", id }) as const;

describe("dropping a session", () => {
  test("on a filed row, before or after it", () => {
    expect(dropFor(session("x"), { kind: "session", id: "a", folderId: "api", at: 0.2 }, tree)).toMatchObject({ folderId: "api", before: "a", where: "before" });
    expect(dropFor(session("x"), { kind: "session", id: "a", folderId: "api", at: 0.8 }, tree)).toMatchObject({ folderId: "api", before: "b", where: "after" });
    expect(dropFor(session("x"), { kind: "session", id: "b", folderId: "api", at: 0.8 }, tree)).toMatchObject({ folderId: "api", before: undefined });
    // Just above itself is after what is already before it.
    expect(dropFor(session("b"), { kind: "session", id: "a", folderId: "api", at: 0.8 }, tree)).toMatchObject({ before: undefined });
    expect(dropFor(session("a"), { kind: "session", id: "a", folderId: "api", at: 0.8 }, tree)).toBeNull();
  });

  test("on a header goes in; on unfiled, header or row, comes out", () => {
    expect(dropFor(session("a"), { kind: "folder", id: "home", at: 0.1 }, tree)).toMatchObject({ folderId: "home", where: "into" });
    expect(dropFor(session("a"), { kind: "folder", id: null, at: 0.5 }, tree)).toMatchObject({ folderId: null });
    expect(dropFor(session("a"), { kind: "session", id: "x", folderId: null, at: 0.5 }, tree)).toMatchObject({ folderId: null, mark: "folder:" });
  });
});

describe("dropping a folder", () => {
  test("on a header's middle goes in, on its edges beside it", () => {
    expect(dropFor(folder("home"), { kind: "folder", id: "api", at: 0.5 }, tree)).toMatchObject({ folderId: "api", where: "into" });
    expect(dropFor(folder("home"), { kind: "folder", id: "api", at: 0.1 }, tree)).toMatchObject({ folderId: "work", before: "api" });
    expect(dropFor(folder("home"), { kind: "folder", id: "api", at: 0.9 }, tree)).toMatchObject({ folderId: "work", before: "web" });
    expect(dropFor(folder("web"), { kind: "folder", id: "home", at: 0.9 }, tree)).toMatchObject({ folderId: null, before: undefined });
  });

  test("on a row goes into that row's folder, and never into itself", () => {
    expect(dropFor(folder("home"), { kind: "session", id: "a", folderId: "api", at: 0.1 }, tree)).toMatchObject({ folderId: "api", where: "into" });
    expect(dropFor(folder("work"), { kind: "folder", id: "api", at: 0.5 }, tree)).toBeNull();
    expect(dropFor(folder("work"), { kind: "folder", id: "work", at: 0.1 }, tree)).toBeNull();
    expect(dropFor(folder("api"), { kind: "folder", id: null, at: 0.5 }, tree)).toMatchObject({ folderId: null, where: "into" });
  });
});
