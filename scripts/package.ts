// Build the release archive for the machine this runs on: dist/henry-<os>-<arch>.tar.gz (.zip on
// Windows), with Bun and Node inside, so it needs only git and Claude Code. node-pty is native
// code, so each platform packages itself (.github/workflows/release.yml).
//
//   bun scripts/package.ts [version]
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const NODE_VERSION = "24.24.0";
/** From nodejs.org/dist/v<version>/SHASUMS256.txt; change them with the version. */
const NODE_SHA256: Record<string, string> = {
  "darwin-arm64": "a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14",
  "darwin-x64": "584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272",
  "linux-arm64": "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
  "linux-x64": "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
  "win-x64": "97cde0e6f2bfc44422cdb37ea507ca06f257b8bd70852ee532d44684e46561fc",
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const win = process.platform === "win32";
const nodeTarget = `${win ? "win" : process.platform}-${process.arch}`;
const os = win ? "windows" : process.platform === "darwin" ? "macos" : process.platform;
const name = `henry-${os}-${process.arch}`;
const version = (process.argv[2] ?? "0.0.0-dev").replace(/^v/, "");

const dist = path.join(root, "dist");
const stage = path.join(dist, "henry");
const work = path.join(dist, "work");
const archive = path.join(dist, `${name}${win ? ".zip" : ".tar.gz"}`);

function run(cmd: string[], cwd: string): void {
  const r = Bun.spawnSync(cmd, { cwd, stdout: "inherit", stderr: "inherit" });
  if (r.exitCode) throw new Error(`${cmd.join(" ")} exited ${r.exitCode}`);
}
// Windows' own bsdtar reads and writes zips; the GNU one Git puts on PATH does neither.
const tar = win ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";
const copy = (from: string, to = from) => cpSync(path.join(root, from), path.join(stage, to), { recursive: true });

const sha = NODE_SHA256[nodeTarget];
if (!sha) throw new Error(`no Node build pinned for ${nodeTarget}`);
if (!existsSync(path.join(root, "packages/ui/dist/index.html"))) throw new Error("no packages/ui/dist: run `bun run build` first");

for (const d of [stage, work, archive]) rmSync(d, { recursive: true, force: true });
mkdirSync(path.join(stage, "runtime"), { recursive: true });
mkdirSync(work, { recursive: true });

// Our code, as it sits in the repo, so every import.meta.dir path still holds.
for (const p of ["packages/daemon/src", "packages/daemon/hooks", "packages/daemon/package.json", "packages/sessiond/src", "packages/sessiond/package.json", "packages/shared/src", "packages/shared/package.json", "README.md", "INSTALL.md"]) copy(p);
copy("LICENSE.md");
cpSync(path.join(root, "packages/ui/dist"), path.join(stage, "packages/ui/dist"), { recursive: true, filter: (f) => !f.endsWith(".map") });

// Runtime dependencies only, at the versions the repo's lockfile names. Not --production: that
// freezes the lockfile, and this one lists workspaces (ui, shell) the package leaves out.
const pkg = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
writeFileSync(path.join(stage, "package.json"), JSON.stringify({ name: "henry", version, private: true, workspaces: pkg.workspaces, trustedDependencies: pkg.trustedDependencies }, null, 2) + "\n");
copy("bun.lock");
run([process.execPath, "install", "--omit", "dev", "--linker", "hoisted"], stage);
rmSync(path.join(stage, "bun.lock"), { force: true });

// The workspace links become the packages themselves: a zip has no portable way to hold them.
const scope = path.join(stage, "node_modules", "@henry");
for (const entry of existsSync(scope) ? readdirSync(scope) : []) {
  const link = path.join(scope, entry);
  if (!lstatSync(link).isSymbolicLink()) continue;
  const target = realpathSync(link);
  rmSync(link, { recursive: true, force: true });
  if (entry === "shared") cpSync(target, link, { recursive: true });
}

// node-pty ships every platform's binaries and its C++ sources; keep what this one loads.
const ptyDir = path.join(stage, "node_modules", "node-pty");
const prebuilds = path.join(ptyDir, "prebuilds");
for (const d of readdirSync(prebuilds)) if (d !== `${process.platform}-${process.arch}`) rmSync(path.join(prebuilds, d), { recursive: true });
for (const d of ["deps", "src", "third_party", "scripts", "build/Release/obj.target", "build/Release/.deps"]) rmSync(path.join(ptyDir, d), { recursive: true, force: true });

// Bun is the one running this script; Node is the official build, checked against its hash.
const bun = path.join(stage, "runtime", win ? "bun.exe" : "bun");
cpSync(realpathSync(process.execPath), bun);
const nodeName = `node-v${NODE_VERSION}-${nodeTarget}`;
const nodeFile = path.join(work, `${nodeName}${win ? ".zip" : ".tar.gz"}`);
const res = await fetch(`https://nodejs.org/dist/v${NODE_VERSION}/${path.basename(nodeFile)}`);
if (!res.ok) throw new Error(`Node download: ${res.status}`);
const bytes = Buffer.from(await res.arrayBuffer());
if (createHash("sha256").update(bytes).digest("hex") !== sha) throw new Error("Node download does not match its pinned hash");
writeFileSync(nodeFile, bytes);
run([tar, "-xf", nodeFile, "-C", work], work);
const node = path.join(stage, "runtime", win ? "node.exe" : "node");
cpSync(path.join(work, nodeName, win ? "node.exe" : "bin/node"), node);
cpSync(path.join(work, nodeName, "LICENSE"), path.join(stage, "runtime", "NODE-LICENSE"));

// --no-env-file: Bun would otherwise load the .env of whatever folder henry is started in.
mkdirSync(path.join(stage, "bin"));
if (win) {
  writeFileSync(path.join(stage, "bin", "henry.cmd"), [
    "@echo off",
    "setlocal",
    'set "HENRY_NODE=%~dp0..\\runtime\\node.exe"',
    '"%~dp0..\\runtime\\bun.exe" --no-env-file "%~dp0..\\packages\\daemon\\src\\index.ts" %*',
    "",
  ].join("\r\n"));
} else {
  const launcher = path.join(stage, "bin", "henry");
  writeFileSync(launcher, `#!/bin/sh
# Follows symlinks, so ~/.local/bin/henry can point here.
self=$0
while [ -h "$self" ]; do
  link=$(readlink "$self")
  case $link in /*) self=$link ;; *) self=$(dirname "$self")/$link ;; esac
done
root=$(cd "$(dirname "$self")/.." && pwd -P)
export HENRY_NODE="$root/runtime/node"
exec "$root/runtime/bun" --no-env-file "$root/packages/daemon/src/index.ts" "$@"
`);
  for (const f of [launcher, bun, node]) chmodSync(f, 0o755);
}

rmSync(work, { recursive: true, force: true });
run(win ? [tar, "-a", "-cf", archive, "-C", dist, "henry"] : [tar, "-czf", archive, "-C", dist, "henry"], dist);
console.log(`wrote ${path.relative(root, archive)} (${Math.round(lstatSync(archive).size / 1e6)} MB, ${version})`);
