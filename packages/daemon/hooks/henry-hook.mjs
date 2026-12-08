#!/usr/bin/env node
// Claude Code hook -> Henry daemon, for Windows (henry-hook.sh is the macOS/Linux twin; there
// is no curl to lean on here and the hook runs under Git Bash or PowerShell). Never blocks,
// never fails the tool call. settings.json: "command": "node <path>/henry-hook.mjs PreToolUse"
// The daemon may answer with hook output for Claude Code (a prompt's topic context); that is
// printed, and nothing else is.
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

// The running daemon publishes its port in <henry home>/port; a session outlives the daemon,
// so the HENRY_PORT in its environment may name a port the daemon left. File first, env next.
function daemonPort() {
  try {
    const home = process.env.HENRY_HOME ? resolve(process.env.HENRY_HOME) : join(homedir(), ".henry");
    const n = Number(readFileSync(join(home, "port"), "utf8").trim());
    if (Number.isInteger(n) && n > 0 && n < 65536) return n;
  } catch {
    // no daemon has run here, or the home is unreadable
  }
  return process.env.HENRY_PORT || 14711;
}

const timer = setTimeout(() => process.exit(0), 3000);
try {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const text = Buffer.concat(chunks).toString("utf8");
  // PowerShell may hand the JSON over with a byte-order mark in front.
  const payload = (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).trim() || "{}";
  const body = `{"henrySession":${JSON.stringify(process.env.HENRY_SESSION ?? "")},"henryHookEvent":${JSON.stringify(process.argv[2] ?? "")},"payload":${payload}}`;
  const res = await fetch(`http://127.0.0.1:${daemonPort()}/hook`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
    signal: AbortSignal.timeout(1000),
  });
  const out = await res.text();
  // Exit only once stdout has taken it: a pipe write can still be in flight when write returns.
  if (out.startsWith('{"hookSpecificOutput"') || out.startsWith('{"decision"')) await new Promise((done) => process.stdout.write(out + "\n", done));
} catch {
  // a stopped daemon costs the session nothing
}
clearTimeout(timer);
process.exit(0);
