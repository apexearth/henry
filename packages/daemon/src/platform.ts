// What differs between macOS/Linux and Windows for the processes Henry starts. Everything
// else in the daemon is written against Node's path/os modules, which already do the right
// thing per platform; this file holds the few decisions that need a platform switch.
import { existsSync } from "node:fs";
import { release } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";

export const isWindows = process.platform === "win32";

/**
 * How a window makes the program in a terminal repaint after showing it again. A same-size
 * TIOCSWINSZ raises no SIGWINCH, so on POSIX the daemon drops a row and restores it. ConPTY
 * repaints the whole screen on any resize and reflows its buffer on a shrink, which is what
 * garbles a TUI, so on Windows one plain resize is both enough and all that is safe.
 */
export const redrawByShrink = !isWindows;

/**
 * The Windows build number, for xterm.js's `windowsPty`. ConPTY before build 21376 wraps long
 * lines itself and emits no wrap marker, so a window that reflows its own scrollback on a
 * resize re-wraps what ConPTY already wrapped and mangles the history. Undefined off Windows.
 */
export const windowsBuild = isWindows ? Number(release().split(".")[2]) || undefined : undefined;

/**
 * ConPTY stores SO/SI (0x0E/0x0F) as printed cells and advances its cursor, and with the
 * console in UTF-8 (Claude Code's case) it relays the raw byte instead of a glyph. xterm.js
 * takes that byte as a zero-width charset shift, so its cursor falls one column behind
 * ConPTY's and the next thing written lands a column left. Claude Code sends SI on the first
 * key after a resize: the first character typed overwrites the space after the prompt. A
 * space is what ConPTY's buffer amounts to. Identity off Windows.
 */
export const sanitizePtyOutput: (data: string) => string = isWindows ? stripLockingShifts : (data) => data;

export function stripLockingShifts(data: string): string {
  return data.replace(/[\x0e\x0f]/g, " ");
}

/** "claude" for claude, claude.exe, claude.cmd, C:\x\claude.exe, /usr/local/bin/claude. */
export function programName(command: string): string {
  return basename(command).replace(/\.(exe|cmd|bat)$/i, "");
}

