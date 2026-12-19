import { describe, expect, test } from "bun:test";
import type { Session } from "@henry/shared";
import { INACTIVE_MS, isInactive } from "../src/inactive";

const now = 10 * INACTIVE_MS;
const old = now - INACTIVE_MS;
const session = (over: Partial<Session> = {}): Session =>
  ({ id: "a", cwd: "/x", title: "x", createdAt: old, status: "running", ...over }) as Session;

describe("what the rail calls inactive", () => {
  test("a day without you, in an idle Claude session or a terminal", () => {
    expect(isInactive(session({ activity: "idle", lastInputAt: old, lastSeenAt: old }), false, now)).toBe(true);
    expect(isInactive(session({ kind: "shell" }), false, now)).toBe(true);
  });

  test("a daemon restart, which re-dates idle, does not bring it back", () => {
    expect(isInactive(session({ activity: "idle", activitySince: now }), false, now)).toBe(true);
  });

  test("any one recent touch keeps it", () => {
    for (const k of ["createdAt", "lastInputAt", "lastSeenAt"] as const)
      expect(isInactive(session({ [k]: old + 1 }), false, now)).toBe(false);
  });

  test("never while it works or wants you, however old", () => {
    for (const activity of ["working", "background", "needsInput", "waiting"] as const)
      expect(isInactive(session({ activity }), false, now)).toBe(false);
    expect(isInactive(session({ unseenSince: old }), false, now)).toBe(false);
    expect(isInactive(session(), true, now)).toBe(false);
  });

  test("an exited session is closed, not inactive", () => {
    expect(isInactive(session({ status: "exited" }), false, now)).toBe(false);
  });
});
