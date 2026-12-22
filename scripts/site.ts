// Build the website into site/dist: site/ itself, the screenshots, and the UI built as a demo
// that needs no daemon, under demo/. Every path is relative, so it works at any address.
//
//   bun scripts/site.ts            # build
//   bun scripts/site.ts --serve    # build, then serve it on 127.0.0.1:14797
//   bun scripts/site.ts --serve --host 0.0.0.0    # same, reachable from other machines
import { cpSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const site = path.join(root, "site");
const out = path.join(site, "dist");
const ui = path.join(root, "packages", "ui");

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const f of ["style.css", "life.js", "frame.js"]) cpSync(path.join(site, f), path.join(out, f));
// The GitHub star count beside the nav's GitHub link, as of the build. Offline or rate-limited,
// the link just goes without it.
const stars = await fetch("https://api.github.com/repos/apexearth/henry", { signal: AbortSignal.timeout(5000), headers: { "user-agent": "henry-site-build" } })
  .then((r) => (r.ok ? r.json() : null))
  .then((r: { stargazers_count?: number } | null) => r?.stargazers_count)
  .catch(() => undefined);
const html = await Bun.file(path.join(site, "index.html")).text();
await Bun.write(path.join(out, "index.html"), html.replace("<!--stars-->", typeof stars === "number" && stars > 0 ? `★ ${stars}` : ""));
cpSync(path.join(root, "docs", "screenshots"), path.join(out, "img"), { recursive: true });
cpSync(path.join(ui, "public", "henry.svg"), path.join(out, "henry.svg"));

const build = Bun.spawnSync(
  [process.execPath, "x", "vite", "build", "--base", "./", "--outDir", path.join(out, "demo"), "--emptyOutDir", "--minify", "esbuild", "--sourcemap", "false", "--logLevel", "warn"],
  { cwd: ui, env: { ...process.env, VITE_DEMO: "1" }, stdout: "inherit", stderr: "inherit" },
);
if (build.exitCode) process.exit(build.exitCode);
console.log("wrote site/dist");

if (process.argv.includes("--serve")) {
  const host = process.argv[process.argv.indexOf("--host") + 1];
  const server = Bun.serve({
    hostname: process.argv.includes("--host") && host ? host : "127.0.0.1",
    port: 14797,
    async fetch(req) {
      const rel = decodeURIComponent(new URL(req.url).pathname);
      const abs = path.join(out, rel.endsWith("/") ? `${rel}index.html` : rel);
      const file = Bun.file(abs);
      // An encoded "%2f.." survives URL parsing; refuse anything outside site/dist.
      return abs.startsWith(out + path.sep) && (await file.exists()) ? new Response(file) : new Response("not found", { status: 404 });
    },
  });
  console.log(`serving ${server.url}`);
}