/** The user's login shell (POSIX) or PowerShell (Windows; cmd.exe when even that is missing). */
export function defaultShell(): { command: string; args: string[] } {
  if (!isWindows) return { command: process.env.SHELL || (existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/sh"), args: ["-l"] };
  const ps = Bun.which("pwsh") ?? Bun.which("powershell");
  return ps ? { command: ps, args: ["-NoLogo"] } : { command: process.env.COMSPEC || "cmd.exe", args: [] };
}

export function resolveClaude(): string {
  return Bun.which("claude") ?? "claude";
}

/**
 * What to hand a process spawner for `command args`. A Windows `.cmd`/`.bat` cannot be started
 * directly (CreateProcess wants an executable). npm's `claude.cmd` only runs `node cli.js`, so
 * that is spawned as-is when the file is where npm puts it; any other batch file goes through
 * cmd.exe, whose quoting only holds when the paths carry no spaces.
 */
export function spawnSpec(command: string, args: string[]): { command: string; args: string[] } {
  if (!isWindows || !/\.(cmd|bat)$/i.test(command)) return { command, args };
  const cli = join(dirname(command), "node_modules", "@anthropic-ai", "claude-code", "cli.js");
  if (programName(command) === "claude" && existsSync(cli)) {
    const node = Bun.which("node");
    if (node) return { command: node, args: [cli, ...args] };
  }
  return { command: process.env.COMSPEC || "cmd.exe", args: ["/d", "/c", command, ...args] };
}

/**
 * How to make the OS read `text` into the WAV file at `out`, with no install. macOS has `say`,
 * which needs an explicit data format to write a WAV rather than its default AIFF. Windows has
 * System.Speech through PowerShell, whose `SetOutputToWaveFile` already writes a WAV. The text
 * goes in as an argument rather than on stdin because `say` reading stdin ignores `-o`; callers
 * pass what an LLM wrote, so the PowerShell literal escapes its quotes.
 */
export function speakSpec(text: string, out: string, voice?: string): { command: string; args: string[] } {
  if (!isWindows) {
    const args = ["-o", out, "--data-format=LEI16@22050"];
    if (voice) args.push("-v", voice);
    return { command: "say", args: [...args, text] };
  }
  const literal = `'${text.replace(/'/g, "''")}'`;
  const pick = voice ? `$s.SelectVoice('${voice.replace(/'/g, "''")}');` : "";
  const script = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${pick} $s.SetOutputToWaveFile('${out.replace(/'/g, "''")}'); $s.Speak(${literal}); $s.Dispose()`;
  const ps = Bun.which("pwsh") ?? Bun.which("powershell") ?? "powershell";
  return { command: ps, args: ["-NoProfile", "-NonInteractive", "-Command", script] };
}

/**
 * How to show `path` in the OS file manager: a folder opened as a folder, a file selected in
 * the folder it sits in. Explorer and `xdg-open` open a folder as a folder. macOS `open`
 * launches a bundle (`X.app`) rather than showing it, so a folder whose name has an extension
 * is revealed in its parent (`-R`) instead. Explorer reads `/select,` and the quoted path as one
 * argument, so that one is passed verbatim (`verbatim`) rather than requoted by the spawner.
 */
export function revealSpec(path: string, isFile = false): { command: string; args: string[]; verbatim?: boolean } {
  if (isWindows) return isFile ? { command: "explorer.exe", args: [`/select,"${path}"`], verbatim: true } : { command: "explorer.exe", args: [path] };
  if (process.platform === "darwin") return { command: "open", args: isFile || /.\.[^.]+$/.test(basename(path)) ? ["-R", path] : [path] };
  return { command: "xdg-open", args: [isFile ? dirname(path) : path] };
}

/**
 * How to put UTF-8 text, fed on stdin, on this machine's clipboard. pbcopy reads stdin in the
 * locale's encoding, and a daemon started outside a shell has none. PowerShell likewise reads
 * stdin in the console code page unless the stream is decoded by hand.
 */
export function clipboardSpec(): { command: string; args: string[]; env?: Record<string, string> } {
  if (isWindows) {
    const script = "$ErrorActionPreference='Stop'; $r = New-Object System.IO.StreamReader([Console]::OpenStandardInput(), (New-Object System.Text.UTF8Encoding $false)); Set-Clipboard -Value $r.ReadToEnd()";
    const ps = Bun.which("pwsh") ?? Bun.which("powershell") ?? "powershell";
    return { command: ps, args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  if (process.platform === "darwin") return { command: "/usr/bin/pbcopy", args: [], env: { LC_ALL: "en_US.UTF-8" } };
  return process.env.WAYLAND_DISPLAY ? { command: "wl-copy", args: [] } : { command: "xclip", args: ["-selection", "clipboard"] };
}

/**
 * How to move `path` (a file or a folder) to the OS trash, so a delete from the files tree can
 * be undone from there. Windows: the VisualBasic FileSystem API is the one that reaches the
 * Recycle Bin without a shell window. macOS 15 ships `trash`; before it, Finder does it over
 * AppleScript. Elsewhere, `gio trash`.
 */
export function trashSpec(path: string, isDir: boolean): { command: string; args: string[] } {
  if (isWindows) {
    const lit = `'${path.replace(/'/g, "''")}'`;
    const fn = isDir ? "DeleteDirectory" : "DeleteFile";
    const script = `$ErrorActionPreference='Stop'; Add-Type -AssemblyName Microsoft.VisualBasic; [Microsoft.VisualBasic.FileIO.FileSystem]::${fn}(${lit}, 'OnlyErrorDialogs', 'SendToRecycleBin')`;
    const ps = Bun.which("pwsh") ?? Bun.which("powershell") ?? "powershell";
    return { command: ps, args: ["-NoProfile", "-NonInteractive", "-Command", script] };
  }
  if (process.platform === "darwin") {
    const trash = Bun.which("trash") ?? (existsSync("/usr/bin/trash") ? "/usr/bin/trash" : undefined);
    if (trash) return { command: trash, args: [path] };
    return { command: "osascript", args: ["-e", `tell application "Finder" to delete (POSIX file ${JSON.stringify(path)})`] };
  }
  return { command: "gio", args: ["trash", path] };
}

/** How to get whisper.cpp here. Homebrew has it; Windows has only the project's own zips. */
export const STT_INSTALL_HINT = isWindows
  ? "unzip whisper-bin-x64.zip from github.com/ggml-org/whisper.cpp/releases and point voice.stt at whisper-cli.exe"
  : "brew install whisper-cpp";

/** Prepend `dir` to the PATH in `env`, whatever the variable is called there (Windows: `Path`). */
export function prependPath(env: Record<string, string>, dir: string): void {
  const key = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const current = env[key];
  env[key] = current ? `${dir}${delimiter}${current}` : isWindows ? dir : `${dir}:/usr/local/bin:/usr/bin:/bin`;
}

/** Windows paths for a POSIX-minded consumer (bash, JSON in settings.json, the UI). */
export function slashes(p: string): string {
  return isWindows ? p.replace(/\\/g, "/") : p;
}

/** `~`, `~/x` and (Windows) `~\x` with the home directory filled in. */
export function expandTilde(p: string, home: string): string {
  return p === "~" ? home : /^~[\\/]/.test(p) ? join(home, p.slice(2)) : p;
}
