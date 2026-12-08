// What of a reply is spoken, and which prompt counts as spoken (src/talk.ts). No whisper, no
// voice, no model: a turn with nothing to say needs none of them.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ServerMessage, Session } from "@henry/shared";
import { rmScratch } from "./sessiond-helper";

const home = mkdtempSync(join(tmpdir(), "henry-talk-"));
process.env.HENRY_HOME = home;
delete process.env.HENRY_PORT;

const talk = await import("../src/talk");

afterAll(async () => {
  await rmScratch(home);
});

const session = (over: Partial<Session> = {}) => ({ id: "s1", title: "henry", status: "running", kind: "claude", claudeActive: true, activity: "waiting", ...over }) as Session;
let sent: ServerMessage[] = [];
beforeEach(() => {
  talk.resetForTests();
  sent = [];
  talk.setBroadcast((m) => sent.push(m));
});

describe("spokenPart", () => {
  test("prose is spoken whole, without its markdown", () => {
    const { spoken, more } = talk.spokenPart("Sure. It's the **segmenter** that cuts clips, in `voice-audio`.\n\nSee [the doc](https://x.test/voice) for why.");
    expect(spoken).toBe("Sure. It's the segmenter that cuts clips, in voice-audio. See the doc for why.");
    expect(more).toBe(false);
  });

  test("a table, a code block or a heading ends what is spoken, and the rest is to read", () => {
    for (const rest of ["| a | b |\n|---|---|\n| 1 | 2 |", "```ts\nconst x = 1;\n```", "## Details\n\nMore prose down here.", "---\n\nfootnote"]) {
      expect(talk.spokenPart(`Two of them fail. The comparison is on screen.\n\n${rest}`)).toEqual({ spoken: "Two of them fail. The comparison is on screen.", more: true });
    }
  });

  test("a short list is said as sentences; a long one is left on screen", () => {
    expect(talk.spokenPart("Three things:\n- the mic stays open\n- Henry stops when you talk.\n- replies start sooner").spoken).toBe(
      "Three things: the mic stays open. Henry stops when you talk. replies start sooner.",
    );
    const long = talk.spokenPart(`Here they are:\n${Array.from({ length: 8 }, (_, i) => `${i + 1}. item ${i}`).join("\n")}`);
    expect(long).toEqual({ spoken: "Here they are:", more: true });
  });

  test("a reply that opens with a table has nothing to say", () => {
    expect(talk.spokenPart("| a | b |\n|---|---|\n| 1 | 2 |\n\nThat is all of them.")).toEqual({ spoken: "", more: true });
  });

  test("past the cap it stops at a sentence and says there is more", () => {
    const { spoken, more } = talk.spokenPart("One sentence here. Another one there. And a third.", 40);
    expect(spoken).toBe("One sentence here. Another one there.");
    expect(more).toBe(true);
  });

  test("snake_case and a decimal survive", () => {
    expect(talk.spokenPart("It took 3.5 seconds in read_history.").spoken).toBe("It took 3.5 seconds in read_history.");
  });
});

describe("chunks", () => {
  test("the first sentence goes alone, the rest a few at a time", () => {
    const parts = talk.chunks(`This is the first sentence of the reply. ${"Then a middling sentence follows it here. ".repeat(12).trim()}`);
    expect(parts[0]).toBe("This is the first sentence of the reply.");
    expect(parts.length).toBeGreaterThan(2);
    expect(parts.slice(1).every((p) => p.length <= 290)).toBe(true);
    expect(parts.join(" ")).toContain("Then a middling sentence follows it here.");
  });

  test("a first sentence too short to be worth a voice of its own takes the next with it", () => {
    expect(talk.chunks("Sure. It is the segmenter that does it. And more.")).toEqual(["Sure. It is the segmenter that does it.", "And more."]);
  });

  test("a short opening sentence goes by itself, and a long one is cut at a comma", () => {
    const reply = "That matches how it works. The first of those two turns was the one that started the voice, so the model was still loading while I answered, and you paid most of the old wait once more.";
    expect(talk.chunks(reply)[0]).toBe("That matches how it works.");
    const long = talk.chunks(reply.slice(27));
    expect(long[0]).toBe("The first of those two turns was the one that started the voice,");
    expect(long.join(" ")).toBe(reply.slice(27));
  });

  test("nothing in, nothing out", () => {
    expect(talk.chunks("")).toEqual([]);
  });
});

describe("a spoken turn", () => {
  test("only the prompt that ends with what was said is told it is being heard", () => {
    expect(talk.contextFor("s1", "anything")).toBeUndefined();
    talk.begin("s1", "How does the Segmenter decide where to cut?");
    expect(talk.contextFor("s1", "a prompt typed ahead of it")).toBeUndefined();
    expect(talk.contextFor("s2", "how does the segmenter decide where to cut")).toBeUndefined();
    expect(talk.contextFor("s1", "earlier words. How does the Segmenter decide where to cut? ")).toBe(talk.NOTE);
    // Once: the next prompt is typed unless talk mode sends it.
    expect(talk.contextFor("s1", "How does the Segmenter decide where to cut?")).toBeUndefined();
  });

  test("a send the session never took stops counting", () => {
    talk.begin("s1", "hello there", 1_000);
    expect(talk.contextFor("s1", "hello there", 1_000 + 11 * 60_000)).toBeUndefined();
    expect(talk.contextFor("s1", "hello there", 1_000 + 11 * 60_000)).toBeUndefined();
  });

  test("its reply ends the turn for the window even with nothing to say, and a typed turn says nothing", async () => {
    await talk.onStop(session(), "typed turn's reply");
    expect(sent).toEqual([]);
    talk.begin("s1", "run the tests");
    talk.contextFor("s1", "run the tests");
    expect(talk.answersAloud("s1")).toBe(true);
    await talk.onStop(session(), "   ");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ type: "talk:say", say: { sessionId: "s1", seq: 0, last: true, text: "" } });
    await talk.onStop(session(), "the next turn was typed");
    expect(sent).toHaveLength(1);
  });
});

describe("a daemon restarted mid-turn", () => {
  test("still reads the reply out, from the mark on the stored prompt, and only once", async () => {
    const db = await import("../src/db");
    const prompt = (ts: number, spoken: boolean) =>
      db.insertEvent({ id: crypto.randomUUID(), sessionId: "s9", ts, kind: "hook", hookEvent: "UserPromptSubmit", severity: "info", summary: "Prompt", payload: spoken ? { prompt: "hi", henrySpoken: true } : { prompt: "hi" } });
    const s9 = session({ id: "s9" });
    prompt(1_000, true);
    // Nothing in memory says this turn was spoken: that is the restart.
    await talk.onStop(s9, "");
    expect(sent).toHaveLength(1);
    await talk.onStop(s9, "");
    expect(sent).toHaveLength(1);
    prompt(2_000, false);
    await talk.onStop(s9, "");
    expect(sent).toHaveLength(1);
  });
});

describe("refusal", () => {
  test("only a running Claude that is not at a prompt of its own takes a spoken turn", () => {
    expect(talk.refusal(session())).toBeUndefined();
    expect(talk.refusal(undefined)).toBeDefined();
    expect(talk.refusal(session({ status: "exited" }))).toBeDefined();
    expect(talk.refusal(session({ kind: "shell", claudeActive: false }))).toBeDefined();
    expect(talk.refusal(session({ claudeActive: false }))).toBeDefined();
    expect(talk.refusal(session({ activity: "needsInput" }))).toContain("henry");
  });
});
