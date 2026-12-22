# Installing Henry

Written so that you can follow it, or hand it to Claude Code:

> Set up Henry on this machine from https://github.com/apexearth/henry. Read INSTALL.md there
> and follow it.

Henry needs `git` and a working `claude` (Claude Code) on PATH. Everything else comes in the
download.

If `http://127.0.0.1:14711` already answers, Henry is running. Do not start a second one.

## 1. Download

Pick the file for this machine from the
[latest release](https://github.com/apexearth/henry/releases/latest):

| Machine | File |
| --- | --- |
| Mac, Apple silicon | `henry-macos-arm64.tar.gz` |
| Mac, Intel | `henry-macos-x64.tar.gz` |
| Linux, x86-64 | `henry-linux-x64.tar.gz` |
| Linux, ARM | `henry-linux-arm64.tar.gz` |
| Windows | `henry-windows-x64.zip` |

The Linux files work on any distribution with glibc 2.35 or newer: Ubuntu 22.04, Debian 12,
Fedora 36, Arch, and later. Alpine uses musl and is not supported.

If there is no release, or none for this machine, go to [From source](#from-source).

macOS and Linux, with `FILE` set to the name from the table:

```sh
FILE=henry-macos-arm64.tar.gz
curl -fL -o "/tmp/$FILE" "https://github.com/apexearth/henry/releases/latest/download/$FILE"
mkdir -p ~/.local/share ~/.local/bin
tar -xzf "/tmp/$FILE" -C ~/.local/share
ln -sf ~/.local/share/henry/bin/henry ~/.local/bin/henry
```

Windows, in PowerShell:

```powershell
$zip = "$env:TEMP\henry-windows-x64.zip"
Invoke-WebRequest "https://github.com/apexearth/henry/releases/latest/download/henry-windows-x64.zip" -OutFile $zip
Expand-Archive $zip "$env:LOCALAPPDATA\Programs" -Force
```

That puts the command at `%LOCALAPPDATA%\Programs\henry\bin\henry.cmd`.

`SHA256SUMS` in the release has a checksum for each file.

## 2. Start it

```sh
~/.local/share/henry/bin/henry
```

Leave that terminal open, and open http://127.0.0.1:14711 in a browser. To run it in the
background instead:

```sh
mkdir -p ~/.henry
nohup ~/.local/share/henry/bin/henry >> ~/.henry/daemon.log 2>&1 &
```

Henry does not start itself at login.

The first page asks for a repos root: the folder that holds your repos as subfolders. That
choice is the user's, so an agent setting Henry up should leave it to them.

## 3. Sessions you start elsewhere (optional)

Sessions started from Henry need no setup. To also see Claude Code sessions started in another
terminal or editor:

```sh
~/.local/share/henry/bin/henry install
```

This adds hooks and a status line to `~/.claude/settings.json`, after backing the file up.
**An agent should ask the user before running it.** `henry uninstall` takes it out again.

## Update

Stop Henry, delete the `henry` folder, repeat step 1 and start it again. On macOS and Linux
your sessions keep running meanwhile. On Windows, first run `henry sessiond restart --now`
and stop Henry, which ends them, because Windows will not replace files in use.

## Remove

Run `henry uninstall` if you ran `henry install`, stop Henry, then delete the `henry` folder,
the `~/.local/bin/henry` link and `~/.henry`, which holds your settings and history.

## From source

Needs [Bun](https://bun.sh) 1.4.2 or newer and Node 22.6 or newer. On Linux it also needs
`python3`, `make` and a C++ compiler, for one native module.

```sh
git clone https://github.com/apexearth/henry.git
cd henry
bun install
bun run build
bun run start        # http://127.0.0.1:14711
```

`henry <command>` is `bun packages/daemon/src/index.ts <command>` here.
