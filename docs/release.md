# Packages, releases and the website

How Henry reaches a machine that has no checkout, and how the site is built.

- **One archive per OS and CPU, not per Linux distribution.** Henry is a daemon and a web page,
  so nothing in it depends on a desktop or a package manager. `scripts/package.ts` builds
  `henry-<os>-<arch>` for the machine it runs on: the source as it sits in the repo, the built
  UI, the runtime dependencies, and Bun and Node themselves. A machine needs only git and
  Claude Code. The native window is not in it.
- **Each platform packages itself**, because node-pty is native code. Linux builds on Ubuntu
  22.04, which sets the oldest glibc it runs on (2.35). musl (Alpine) is not supported.
- **The Node inside is pinned by version and hash** in `scripts/package.ts`; change them
  together. `bin/henry` hands its path to the daemon as `HENRY_NODE`, which wins over the
  `node` on PATH for sessiond, so an old Node on the machine does not matter.
- **A tag makes a draft.** Pushing `v1.2.3` runs `release.yml`: every platform builds, runs the
  smoke test against its own package (`HENRY_PACKAGE=<dir> bun run smoke`), and the archives
  land in a draft release with `SHA256SUMS`. Publishing it is a person's click. File names carry
  no version, so `releases/latest/download/<file>` always works.
- **`INSTALL.md` is written for an agent to follow**, since anyone who wants Henry has one. It
  asks before `henry install`, which edits the user's own Claude Code settings, and falls back
  to running from source when there is no release.
- **The website is `site/`**, plain HTML and CSS. `scripts/site.ts` adds the screenshots and a
  build of the UI with `VITE_DEMO` set, which is `?demo` always on, at `demo/`. Paths are
  relative, so it works under `github.io/henry/` or a domain of its own. `--serve` shows it on
  127.0.0.1:14797. `site.yml` publishes it to GitHub Pages, only when run by hand.
- **`ci.yml` runs build, tests and smoke** on macOS, Windows and Linux for every push to main
  and every pull request.
