// Sessions with nothing going on are put to sleep, and come back when they are wanted.
//
// A Claude process holds a few hundred MB whether anything happens in it or not, and most of the
// rail sits between turns for hours. Once a turn has been over for `sleepAfterMinutes` (60 by
// default), with nothing left running, nobody looking and nothing on its way, the process is
// ended and the session kept asleep (sessions.ts): same row, its screen shown as it was. The hour
// is not arbitrary. Claude Code compacts a large idle conversation itself about 55 minutes after
// its last reply, just before its prompt cache lapses, so a wake resumes the compacted
// conversation and pays for a cache that was going cold anyway. Typing into it, a message or a
// coordinator's prompt starts Claude again on the same conversation (sessions.respawn, as
// restore.ts does after a crash), and what was typed goes in once it is listening.
import { existsSync } from "node:fs";
import type { Session } from "@henry/shared";
import * as activity from "./activity";
import * as attention from "./attention";
import { config } from "./config";
import * as db from "./db";
import * as engagement from "./engagement";
import { programName } from "./platform";
import { screens } from "./screen";
import { sessions } from "./sessions";
import * as topics from "./topics";
import { readThrough, stopTailing, transcriptPathOf } from "./transcript";

export const DEFAULT_SLEEP_AFTER_MIN = 60;
/** A value that is not a number is read as the default, never as a reason to check nonstop. */
const afterMs = () => {
  const m = Number(config.sleepAfterMinutes ?? DEFAULT_SLEEP_AFTER_MIN);
  return (Number.isFinite(m) ? m : DEFAULT_SLEEP_AFTER_MIN) * 60_000;
};
/** Checked once a minute; a threshold under four minutes (tests) is checked four times per span. */
const tickMs = () => Math.min(60_000, Math.max(250, afterMs() / 4));
/** After a woken Claude says it started, before what was typed while it slept goes in: on
 * Windows a key that lands as Claude Code starts is read twice. */
const SETTLE_MS = 1_500;
/** A woken Claude that never says it started still gets what was typed, this long after. */
const WAKE_GIVE_UP_MS = 30_000;
/** The modes `claude --permission-mode` takes; the hooks report the one a session is in. */
const PERMISSION_MODES = new Set(["acceptEdits", "auto", "bypassPermissions", "dontAsk", "plan"]);

export interface Candidate {
  session: Session;
  facts: activity.SleepFacts;
  /** It has an ask open for you. */
  asking: boolean;
  /** Messages or a coordinator's prompts are waiting for its turn to end. */
  queued: number;
  /** Something is typed in its input and not sent: keys since the turn ended, or words on screen. */
  draft: boolean;
  /** Its transcript is not read to the end yet, so work it left running may not be known. */
  unread: boolean;
}

/** Whether a session should be put to sleep now. */
export function sleepy(c: Candidate, afterMs: number, now: number): boolean {
  const s = c.session;
  if (afterMs <= 0 || s.asleepSince) return false;
  // A Claude Henry launched, which it can launch again on the same conversation. A terminal is
  // cheap, and one running claude inside is the user's shell, not Henry's to end.
  if (!relaunchable(s)) return false;
  if (s.activity !== "waiting" && s.activity !== "idle") return false;
  const f = c.facts;
  if (f.turnEndedAt === undefined || f.compacting || f.openTasks > 0 || f.scheduled) return false;
  if (c.asking || c.queued > 0 || c.draft || c.unread) return false;
  // Quiet since the turn ended, you last typed into it, and a window last had it in view.
  const quiet = Math.max(f.turnEndedAt, s.lastInputAt ?? 0, s.lastSeenAt ?? 0);
  return now - quiet >= afterMs;
}

export function tick(now = Date.now()): void {
  const after = afterMs();
  if (after <= 0) return;
  const asking = new Set(attention.open().map((a) => a.sessionId));
  for (const s of sessions.list()) {
    const facts = activity.sleepFacts(s.id, now);
    const draft = (facts.turnEndedAt !== undefined && engagement.typedSince(s.id, facts.turnEndedAt + 1)) || !!screens.inputText(s.id);
    if (!sleepy({ session: s, facts, asking: asking.has(s.id), queued: topics.queuedFor(s.id), draft, unread: !readThrough(s.id) }, after, now)) continue;
    if (sessions.sleep(s.id)) console.log(`[sleep] ${s.title} (${s.id.slice(0, 8)}) put to sleep, its turn over for ${Math.round((now - facts.turnEndedAt!) / 60_000)} min`);
  }
}

