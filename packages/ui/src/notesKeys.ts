// The keyboard while notes are up. Listening from the moment the bundle loads puts this ahead of
// every other window-level handler, so that ⌘↓ is the end of the page and not the next session, and
// Esc closes the notes and not also what they were opened over.
import { isNotesKey } from "./platform";

export const OPEN_NOTES = "henry:notes";
export const CLOSE_NOTES = "henry:notes-close";

export const notesOpen = (): boolean => !!document.querySelector(".notes-bg");

function onKey(e: KeyboardEvent): void {
  const open = notesOpen();
  if (isNotesKey(e)) {
    e.preventDefault();
    e.stopImmediatePropagation();
    if (!e.repeat) window.dispatchEvent(new CustomEvent(open ? CLOSE_NOTES : OPEN_NOTES));
    return;
  }
  if (!open) return;
  if (e.key === "Escape" && !e.isComposing) {
    // Also keeps the native window from reading it as "leave full screen".
    e.preventDefault();
    e.stopImmediatePropagation();
    window.dispatchEvent(new CustomEvent(CLOSE_NOTES));
  } else if (e.metaKey || e.ctrlKey || e.altKey) e.stopImmediatePropagation(); // the text box still gets its own ⌘← and ⌘A
}

window.addEventListener("keydown", onKey, true);
import.meta.hot?.dispose(() => window.removeEventListener("keydown", onKey, true));
