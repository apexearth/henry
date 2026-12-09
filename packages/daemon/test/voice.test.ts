// Answer parsing and session matching (src/voice.ts). Pure: no whisper, no daemon, no audio.
import { describe, expect, test } from "bun:test";
import type { Session } from "@henry/shared";
import { biasFrom, canonicalize, conversationNames, hasSpeech, withoutStockPhrases, matchSession, parseAnswer, recentThread, relaySafe, remember, resetThreadForTests, resolveOpen, smoothDictation, threadBlock, tidyHolds } from "../src/voice";

const session = (id: string, title: string) => ({ id, title }) as Session;

const live = [
  session("s1", "dune vs squid"),
  session("s2", "henry voice panel"),
  session("s3", "off-chain indexer"),
];

describe("parseAnswer", () => {
  test("plain answers are spoken whole", () => {
    expect(parseAnswer("Tests pass, seventy-one of seventy-one.")).toEqual({ spoken: "Tests pass, seventy-one of seventy-one." });
  });

  test("a GO line is lifted off the front and the rest is spoken", () => {
    const { spoken, go } = parseAnswer("GO: dune vs squid\nIt finished the backfill and is waiting on you.");
    expect(go).toBe("dune vs squid");
    expect(spoken).toBe("It finished the backfill and is waiting on you.");
  });

  test("GO only counts on the first line, so a mid-sentence mention is just speech", () => {
    const { spoken, go } = parseAnswer("It said GO: somewhere in the log.");
    expect(go).toBeUndefined();
    expect(spoken).toBe("It said GO: somewhere in the log.");
  });

  test("a GO with nothing after it still switches", () => {
    expect(parseAnswer("GO: henry voice panel")).toEqual({ spoken: "", go: "henry voice panel" });
  });

  test("TELL carries the message beneath it and speaks nothing itself", () => {
    const { spoken, tell } = parseAnswer("TELL: dune vs squid\nStop the backfill and check the queue depth first.");
    expect(tell).toEqual({ name: "dune vs squid", message: "Stop the backfill and check the queue depth first." });
    expect(spoken).toBe("");
  });

  test("a multi-line TELL keeps every line of the message", () => {
    const { tell } = parseAnswer("TELL: henry\nFirst, land the fix.\nThen run the tests.");
    expect(tell?.message).toBe("First, land the fix.\nThen run the tests.");
  });

  test("TELL with no message is not a relay", () => {
    expect(parseAnswer("TELL: henry").tell).toEqual({ name: "henry", message: "" });
  });

  test("only the first line is a directive, so a spoken \"tell\" is just speech", () => {
    const out = parseAnswer("I would tell: the indexer to slow down, but it already stopped.");
    expect(out.tell).toBeUndefined();
    expect(out.go).toBeUndefined();
  });

  test("OPEN names a repo and carries the first prompt beneath it", () => {
    const { spoken, open } = parseAnswer("OPEN: henry on mini\nAdd a test for the retention sweep.");
    expect(open).toEqual({ name: "henry on mini", message: "Add a test for the retention sweep." });
    expect(spoken).toBe("");
  });

  test("OPEN with nothing after it opens a session with no prompt", () => {
    expect(parseAnswer("OPEN: dune-vs-squid").open).toEqual({ name: "dune-vs-squid", message: "" });
  });
});

// Which repo, on which machine, an OPEN means. `repos` lists this machine's first, so a name
// held on two machines opens here unless the model said otherwise.
describe("resolveOpen", () => {
  const repos = [
    { name: "henry", path: "/me/code/henry" },
    { name: "dune-vs-squid", path: "/me/code/dune-vs-squid" },
    { name: "henry", path: "/other/henry", peer: "mini" },
    { name: "arm", path: "/other/arm", peer: "mini" },
  ];
  const peers = ["mini"];

  test("a bare name picks this machine's copy first", () => {
    expect(resolveOpen("henry", repos, peers)).toEqual({ name: "henry", path: "/me/code/henry" });
  });

  test("\"on <peer>\" picks that machine's copy", () => {
    expect(resolveOpen("henry on mini", repos, peers)?.path).toBe("/other/henry");
    expect(resolveOpen("Henry on Mini", repos, peers)?.path).toBe("/other/henry");
  });

  test("a repo that only exists on a peer is found without naming the machine", () => {
    expect(resolveOpen("arm", repos, peers)?.peer).toBe("mini");
  });

  test("\"on\" followed by something that is not a machine stays part of the name", () => {
    // whisper's "dune versus squid on this machine": no peer called "machine", so the whole
    // phrase is matched, and containment still finds the repo.
    expect(resolveOpen("dune versus squid on machine", repos, peers)?.path).toBe("/me/code/dune-vs-squid");
  });

  test("a peer that has no such repo does not fall back to another machine's", () => {
    expect(resolveOpen("dune-vs-squid on mini", repos, peers)).toBeUndefined();
  });

  test("nothing close matches nothing", () => {
    expect(resolveOpen("grocery list", repos, peers)).toBeUndefined();
  });
});

