import { describe, expect, test } from "bun:test";
import { besideOf, offer, splitTyped, trimEnd } from "../src/folders";

describe("the folder adder's paths", () => {
  test("beside a folder is its parent, on either separator", () => {
    expect(besideOf("/Users/c/code/henry")).toBe("/Users/c/code/");
    expect(besideOf("/Users/c/code/henry/")).toBe("/Users/c/code/");
    expect(besideOf("C:\\Users\\c\\code\\henry")).toBe("C:\\Users\\c\\code\\");
    expect(besideOf("~/notes")).toBe("~/");
    expect(besideOf("/")).toBe("");
    expect(besideOf("notes")).toBe("");
  });

  test("what is typed is a folder and the start of a name in it", () => {
    expect(splitTyped("/Users/c/code/he")).toEqual({ dir: "/Users/c/code/", part: "he" });
    expect(splitTyped("/Users/c/code/")).toEqual({ dir: "/Users/c/code/", part: "" });
    expect(splitTyped("C:\\code\\ff")).toEqual({ dir: "C:\\code\\", part: "ff" });
    expect(splitTyped("notes")).toEqual({ dir: "", part: "notes" });
  });

  test("names that start with it come before names that contain it, and dot folders wait for a dot", () => {
    const dirs = [".git", "arduino-ff", "ff", "henry", "off-chain"];
    expect(offer(dirs, "")).toEqual(["arduino-ff", "ff", "henry", "off-chain"]);
    expect(offer(dirs, "FF")).toEqual(["ff", "arduino-ff", "off-chain"]);
    expect(offer(dirs, ".g")).toEqual([".git"]);
    expect(offer(dirs, "zz")).toEqual([]);
  });

  test("a trailing separator goes, a root stays", () => {
    expect(trimEnd("/Users/c/code/")).toBe("/Users/c/code");
    expect(trimEnd("/")).toBe("/");
    expect(trimEnd("C:\\")).toBe("C:\\");
  });
});
