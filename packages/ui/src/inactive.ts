import type { Session } from "@henry/shared";

/** A day, not the rail fade's hours: a night away must not empty the list by morning. */
export const INACTIVE_MS = 24 * 60 * 60_000;

/** Running, but you have not been with it for a day, Claude is idle in it (or it is a terminal),
 * and it wants nothing from you. A turn, a prompt, an ask or a due reminder makes it active again.
 * `activitySince` is no help here: a daemon restart re-derives "idle" as of now. */
export function isInactive(s: Session, asking: boolean, now: number): boolean {
  if (s.status !== "running" || asking || s.unseenSince !== undefined) return false;
  if (s.activity && s.activity !== "idle") return false;
  return now - Math.max(s.createdAt, s.lastInputAt ?? 0, s.lastSeenAt ?? 0) >= INACTIVE_MS;
}