/** Sessions put to sleep only to be woken at once: a restart. */
const restarting = new Set<string>();

/** Whether Henry launched this Claude and can launch it again on the same conversation. */
function relaunchable(s: Session): boolean {
  return !s.peer && s.status === "running" && s.kind !== "shell" && !!s.claudeSessionId && programName(s.command ?? "") === "claude";
}

/**
 * You asked for it from the rail: the process ends and comes straight back on the same
 * conversation, in the same tab and permission mode, so it reads new MCP tools, settings and
 * CLAUDE.md. It is a sleep followed by a wake, mid-turn or not: you chose it. Returns why not.
 */
export function restart(id: string): string | undefined {
  const s = sessions.get(id);
  if (!s || !relaunchable(s)) return "not a Claude session Henry started here";
  if (s.asleepSince) return void wake(id);
  if (!sessions.sleep(id)) return "its process could not be ended";
  restarting.add(id);
  console.log(`[sleep] ${s.title} (${id.slice(0, 8)}) restarting`);
  return undefined;
}

/** The mode the session was in, from its latest hook that says. */
function permissionMode(id: string): string | undefined {
  for (const e of db.listEvents({ sessionId: id, limit: 50 })) {
    const mode = (e.payload as { permission_mode?: unknown } | undefined)?.permission_mode;
    if (typeof mode === "string") return PERMISSION_MODES.has(mode) ? mode : undefined;
  }
  return undefined;
}

/** Sessions starting again, until their Claude says it is listening. */
const waking = new Map<string, ReturnType<typeof setTimeout>>();

export async function wake(id: string): Promise<void> {
  const s = sessions.get(id);
  if (!s?.asleepSince || waking.has(id)) return;
  waking.set(id, setTimeout(() => listening(id), WAKE_GIVE_UP_MS));
  try {
    const topic = topics.inherit(s, true);
    const mode = permissionMode(id);
    const extraArgs = [...(topic.extraArgs ?? []), ...(mode ? ["--permission-mode", mode] : [])];
    const path = transcriptPathOf(s);
    const back = await sessions.respawn(s, { ...topic, extraArgs, resume: !!path && existsSync(path), wake: true });
    if (!back) throw new Error("it is not asleep, or not yet");
    // After the respawn's reset, which clears the saved screen: until Claude draws, this is what
    // says the key was heard.
    sessions.say(id, "waking it; what you type goes in once Claude is back");
    console.log(`[sleep] ${s.title} (${id.slice(0, 8)}) woken${mode ? ` in ${mode} mode` : ""}`);
  } catch (e) {
    clearTimeout(waking.get(id));
    waking.delete(id);
    console.error(`[sleep] ${s.title} (${id.slice(0, 8)}) could not be woken: ${(e as Error).message}`);
    // Still asleep, what was typed stays for the next try (a key, or falling asleep finishing).
    // Otherwise it goes to whatever is there now, so keys never pile up behind a wake that failed.
    if (!sessions.get(id)?.asleepSince) {
      const typed = sessions.takePending(id);
      if (typed) sessions.write(id, typed);
    }
  }
}

/** Claude is back at its prompt: what was typed while it slept goes in. */
function listening(id: string): void {
  clearTimeout(waking.get(id));
  if (!waking.delete(id)) return;
  setTimeout(() => {
    const typed = sessions.takePending(id);
    if (typed) sessions.write(id, typed);
  }, SETTLE_MS);
}

let timer: ReturnType<typeof setTimeout> | undefined;
let wired = false;

/** After restore.ts, so a session brought back from a crash is not mistaken for a quiet one. */
export function start(): void {
  if (!wired) {
    wired = true;
    sessions.on("want", (id) => void wake(id));
    // Whether or not the ended process sent its SessionEnd (a SIGKILL sends none).
    sessions.on("slept", (id) => {
      activity.clear(id);
      stopTailing(id);
      if (restarting.delete(id)) void wake(id);
    });
    // Its SessionStart, seen as `waiting`, is how a woken Claude says it is at its prompt.
    sessions.on("update", (s) => {
      if (waking.has(s.id) && !s.asleepSince && s.activity === "waiting") listening(s.id);
    });
  }
  if (timer) return;
  // A timeout chain, not an interval, so an edited sleepAfterMinutes sets the next wait.
  const next = () => {
    timer = setTimeout(() => {
      try {
        tick();
      } catch (e) {
        console.error("[sleep] check failed:", e);
      }
      next();
    }, tickMs());
  };
  next();
}

export function stop(): void {
  clearTimeout(timer);
  timer = undefined;
}
