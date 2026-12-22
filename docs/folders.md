# Folders

Places you make to keep sessions in, nested as deep as you like. Nothing to do with directories
on disk: grouping the rail on those is "by directory" ([rail.md](rail.md)).

- **One tree, the same on every paired machine.** A session is in one folder or none, and folders
  and the sessions in them stay in the order you put them. The tree holds every machine's sessions,
  by id. Each daemon keeps it in its DB and sends the whole of it to the machines it is linked to
  when it changes and when a link comes up; each record goes by the later change, a folder's
  settings and its place on separate clocks, so a rename on one machine and a move on the other
  both stand. A folder's directory names its machine by identity key on the wire, so each side
  sees it as its own or as the other's. Changes made while apart meet when the link is back.
- **The first time two trees meet**, a folder made on one machine with the name of one on the
  other, in the same place, is the same folder: the two become one and its notes go on one page.
  Two folders each moved into the other at once: the later move gives way and goes to the top.
- **Deleted folders are kept, marked gone,** pointing at where what was in them went, so a session
  filed into one on a machine that had not heard yet lands there too. A delete is never undone by a
  later change elsewhere.
- **The rail shows the tree under "by folder"**: each folder's own sessions, then the folders in
  it, then "unfiled" last with everything in none. It is the one grouping not split by machine; a
  session elsewhere says where it runs. A folder is a band in its name's colour with a folder icon,
  open or shut, over a faint block of the same colour; its sessions hang from a line under the
  icon, and a folder inside another is set in with a quieter band. The bands are quiet so the
  selected row stays the strongest colour in the list; the folder holding it (open or shut) gets its
  full colour back, so the eye finds the folder, then the row. Clicking a header folds it (per browser), and a folded
  folder still counts what it holds and shows when something in it needs you or is unseen.
- **Drag a row or a header anywhere.** A row lands before or after the row it is dropped on, or
  last in the folder whose header it is dropped on; a folder lands beside another at that header's
  edges and inside it at its middle, never inside itself. Esc cancels. The drag is pointer events,
  since WebView2 delivers no HTML drag and drop while the shell takes file drops. A finger scrolls
  instead, so on a phone ⋯ opens the menu and "move to folder" does it.
- **A folder's menu** (right click, or ⋯) starts a session or a terminal in it, adds a subfolder,
  renames, moves, gives it a directory, makes it private, or deletes it. With a directory, + on the
  header starts a Claude session there at once; without one it opens the picker. Duplicates, forks
  and terminals opened from a session go in that session's folder. Deleting a folder moves what is
  in it up one level and ends nothing.
- **An ended session in a folder keeps its place**, however long ago it ended and through daemon
  restarts, until you close its row. ↻ brings it back in the same row: Claude on its conversation
  while Claude Code still has the transcript, fresh otherwise; a terminal as a new shell. On a
  paired machine it comes back as a new session in the same folder, and its row lasts only as long as that
  machine lists it.
- **A session is told who is near it**: those in its own folder, the one above and the ones directly
  inside, as context on its next prompt, and again only when that set changes. `henry_sessions`
  lists nearest first, and only counts the sessions outside its top folder until it is asked with a
  filter. Anyone may still message anyone, unless a folder is private.
- **A private folder is a wall for messages.** Sessions inside it, subfolders included, message
  only each other: `henry_sessions` does not list across the wall, and `henry_message` is refused in
  both directions, from paired machines too. It is not a sandbox: files, `henry_activity` and topics
  do not look at folders, and mail sent before the wall went up still arrives.
