// Topbar "keys" modal: every shortcut Henry binds, in one place. The bindings live in
// App.tsx, Rail.tsx, Terminal.tsx, panels/Voice.tsx, the pickers and the shell menu; keep this
// list in step. The voice holds are bound by the Voice panel, so they work while it is open.
import { useEffect } from "react";
import { ARROW_MOD, MOD, isMac } from "./platform";
import { inShell } from "./shell";

type Key = [keys: string[], what: string];

// ⌘N and ⌘⇧R are reserved by Chrome in a browser tab (new window, reload); the shell's menu owns them
// on macOS, and on Windows the shell has no menu and nothing reserved, so the page binds them itself.
// Off macOS the same shortcuts sit on Ctrl (letters, digits) and Alt (arrows, N); see platform.ts.
const SHIFT_R = isMac ? "⌘⇧R" : "Ctrl+Shift+R";
const SECTIONS: [string, Key[]][] = [
  ["sessions", [
    [isMac ? ["⌘1…9", "⌃1…9"] : ["Ctrl+1…9"], "switch to the nth session in rail order"],
    [[`${ARROW_MOD}↑`, `${ARROW_MOD}↓`], "previous / next session in the rail, wrapping"],
    [[isMac ? "⌘J" : "Alt+J"], "next session you have not seen since it finished, longest waiting first"],
    [["right click"], "on a session in the rail: mark it read or unread, or remind you to come back later"],
    [[isMac ? (inShell ? "⌘N" : "⌃N") : inShell ? "Ctrl+N" : "Alt+N"], "new session (the + new session picker)"],
    [[isMac ? "⌘D" : "Ctrl+Shift+D"], "duplicate the session in view: same kind, same folder"],
    [[isMac ? (inShell ? "⌘`" : "⌃`") : "Ctrl+`"], "new terminal in the folder of the session in view"],
    [["⇧↩"], "newline in Claude Code's prompt instead of sending"],
    [isMac ? ["⌘C"] : ["Ctrl+C", "Ctrl+Shift+C"], isMac ? "copy the terminal selection" : "copy the terminal selection (with nothing selected, Ctrl+C still interrupts)"],
    [isMac ? ["⌘V"] : ["Ctrl+V", "Ctrl+Shift+V"], "paste into the terminal"],
  ]],
  ["notes", [
    [[isMac ? "⌘O" : "Alt+O"], "open your notes on the folder you are in; again, or esc, puts them away (they save themselves)"],
  ]],
  ["files", [
    [isMac ? ["⌘K", "⌃K"] : ["Ctrl+K"], isMac ? "find a file to peek at (⌃K stays kill-line in the terminal)" : "find a file to peek at (outside the terminal, where it is kill-line)"],
    [isMac ? ["⌘F", "⌃F"] : ["Alt+F", "Ctrl+F"], isMac ? "the files tree of the session you are in; over a peek, find within that file (⌃F stays forward-char in the terminal)" : "the files tree of the session you are in; over a peek, find within that file (Ctrl+F outside the terminal only, where it stays forward-char)"],
    [[isMac ? "⌘⇧F" : "Ctrl+Shift+F"], "search the text of every repo (git grep) with a preview, taking the peek's find term along; Tab searches file names"],
    [["↩", "⇧↩"], "in a peek's find bar: next / previous match"],
    [[isMac ? "⌘ click" : "Ctrl click"], "peek at a path in terminal output or a diff header"],
    [[`${MOD}S`], "in a peek being edited: save it"],
    [["right click"], "in the files tree: a new file in that folder, opened in the editor"],
    [[`${ARROW_MOD}←`, `${ARROW_MOD}→`], "walk the stage: the session, then its peeks"],
    [["esc"], "close the editor's find, then the editor (unsaved text holds it), then the peek's find bar, then the peek in view, or the dialog that is open"],
  ]],
  ["the files tree", [
    [["⇥"], "switch the filter between file names and file contents"],
    [["↑", "↓"], "move down the tree; ↩ opens a folder, a file, or a search hit"],
    [["→", "←"], "open / close the folder under the cursor"],
    [["esc"], "back to the terminal"],
  ]],
  ["voice", [
    [[isMac ? "hold right ⌥" : "hold right Alt"], "speak into the session you are in; the words are typed, not sent"],
    [[isMac ? "hold ⇧ right ⌥" : "hold Shift+right Alt"], "ask Henry about your sessions, out loud"],
  ]],
  ["pickers", [
    [["↑", "↓"], "move the selection"],
    [["↩"], "open the selected file, or start the session"],
    [["esc"], "close"],
  ]],
  ["window", [
    [[`${MOD}/`], "this list"],
    [[`${MOD},`], "settings: repos folder, history retention, model, rules"],
    ...(inShell ? [[[SHIFT_R], "reset layout: rail | terminals | tools"]] as Key[] : []),
    ...(inShell && isMac ? [[["⌘R"], "reload"]] as Key[] : []),
  ]],
];

export function Keys({ onClose }: { onClose: () => void }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="modal-bg" onMouseDown={onClose}>
      <div className="modal keys" onMouseDown={(e) => e.stopPropagation()}>
        <h3>keyboard shortcuts</h3>
        <div className="list">
          {SECTIONS.map(([name, keys]) => (
            <div key={name} className="keys-section">
              <div className="keys-h">{name}</div>
              {keys.map(([combo, what]) => (
                <div key={what} className="keys-row">
                  <span className="keys-combo">
                    {combo.map((k, i) => (
                      <span key={k}>{i > 0 && <span className="keys-or">or</span>}<kbd>{k}</kbd></span>
                    ))}
                  </span>
                  <span className="keys-what">{what}</span>
                </div>
              ))}
            </div>
          ))}
        </div>
        <div className="foot hint">
          <span>{inShell
            ? isMac ? `native window: ⌘N, ⌘\` and ⌘⇧R come from the menu` : "native window: no menu, and nothing is reserved"
            : `browser tab: Chrome keeps ${MOD}N and ${SHIFT_R}${isMac ? " and ⌘`" : ""}, so ${isMac ? "⌃N, ⌃`" : "Alt+N"} and the reset layout button stand in`}</span>
          <span>Esc to close</span>
        </div>
      </div>
    </div>
  );
}
