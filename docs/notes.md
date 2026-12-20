# Notes

The user's own page to write on: what they do not want to forget, in their words. Nothing an agent
says lands here, nothing here is a task list, and Henry adds nothing to it.

- **⌘O, type, Esc.** (Alt+O off macOS, where Ctrl+O in the terminal is Claude Code's.) The page
  opens over whatever is in view with the cursor on a fresh last line; Esc, ⌘O again or a click
  outside puts it away and gives the keyboard back to where it was. "notes" in the middle of the top
  bar, and on a session's own window, does the same; on a phone it is in the sessions drawer.
- **A page per folder, and a general one.** It opens on the folder of the session in view, or on the
  general page when that session is in none; the other is one click away. A folder's header has a note
  icon, solid when there is something on its page, shown on hover when there is not.
- **A line starting with "! " is pinned**: it shows under its folder's header in the rail, folded or
  not, and the general page's above every folder, while the rail is "by folder".
- **While notes are open the keyboard is theirs** (`ui/src/notesKeys.ts`): ⌘↓ is the end of the page
  and not the next session, and Esc closes only the notes.
- **Search covers every page**, the archive included; ↩ opens the first hit.
- **Nothing typed is lost.** Each keystroke goes to the window's localStorage and leaves it only once
  the daemon has the text, half a second after typing stops, so a closed window or a daemon that is
  down only delays a save; each window keeps its own, and the next one to connect sends those of a
  window that is gone. The top bar's button says "not saved" when something is stuck. A page that
  changed elsewhere since it was read is never overwritten: the window says so and asks which to keep.
  A copy is kept before a page's first change of the day, and whenever a whole text is replaced on
  purpose: the last 60 are under "earlier…". Deleting a folder moves its page to the archive, read
  only, and words for it that had not been saved yet go on the general page.
- **They are plain markdown files** in `<henry home>/notes`, named after the folder and found by the
  end of its id, so a renamed folder keeps its page; `archive/` and `history/` sit beside them. An
  edit made in another editor is picked up. The only copies are on this machine's disk.
- **Sessions are shown their folder's page**, and those of the folders around it, with the next
  prompt after it changes or after Claude's context is cleared or compacted: labelled as background,
  not a request, with the file's path, and told not to edit it. Past 2,500 characters a page is shown
  by its end and its pinned lines. Of the general page a session is only told where it is, to read
  when the user mentions their notes.
- **Pages are per machine, though folders are shared** ([folders.md](folders.md)): a folder has a
  page on each machine you write on it from, and its sessions are shown both.
- **Folders hold sessions of paired machines, so the page goes to them**: this daemon sends each
  machine the text for its own sessions (`POST /api/notes/context`), when it changes and whenever the
  link comes up, and that machine's hook hands it over, for as long as the two are paired. Both need
  this version. The pages themselves are for this daemon's windows; a peer asking for them is refused.
