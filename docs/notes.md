# Notes: what sessions need from you

A session's terminal is a poor place to leave a question. In a coordinator, members' replies land
on top of it; in any session, the next message buries it, and an unseen question is never answered.
So sessions put what they need from you on a list that does not scroll. `daemon/notes.ts` keeps it
and serves `henry_ask`, `ui/src/panels/Notes.tsx` shows it as the "Needs you" tab.

- **Sessions write the notes, not you.** `henry_ask(text, options?, fyi?, done?)` adds a question
  or decision the session is waiting on, with up to six options, or with `fyi` a reminder: something
  you must not forget, with nothing to answer. Every hosted session and every coordinator has it.
  The same words twice is one note, and a session has at most six open.
- **Henry also takes them from how a turn ends,** because sessions seldom call the tool on their
  own. On `Stop`, the closing section of Claude's last message (after its last rule or heading, else
  its last two paragraphs, code blocks left out) is read: if it asks something ("Your call", "should
  I…", "for you to decide", a question mark), the asking paragraph becomes a note, or each listed
  question its own, with Yes / No buttons when it is a yes-or-no question; a bare "Which one?"
  keeps the paragraph before it. The end of the message rides along as the note's detail, behind
  "more". "Nothing for you to decide" is not an ask. A turn in which the session called `henry_ask`
  is left to it. A question already open in other words (most of the shorter one's words in the
  other) is not added again: a coordinator passing on a member's question keeps the member's, and
  a session asking again replaces its own. Answering one closes its look-alikes from other sessions
  in the topic, without typing the answer into them. Taken notes
  close when you next type into that session's terminal, since that is you answering there; a
  message from another session landing in it does not close them. When a session is at six, a new
  taken note replaces its oldest taken one.
- **A note stays until it is dealt with.** Nothing expires one. It goes when you answer it, when you
  tick it off (✓, with an undo for a few seconds), or when its session withdraws it with `done`.
- **Answering from the list types the answer into the session.** An option's button or the text
  box closes the note and puts `[your answer to "<question>" (henry_ask <id>)] <answer>` in that
  session's input, submitted between its turns through the same queue as messages and a
  coordinator's prompts (`topics.queueText`), waking it if it is asleep. If it cannot go in, the
  note opens again rather than the answer being lost. A note whose session is not running offers
  no answer box, only ✓. "need more info" is an answer too: it asks the session to put the question
  again so it stands on its own, and the turn that does is taken as a new note.
- **Answering in the session works too.** While a session has `henry_ask` notes open, each prompt you send it
  carries them in the `UserPromptSubmit` hook's added context, with the instruction to call
  `henry_ask` with `done` for one the prompt settles. So typing "squash it" into the coordinator
  clears "squash or merge?".
- **The list is a queue, worked from the top.** A new note joins the end, and "later" sends one
  behind everything already there; the move is a change like an answer and reaches every machine.
- **It shows the topic you are in.** The tab opens on the notes of sessions in the active session's
  topic (a session's live topic, else the one it was in when it asked), since a coordinator's
  questions and its members' belong together; "this session" and "all" narrow or widen it. The
  active session's notes come first. Elsewhere a note carries its session's name as a chip that
  takes you there; the title is stored with the note, so it reads right after the session is gone.
  A coordinator's notes are named after its topic.
- **Every paired machine holds the same list.** Each daemon keeps all notes in SQLite. When a link
  comes up both sides send everything they hold, and after that every change goes to every
  connected peer, whichever side dialed. Of two copies of one note the one changed later wins, with
  a removal counting as a change and a fixed tie-break, so machines that saw the same changes in any
  order agree. A change that changes nothing here is not passed on, which is what ends the echo.
  Removed notes stay as tombstones for 90 days so a machine that was away learns they are gone. A
  peer's notes are checked for shape before they are stored.
- **An answer travels as a change to the note.** It can be given in any window; the machine of the
  session that asked (`host`) is the one that types it in, when the answered copy reaches it. A
  machine that was offline types it in when its link comes back.
- **Voice sees the list** in its context, so "what is waiting on me?" can be asked out loud.
