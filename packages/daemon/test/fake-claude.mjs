// A stand-in for Claude Code (sleep.test.ts puts a `claude` that runs this first on the daemon's
// PATH). It says how it was started, posts the hooks Henry reads a real one by, writes an empty
// transcript so a wake has a conversation to resume, and echoes each line typed into it.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const flag = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : undefined;
};
const resumed = flag("--resume");
const id = resumed ?? flag("--session-id") ?? "";
// Where Claude Code keeps it (transcript.ts reads it there once the tailer has stopped), under
// the test's own CLAUDE_CONFIG_DIR; never the user's ~/.claude.
const projects = process.env.CLAUDE_CONFIG_DIR ? join(process.env.CLAUDE_CONFIG_DIR, "projects", process.cwd().replace(/[/\\:.]/g, "-")) : process.cwd();
mkdirSync(projects, { recursive: true });
const transcript = join(projects, `${id}.jsonl`);
writeFileSync(transcript, "", { flag: "a" });

async function hook(event, extra = {}) {
  const payload = { hook_event_name: event, session_id: id, cwd: process.cwd(), transcript_path: transcript, permission_mode: "auto", ...extra };
  try {
    await fetch(`http://127.0.0.1:${process.env.HENRY_PORT}/hook`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ henrySession: process.env.HENRY_SESSION ?? "", henryHookEvent: event, payload }),
    });
  } catch {}
}

process.stdout.write(`fake-claude ${resumed ? "resumed" : "fresh"} mode=${flag("--permission-mode") ?? "none"} size=${process.stdout.columns}x${process.stdout.rows}\r\n`);
await hook("SessionStart", { source: resumed ? "resume" : "startup" });

// Each line is a prompt and a turn, with the hooks a real one fires.
let buf = "";
let turns = Promise.resolve();
process.stdin.on("data", (d) => {
  buf += d.toString();
  for (let i = buf.search(/[\r\n]/); i >= 0; i = buf.search(/[\r\n]/)) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    turns = turns.then(async () => {
      await hook("UserPromptSubmit", { prompt: line });
      process.stdout.write(`got:${line}\r\n`);
      await hook("Stop", {});
    });
  }
});
