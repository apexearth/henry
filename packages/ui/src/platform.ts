// Which modifier the window-level shortcuts use. On macOS it is ⌘ (metaKey); elsewhere the
// Windows/Super key belongs to the OS, so the same shortcuts sit on Ctrl (and Alt for the
// arrow keys, since Ctrl+arrows are the terminal's).
export const isMac = typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || "");

/** The "command" modifier for a keyboard event: ⌘ on macOS, Ctrl elsewhere. */
export const mod = (e: { metaKey: boolean; ctrlKey: boolean }) => (isMac ? e.metaKey : e.ctrlKey);

/** ⌘O opens the notes; Alt+O off macOS, where Ctrl+O in the terminal is Claude Code's. */
export const isNotesKey = (e: { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean }) =>
  e.key.toLowerCase() === "o" && !e.shiftKey && !e.ctrlKey && (isMac ? e.metaKey && !e.altKey : e.altKey && !e.metaKey);

/** The modifier for the shortcuts the terminal would otherwise claim (rail ↑/↓, stage ←/→,
 * and off macOS the explorer's F): ⌘ on macOS, Alt elsewhere. */
export const arrowMod = (e: { metaKey: boolean; altKey: boolean }) => (isMac ? e.metaKey : e.altKey);

/** What the OS calls its file manager, for "open in …". */
export const FILE_MANAGER = isMac ? "Finder" : typeof navigator !== "undefined" && /^Win/.test(navigator.platform || "") ? "Explorer" : "file manager";

/** The window is on this machine's loopback listener, not a phone's; folders open here. */
export const onLoopback = typeof location !== "undefined" && ["127.0.0.1", "localhost", "[::1]"].includes(location.hostname);

/** Opens `dir` (absolute, on this machine) in the OS file manager. */
export function revealFolder(dir: string): void {
  void fetch("/api/reveal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: dir }) });
}

/** Opens the first of `candidates` that is a folder on this machine (`~/…`, absolute, or
 *  relative to `cwd`) in the file manager. False: none is, or this window is not at the machine. */
export async function openIfFolder(candidates: string[], cwd: string | undefined): Promise<boolean> {
  if (!onLoopback) return false;
  for (const path of candidates) {
    const r = await fetch("/api/reveal", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path, cwd, dir: true }) }).catch(() => null);
    if (r?.ok) return true;
  }
  return false;
}

/** Puts text that arrived outside a click or key press on this machine's clipboard. WebKit (the
 *  macOS window) refuses such a write from a page, so there the daemon makes it. Only the window
 *  being used copies: another one showing the same session must not change its clipboard. */
export async function copyLate(text: string): Promise<void> {
  if (!document.hasFocus()) return;
  try {
    return await navigator.clipboard.writeText(text);
  } catch (e) {
    if (!onLoopback) return console.warn("[henry] copy refused:", e);
  }
  const r = await fetch("/api/clipboard", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text }) }).catch(() => null);
  if (!r?.ok) console.warn("[henry] copy failed:", r?.status ?? "daemon unreachable");
}

/** Shortcut labels for tooltips. */
export const MOD = isMac ? "⌘" : "Ctrl+";
export const ARROW_MOD = isMac ? "⌘" : "Alt+";

/** Last path segment, whichever separator the path uses. */
export function baseName(p: string): string {
  return p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
}

/** True when `path` is `dir` or lives under it (either separator). */
export function under(path: string, dir: string): boolean {
  return path === dir || path.startsWith(dir + "/") || path.startsWith(dir + "\\");
}

/** `dir/rel` with the separator `dir` already uses. */
export function joinPath(dir: string, rel: string): string {
  return `${dir}${dir.includes("\\") && !dir.includes("/") ? "\\" : "/"}${rel}`;
}
