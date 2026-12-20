# Folders

Places you make to keep sessions in, nested as deep as you like. Nothing to do with directories
on disk: grouping the rail on those is "by directory" ([rail.md](rail.md)).

- **One tree per daemon, kept in its DB.** A session is in one folder or none, and folders and the
  sessions in them stay in the order you put them. The tree holds sessions of paired machines too,
  by id, so it goes to this daemon's windows and never to a peer: each machine has its own folders.
- **The rail shows the tree under "by folder"**: each folder's own sessions, then the folders in
  it, then "unfiled" last with everything in none. It is the one grouping not split by machine; a
  session elsewhere says where it runs. A folder is a band in its name's colour with a folder icon,
  open or shut, over a faint block of the same colour; its sessions hang from a line under the
  icon, and a folder inside another is set in with a quieter band. Clicking a header folds it (per browser), and a folded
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