// A relayed message is typed into another agent's prompt. The promise that it is never *sent*
// is enforced here and nowhere else: pty:input is a raw write, so a stray newline is an Enter.
describe("relaySafe", () => {
  test("newlines become spaces, so a multi-line relay cannot submit itself", () => {
    expect(relaySafe("First, land the fix.\nThen run the tests.")).toBe("First, land the fix. Then run the tests.");
  });

  test("a carriage return — an Enter to every terminal — does not survive", () => {
    expect(relaySafe("do the thing\rrm -rf /")).toBe("do the thing rm -rf /");
    expect(relaySafe("trailing\r\n")).toBe("trailing");
  });

  test("escape sequences and other C0 controls are dropped", () => {
    expect(relaySafe("plain\x1b[31mred\x07")).toBe("plain[31mred");
    expect(relaySafe("nul\x00byte")).toBe("nulbyte");
  });

  test("a payload is capped rather than passed through", () => {
    expect(relaySafe("x".repeat(5_000)).length).toBe(1_000);
  });

  test("ordinary text is left alone", () => {
    expect(relaySafe("  Stop the backfill and check the queue depth.  ")).toBe("Stop the backfill and check the queue depth.");
  });
});

// Telling whisper a word exists makes it likelier, not certain: it writes what English suggests
// ("sub-squid", "session D"). These put the spelling back.
describe("canonicalize", () => {
  const terms = [
    { term: "subsquid", source: "you" as const },
    { term: "sessiond", source: "you" as const },
    { term: "FilePicker", source: "file" as const },
    { term: "off-chain", source: "repo" as const },
  ];

  test("a hyphen whisper invented is removed", () => {
    expect(canonicalize("deploy the sub-squid indexer", terms)).toBe("deploy the subsquid indexer");
  });

  test("a word split in two is rejoined", () => {
    expect(canonicalize("did session d restart", terms)).toBe("did sessiond restart");
    expect(canonicalize("open the file picker please", terms)).toBe("open the FilePicker please");
  });

  test("sentence punctuation survives the substitution", () => {
    expect(canonicalize("use sub-squid.", terms)).toBe("use subsquid.");
  });

  test("a term whisper spelled correctly is left alone", () => {
    expect(canonicalize("subsquid is fine", terms)).toBe("subsquid is fine");
  });

  test("a hyphen that belongs is restored too", () => {
    expect(canonicalize("the off chain repo", terms)).toBe("the off-chain repo");
  });

  test("a word in a capitalised filename stays an ordinary word", () => {
    const files = [
      { term: "TODO", source: "file" as const },
      { term: "ISSUES", source: "file" as const },
      { term: "Issues", source: "file" as const },
    ];
    expect(canonicalize("add it to the to-do list", files)).toBe("add it to the to-do list");
    expect(canonicalize("any issues with it", files)).toBe("any issues with it");
    // Your own word list still wins: you asked for that spelling.
    expect(canonicalize("check the to-do", [{ term: "TODO", source: "you" as const }])).toBe("check the TODO");
  });

  test("text with no known terms is untouched", () => {
    expect(canonicalize("nothing to see here", terms)).toBe("nothing to see here");
    expect(canonicalize("anything", [])).toBe("anything");
  });
});

// Whisper hears a pause as "...": "make it... Better", or a clip ending "make it...".
describe("smoothDictation", () => {
  const terms = [{ term: "Henry", source: "you" as const }];

  test("a pause's dots go and the next word continues the sentence", () => {
    expect(smoothDictation("So... I'm curious if we can make it... Better.", [])).toBe("So I'm curious if we can make it better.");
    expect(smoothDictation("If we can make it…", [])).toBe("If we can make it");
    expect(smoothDictation("... and then", [])).toBe("and then");
  });

  test("whisper's own casing and full stops are left alone", () => {
    expect(smoothDictation("Then run it.", [])).toBe("Then run it.");
    expect(smoothDictation("Why not?", [])).toBe("Why not?");
  });

  test("I, known names and acronyms keep their capitals after a pause", () => {
    expect(smoothDictation("and... I'm not sure", [])).toBe("and I'm not sure");
    expect(smoothDictation("wait... Henry knows", terms)).toBe("wait Henry knows");
    expect(smoothDictation("the... API calls", [])).toBe("the API calls");
  });
});

