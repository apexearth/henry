# The rail

One line per session on the left: titles, order, grouping, hiding.

- **The rail is one line per session, titled by the terminal.** The daemon watches each
  PTY for OSC 0/2 title sequences and stores the latest as the session title, so `/rename`
  in Claude Code (which retitles the terminal) renames the rail entry; the transcript's
  `custom-title` line does the same for external sessions. A leading status glyph is
  dropped. The repo name shows dimmed beside the title when they differ; cwd, host and
  shortcut live in the tooltip. Running sessions come first, alphabetical by title (case-insensitive, numbers in
  order, start time breaking ties); exited ones
  are hidden until the footer's "N closed" is opened, then listed below, newest exit
  first. The exited session you are looking at stays listed, as does one in a folder under "by folder". Closing an exited session
  (×) sets `dismissed_at` in the DB: it never returns after a daemon restart, but its
  events and flags stay. `⌘1..9` (or `Ctrl`) and `⌘↑/↓` follow the rail order;
  `⌃N` (⌘N where the browser frees it) opens the "+ new" picker; `⌘D` duplicates the active
  tab, a new session of the same kind in its cwd, skipping the picker. No `⌃D`: that is EOF
  in the terminal. `⌘⇧D` (Alt+Shift+D off macOS, where Ctrl+Shift+D duplicates) forks the
  active Claude tab (sessions.md), as does the row's right-click menu; a fork shows ⑂ before
  its title, and since it starts with its parent's title it sorts right after it. `⌘\`` (`⌃\`` in a browser tab, which never sees macOS's window-cycling
  chord) opens a terminal in the active tab's cwd on its machine, whatever kind that tab is.
- **Grouping is a rail-footer choice, persisted per browser.** Off by default; "by folder"
  is the tree you keep yourself ([folders.md](folders.md)), "by directory" buckets sessions on `cwd`, "by repo" on the repos the git watcher has seen the session
  touch, so a session working across two repos is listed under both (one that has touched
  none falls into a last "no repo" bucket), and "by topic" on the topic you put it in, each
  topic's coordinator first and "no topic" last ([topics.md](topics.md)). Machines are split before any of that but folders: this
  machine's sessions first, then each paired peer's under a delimiter bearing its name, with
  the chosen grouping applied inside each (no delimiters at all while every session is
  local). Under "by topic" a session in a topic counts as its topic's machine's, so a topic's
  members on other machines are listed with it, tagged with where they run. Groups are alphabetical by name ("no repo" and "no topic" last); order within a group, and the keyboard
  order, stay the running-then-exited rail order. The active *row* is the one you picked (session
  plus group): it alone gets the full highlight (the accent bar and an accent-tinted background, so it never reads as
  a hovered row), the same session's rows under other repos
  get a half-strength bar, and `⌘↑/↓` step from the picked row, not its first echo.
  A repo name is coloured by a hash of the name wherever it appears (group headers, row
  sub-labels, the Files tool, the new-session picker), so one repo is one
  colour across grouping modes, restarts and machines; "no repo" and the attention groups stay grey.
  Under "by topic" each topic is a block tinted in its name's colour, header stronger than rows;
  "no topic" stays untinted, and its rows carry their repo's name, having nothing else in common.
  The list's scrollbar takes its own width on every platform, never a macOS overlay, so it
  never covers the buttons at a row's right edge.
- **A row's right-click menu** (⋯ on a phone) has three parts: the session in front of you (unread,
  its own window, a reminder), where it is kept (folder, topic), and its Claude (fork, restart).
  Lists in it stay shut until clicked. An ended session's menu resumes it, files it, or takes it off
  the rail. Anywhere else in the list, the menu makes a session, a folder or a topic, changes the
  grouping, and brings back what is hidden.
- **The footer's "N inactive" hides what you have left alone**, off by default, persisted per
  browser. Inactive is running, not opened or typed into for a day, with Claude idle in it (or a
  terminal), and nothing unseen or asking. Hidden, those sessions keep running and leave the list
  and the ⌘1..9 order; a turn, a message, an ask or a due reminder brings one back. The session
  in view, and the one talk mode is on with, always stay listed.
- **Hiding one by hand is always reversible.** Hovering a row or a group header (not a folder's, which folds) shows a ⊘:
  clicking it takes those sessions out of the list and out of the ⌘1..9 order, killing nothing.
  Hiding is per session, not per row, so a session hidden from one repo group leaves the others
  too. A line above the list counts what is hidden and brings it all back ("show all"), so a
  session can never be lost behind it. Persisted per browser, pruned to sessions the daemon
  still knows.