describe("tidyHolds", () => {
  const raw = "so the thing is. the segment or cuts it every pause and then. nothing reads the hole thing";
  test("the same words put right hold", () => {
    expect(tidyHolds(raw, "So the thing is, the segmenter cuts at every pause, and then nothing reads the whole thing.")).toBe(true);
  });
  test("an answer, a summary or nothing does not", () => {
    expect(tidyHolds(raw, "You're right, I can add a second pass that rereads the turn before it is sent.")).toBe(false);
    expect(tidyHolds(raw, "The segmenter cuts.")).toBe(false);
    expect(tidyHolds(raw, "")).toBe(false);
  });
});

describe("withoutStockPhrases", () => {
  test("a clip that is only a video's sign-off is nothing", () => {
    for (const s of ["Thanks for watching!", " Thank you so much for watching.", "Please subscribe.", "you", "Subtitles by the Amara.org community", " (dramatic music)", "*sighs*", "♪ ♪"]) {
      expect(withoutStockPhrases(s)).toBe("");
    }
  });

  test("a clip that is only a caption for some sound, or only punctuation, is nothing", () => {
    for (const s of ["*ding*", " *sad*", "(bell rings)", "[click] *ding*", "-", " ... "]) expect(withoutStockPhrases(s)).toBe("");
  });

  test("a sign-off tacked onto real words goes and the words stay", () => {
    expect(withoutStockPhrases("Run the tests again. Thanks for watching!")).toBe("Run the tests again.");
    expect(withoutStockPhrases("(upbeat music) Ship it.")).toBe("Ship it.");
  });

  test("parentheses you meant are kept", () => {
    expect(withoutStockPhrases("Rename it (the old one) first.")).toBe("Rename it (the old one) first.");
  });

  test("the same words inside a real sentence are kept", () => {
    expect(withoutStockPhrases("Thank you, that fixed it.")).toBe("Thank you, that fixed it.");
    expect(withoutStockPhrases("Can you check the subscribe button?")).toBe("Can you check the subscribe button?");
    expect(withoutStockPhrases("Did you mean you?")).toBe("Did you mean you?");
  });
});

describe("conversationNames", () => {
  test("names come out of prose; ordinary words do not", () => {
    const said = conversationNames([
      "The resize goes through ConPTY, and `sessiond` keeps the PTYs. Kokoro reads it aloud.",
      "Then smoothDictation drops the half-written dots and voice_audio5 hands it to the `whisper-cpp` build.",
    ]);
    expect(said).toEqual(expect.arrayContaining(["ConPTY", "sessiond", "smoothDictation", "voice_audio5", "whisper-cpp"]));
    for (const w of ["The", "resize", "Then", "drops", "aloud", "half-written"]) expect(said).not.toContain(w);
  });

  test("a capital that starts a sentence is not a name, one mid-sentence is", () => {
    expect(conversationNames(["Kokoro is slow. Piper is fast."])).toEqual([]);
    expect(conversationNames(["use Piper instead"])).toEqual(["Piper"]);
  });

  test("a capital on a word that is lower case elsewhere is a label, not a name", () => {
    expect(conversationNames(["open the Notes panel and add two notes"])).toEqual([]);
  });

  test("extensions, numbers, tags and links are skipped", () => {
    const said = conversationNames(["edit `config.json` on port 14711 <system-reminder>x</system-reminder> see https://ex-ample.com/fooBar"]);
    expect(said).toEqual(["config"]);
  });

  test("a long hyphenated term said twice is jargon; once, or two words, is English", () => {
    const said = conversationNames(["Run speech-to-text on it.", "The speech-to-text is up-to-date and half-written, half-written."]);
    expect(said).toEqual(["speech-to-text"]);
  });

  test("the most often said come first, and the list is capped", () => {
    const said = conversationNames(["`alpha` `beta` `beta` `gamma` `gamma` `gamma`"], 2);
    expect(said).toEqual(["gamma", "beta"]);
  });
});

describe("biasFrom", () => {
  const term = (t: string, source: "you" | "repo" = "repo") => ({ term: t, source });

  test("what does not fit is reported rather than silently cut", () => {
    const many = Array.from({ length: 200 }, (_, i) => term(`repository-number-${i}`));
    const { used, dropped, prompt } = biasFrom(many);
    expect(dropped.length).toBeGreaterThan(0);
    expect(used.length + dropped.length).toBe(many.length);
    expect(prompt.length).toBeLessThanOrEqual(700);
  });

  test("your own words are first, so a full list cannot push them out", () => {
    const { used } = biasFrom([term("subsquid", "you"), ...Array.from({ length: 200 }, (_, i) => term(`filler-${i}`))]);
    expect(used[0]?.term).toBe("subsquid");
  });

  test("a smaller budget leaves room for what was just said", () => {
    const many = Array.from({ length: 200 }, (_, i) => term(`repository-number-${i}`));
    expect(biasFrom(many, 500).prompt.length).toBeLessThanOrEqual(500);
  });

  test("no terms is no prompt at all", () => {
    expect(biasFrom([])).toEqual({ prompt: "", used: [], dropped: [] });
  });
});

describe("matchSession", () => {
  test("exact title", () => {
    expect(matchSession("dune vs squid", live)?.id).toBe("s1");
  });

  test("case and punctuation do not count", () => {
    expect(matchSession("Off-Chain Indexer.", live)?.id).toBe("s3");
  });

  test("whisper writing out \"versus\" still finds \"vs\"", () => {
    expect(matchSession("dune versus squid", live)?.id).toBe("s1");
  });

  test("a partial name matches the session that contains it", () => {
    expect(matchSession("voice panel", live)?.id).toBe("s2");
  });

  test("the best word overlap wins when nothing matches literally", () => {
    expect(matchSession("the squid one", live)?.id).toBe("s1");
  });

  test("no overlap matches nothing rather than guessing", () => {
    expect(matchSession("grocery list", live)).toBeUndefined();
    expect(matchSession("", live)).toBeUndefined();
  });

  test("a title with nothing matchable in it does not capture every relay", () => {
    // Titles come from the terminal's OSC, so they can be emoji or CJK only. Such a title
    // normalizes to "", and "want.includes('')" is true for every input.
    const withJunk = [session("s9", "→ ···"), ...live];
    expect(matchSession("dune vs squid", withJunk)?.id).toBe("s1");
    expect(matchSession("something unrelated entirely", withJunk)).toBeUndefined();
  });
});

describe("hasSpeech", () => {
  /** A 16 kHz mono clip of `seconds`, with `tone(t)` giving the amplitude at each sample. */
  const clip = (seconds: number, tone: (t: number) => number, offset = 0) => {
    const n = Math.round(seconds * 16_000);
    const buf = new ArrayBuffer(offset + 44 + n * 2);
    const view = new DataView(buf, offset);
    for (let i = 0; i < n; i++) view.setInt16(44 + i * 2, Math.round(Math.max(-1, Math.min(1, tone(i / 16_000))) * 0x7fff), true);
    return new Uint8Array(buf, offset, 44 + n * 2);
  };
  const noise = (level: number) => (_t: number) => (Math.random() * 2 - 1) * level;
  const tone = (level: number) => (t: number) => Math.sin(2 * Math.PI * 200 * t) * level;

  test("a held-but-silent mic is not speech", () => {
    expect(hasSpeech(clip(2, () => 0))).toBe(false);
    expect(hasSpeech(clip(2, noise(0.003)))).toBe(false);
  });

  test("a short quiet word is", () => {
    // 150 ms at -30 dBFS in the middle of a second of near-silence.
    expect(hasSpeech(clip(1, (t) => (t > 0.4 && t < 0.55 ? tone(0.03)(t) : noise(0.002)(t))))).toBe(true);
  });

  test("a single click is not", () => {
    expect(hasSpeech(clip(1, (t) => (t > 0.5 && t < 0.52 ? 0.9 : 0)))).toBe(false);
  });

  test("a clip shorter than a frame, or with no data, is not", () => {
    expect(hasSpeech(clip(0.01, tone(0.5)))).toBe(false);
    expect(hasSpeech(new Uint8Array(10))).toBe(false);
  });

  test("an unaligned body is read the same", () => {
    expect(hasSpeech(clip(1, tone(0.1), 1))).toBe(true);
  });
});

describe("thread", () => {
  const t0 = 1_000_000;
  const minutes = (n: number) => n * 60_000;

  test("is empty until something is said, and then reads oldest first", () => {
    resetThreadForTests();
    expect(threadBlock(t0)).toBe("");
    remember("what is the indexer doing", "Backfilling blocks, about halfway.", t0);
    remember("and the other one", "Dune vs squid is waiting on you.", t0 + minutes(1));
    const block = threadBlock(t0 + minutes(2));
    expect(block).toContain("User: what is the indexer doing\nYou: Backfilling blocks, about halfway.");
    expect(block.indexOf("indexer")).toBeLessThan(block.indexOf("other one"));
  });

  test("a long silence starts a new conversation", () => {
    resetThreadForTests();
    remember("hello", "Hi.", t0);
    expect(recentThread(t0 + minutes(29))).toHaveLength(1);
    expect(recentThread(t0 + minutes(31))).toHaveLength(0);
    expect(threadBlock(t0 + minutes(31))).toBe("");
  });

  test("keeps the newest exchanges when it is full, and flattens each to a line", () => {
    resetThreadForTests();
    for (let i = 0; i < 15; i++) remember(`q${i}`, `a${i}\nsecond line`, t0 + i);
    const turns = recentThread(t0 + 15);
    expect(turns).toHaveLength(10);
    expect(turns[0].user).toBe("q5");
    expect(turns[9].henry).not.toContain("\n");
  });
});
