// One xterm per session. Stays mounted while its dock tab is hidden so scroll position survives.
import { useEffect, useRef } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebglAddon } from "@xterm/addon-webgl";
import { isClaudeSession } from "@henry/shared";
import { getState, send, subscribePty, useStore } from "./ws";
import { peekAnywhere } from "./FilePicker";
import { useRefCard, type RefAt } from "./RefCard";
import { arrowMod, copyLate, isMac, mod, openIfFolder, isNotesKey } from "./platform";
import { cellBgAlpha, cssVar, isLight, minContrast, onTheme, themeBgRgb, xtermTheme } from "./theme";

interface Props {
  sessionId: string;
  /** On screen (the active tab of a visible group). Only visible terminals report their size. */
  visible: boolean;
  /** Visible and in the active group: takes keyboard focus. On a phone this stays false: the
   * on-screen keyboard belongs to the input bar, not to xterm's hidden textarea. */
  focused: boolean;
  /** Points, default 13. The phone zooms out to fit 80 columns on a 390px screen. */
  fontSize?: number;
}

const DEFAULT_FONT_SIZE = 13;

/** How long a resize has to settle before the PTY hears about it. Every resize costs ConPTY a
 * full reprint of the screen, and dragging a sash fires the observer on every frame. */
const RESIZE_SETTLE_MS = 120;

// Something with a slash (or, for Windows, a backslash or drive letter) in it, or a bare
// `name.ext`, optionally followed by `:line[:col]`. Loose on purpose: a ⌘-click on something
// that is not a file as written goes looking for one (peekAnywhere).
const PATH_RE =/(?<![\w@:/.\\-])(?:[A-Za-z]:)?(?:~[\\/]|\.{1,2}[\\/]|[\\/])?[\w.@+-]+(?:[\\/][\w.@+-]+)+(?::\d+(?::\d+)?)?|(?<![\w@:/.\\-])[\w@+-]+(?:\.[\w@+-]+)*\.[A-Za-z]{2,5}(?::\d+(?::\d+)?)?/g;
const URL_RE = /https?:\/\/[^\s<>"'`]+/g;
const URL_TAIL_RE = /[.,;:!?'")\]}>]+$/;
// `#157`: an issue or PR by number. Not part of a word, a URL fragment or a colour (`#157abc`).
const REF_RE = /(?<![\w&#/])#(\d{1,6})(?![\w-])/g;
/** Rows above a mention that go with it as context, for telling which repo's #3 it is. */
const REF_CONTEXT_ROWS = 4;
// Terminal-to-host reports: DA1/DA2/DSR/CPR, DECRQM, OSC and DCS replies, focus events.
const REPORT_RE = /^\x1b(\[[?>]?[\d;]*[cRn]|\[\?[\d;]*\$y|\][^\x07\x1b]*(\x07|\x1b\\)|P[^\x1b]*\x1b\\|\[[IO])/;

// A background rectangle in xterm's WebGL renderer: 8 floats, alpha last.
const RECT_FLOATS = 8, RECT_ALPHA = 7;
interface RectRenderer { _vertices: { attributes: Float32Array; count: number }; renderBackgrounds(): void }
let softened = false;

/**
 * Live terminals by session, so the keyboard can be handed to one from outside its component.
 * `showSession` only brings a tab forward; when that tab is already the active one — which is
 * the usual case for dictating into the session you are looking at — nothing in dockview
 * changes and xterm never takes DOM focus back from whatever stole it.
 */
const live = new Map<string, Terminal>();

/**
 * Every terminal's WebGL renderer draws from one glyph atlas shared across the window, and each
 * keeps its own copy of it on the GPU. Those copies go stale (with dozens of terminals the atlas
 * merges and renumbers its pages), and a stale one draws runs of text blank until a selection
 * repaints them in new colours. Clearing the atlas makes every renderer re-rasterise and
 * re-upload. It has to be all of them at once: a cleared atlas under a renderer that still
 * remembers its cells draws them blank.
 */
function repaintAll() {
  for (const t of live.values()) t.clearTextureAtlas();
}

type Henry = { _henryFit?: () => void; _henryResync?: () => void; _henryClaim?: () => void };

/** Back at this window (from another app, or from the phone): repaint, and take back the size of
 * the terminals on screen, which another window may have set since. */
let watching = false;
function watchReturns() {
  if (watching) return;
  watching = true;
  const back = () => {
    if (document.visibilityState !== "visible") return;
    repaintAll();
    for (const t of live.values()) (t as unknown as Henry)._henryClaim?.();
  };
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
}

export function focusTerminal(sessionId: string): boolean {
  const t = live.get(sessionId);
  if (!t) return false;
  t.focus();
  return true;
}

/** xterm's WebGL renderer hardcodes alpha 1 on every cell background it paints, so a line an app
 * gives a background colour lands as a solid slab in front of the context wall, while the
 * terminal's own background is see-through. Re-alpha the rectangles on their way to the GPU.
 * A rectangle in the theme's own background is not an app's colour at all: dim is a background
 * flag to xterm, so every dim run gets one, which cut holes in the wall and, on a light shade,
 * showed as white bars. Those go fully clear. Patched on the prototype, once: the renderer is
 * rebuilt on a WebGL context restore. Rectangle 0 is the viewport, which already carries the
 * theme background's own alpha. */
function softenCellBackgrounds(webgl: WebglAddon) {
  if (softened) return;
  const inner = webgl as unknown as { _renderer?: { _rectangleRenderer?: { value?: RectRenderer } } };
  const proto = inner._renderer?._rectangleRenderer?.value && Object.getPrototypeOf(inner._renderer._rectangleRenderer.value!);
  const orig = proto?.renderBackgrounds;
  if (typeof orig !== "function") return; // xterm changed shape: leave the slabs opaque
  softened = true;
  proto.renderBackgrounds = function (this: RectRenderer) {
    const a = cellBgAlpha();
    const [r, g, b] = themeBgRgb();
    const v = this._vertices.attributes;
    for (let i = 1; i < this._vertices.count; i++) {
      const o = i * RECT_FLOATS;
      const own = Math.abs(v[o + 4]! - r) < 0.003 && Math.abs(v[o + 5]! - g) < 0.003 && Math.abs(v[o + 6]! - b) < 0.003;
      v[o + RECT_ALPHA] = own ? 0 : a;
    }
    orig.call(this);
  };
}

/** xterm draws dim text at half opacity, which on a dark shade is a quieter grey and on paper is
 * next to nothing — and Claude Code says most of what it says in dim. On a light shade a dim
 * cell is coloured as if it were not (so the contrast floor applies in full) and then pulled
 * partway toward the background, opaque: a step down from the text around it, still legible.
 * Dark shades keep xterm's own dim. Patched on the atlas's prototype, once; a theme change
 * rebuilds the atlas, so the flip takes on the next paint. */
const DIM_TOWARD_BG = 0.3;
/** A full-screen redraw arrives within a few ms of its clear; the cap bounds what a stream that
 *  never pauses could hold back. */
const CLEAR_QUIET_MS = 12;
const CLEAR_HOLD_MAX_MS = 60;
let dimmed = false;
type Atlas = { _getForegroundColor(...a: unknown[]): { css: string; rgba: number } };
function softenDim(webgl: WebglAddon): boolean {
  if (dimmed) return true;
  const inner = webgl as unknown as { _renderer?: { _charAtlas?: Atlas } };
  const proto = inner._renderer?._charAtlas && Object.getPrototypeOf(inner._renderer._charAtlas);
  const orig = proto?._getForegroundColor as Atlas["_getForegroundColor"] | undefined;
  if (typeof orig !== "function") return false; // no atlas yet, or xterm changed shape
  dimmed = true;
  proto._getForegroundColor = function (this: Atlas, ...a: unknown[]) {
    if (!a[7] || !isLight()) return orig.apply(this, a);
    a[7] = false;
    const full = orig.apply(this, a);
    const [br, bg, bb] = themeBgRgb().map((x) => Math.round(x * 255));
    const ch = (shift: number, toward: number) => Math.round(((full.rgba >>> shift) & 0xff) * (1 - DIM_TOWARD_BG) + toward * DIM_TOWARD_BG);
    const r = ch(24, br!), g = ch(16, bg!), b = ch(8, bb!);
    return { css: "#" + [r, g, b].map((x) => x.toString(16).padStart(2, "0")).join(""), rgba: ((r << 24) | (g << 16) | (b << 8) | 0xff) >>> 0 };
  };
  return true;
}

/** The rows a buffer row was soft-wrapped with, joined, and the 0-based row it starts on. Every
 * row but the last is kept at full width, so an offset maps back to a cell by `cols`. */
function logicalLine(t: Terminal, row: number): { text: string; top: number } {
  const buf = t.buffer.active;
  let top = row;
  while (top > 0 && buf.getLine(top)?.isWrapped) top--;
  let text = "";
  for (let i = top; ; i++) {
    const line = buf.getLine(i);
    if (!line) break;
    const more = !!buf.getLine(i + 1)?.isWrapped;
    text += line.translateToString(!more);
    if (!more) break;
  }
  return { text, top };
}

const TRAIL_PUNCT_RE = /[.,;:'")\]}]+$/;
const FRAG_HEAD_RE = /^[\w.@+\\/~-]+(?::\d+(?::\d+)?)?/;
const FRAG_TAIL_RE = /[\w.@+\\/~-]+$/;
const WRAP_ROWS = 3;

/**
 * A path as clicked, plus what it may have lost to wrapping. Claude Code wraps its own output
 * with real line breaks and indents the rest, so xterm sees two unrelated rows and a long
 * absolute path is cut in two. A path that starts a row may go on from the row above; one that
 * ends a row may go on into the next. Longest first; the caller opens the first that is a file.
 */
function pathCandidates(t: Terminal, row: number, text: string, start: number, match: string): string[] {
  const buf = t.buffer.active;
  let before = "";
  if (!text.slice(0, start).trim()) {
    for (let i = row - 1; i >= 0 && i >= row - WRAP_ROWS; i--) {
      const prev = buf.getLine(i)?.translateToString(true).trimEnd() ?? "";
      const m = FRAG_TAIL_RE.exec(prev);
      if (!m) break;
      before = m[0] + before;
      if (prev.slice(0, m.index).trim()) break; // the path starts on this row
    }
  }
  let after = "";
  if (start + match.length === text.trimEnd().length) {
    for (let i = row + 1; i <= row + WRAP_ROWS; i++) {
      const next = (buf.getLine(i)?.translateToString(true) ?? "").trim();
      const m = FRAG_HEAD_RE.exec(next);
      if (!m) break;
      after += m[0];
      if (m[0].length !== next.length) break; // the path ends on this row
    }
  }
  const out = [before + match + after, match + after, before + match, match].map((c) => c.replace(TRAIL_PUNCT_RE, ""));
  return [...new Set(out)].filter((c) => c.length >= 3);
}

/** The rows just above a mention and its own (soft-wrapped) line, whitespace squeezed. */
function refContext(t: Terminal, top: number, whole: string): string {
  const buf = t.buffer.active;
  const above: string[] = [];
  for (let i = Math.max(0, top - REF_CONTEXT_ROWS); i < top; i++) above.push(buf.getLine(i)?.translateToString(true) ?? "");
  return [...above, whole].map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
}

export function TerminalView({ sessionId, visible, focused, fontSize }: Props) {
  const box = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // Read at creation only; changes go through the effect below so the terminal is not rebuilt.
  const sizeRef = useRef(fontSize);
  sizeRef.current = fontSize;
  const connectionId = useStore((s) => s.connectionId);
  // ConPTY wraps its own lines and, before build 21376, marks none of them: told this, xterm
  // stops reflowing the scrollback on a resize (which would re-wrap what ConPTY already
  // wrapped) and keeps scrollback out of the viewport when rows grow, where ConPTY's reprint
  // would overwrite it. It comes off the session, not the daemon: a window here can be drawing
  // a session hosted on a Windows machine across a federation link, and vice versa. Read at
  // creation and re-applied below, since the session can land after the terminal is built.
  const windowsBuild = useStore((s) => s.sessions.find((x) => x.id === sessionId)?.windowsBuild);
  const winRef = useRef(windowsBuild);
  winRef.current = windowsBuild;
  const replaying = useRef(false);
  const refCard = useRefCard(sessionId, box);
  const refApi = useRef(refCard.api);

  useEffect(() => {
    let overUrl = false; // the pointer is over a URL, set by the link hovers below
    const t = new Terminal({
      cursorBlink: true,
      fontFamily: cssVar("--mono"),
      fontSize: sizeRef.current ?? DEFAULT_FONT_SIZE,
      scrollback: 10000,
      allowProposedApi: true,
      // Always on, so toggling the context wall is a theme change and not a terminal rebuild.
      allowTransparency: true,
      // ⌥-drag selects in the terminal itself while an app tracks the mouse (Shift-drag off macOS).
      macOptionClickForcesSelection: true,
      theme: xtermTheme(),
      minimumContrastRatio: minContrast(),
      ...(winRef.current ? { windowsPty: { backend: "conpty" as const, buildNumber: winRef.current } } : {}),
      // OSC 8 hyperlinks. xterm's default asks with a confirm() that blocks the page.
      linkHandler: {
        activate: (ev, uri) => openUrl(ev, uri),
        hover: () => void (overUrl = true),
        leave: () => void (overUrl = false),
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    t.open(box.current!);
    try {
      const webgl = new WebglAddon();
      webgl.onContextLoss(() => webgl.dispose());
      t.loadAddon(webgl);
      softenCellBackgrounds(webgl);
      // The atlas is built on the first paint, not on load.
      if (!softenDim(webgl)) {
        const once = t.onRender(() => {
          if (softenDim(webgl)) once.dispose();
        });
      }
    } catch (e) {
      console.warn("[henry] WebGL renderer unavailable, using DOM renderer", e);
    }
    t.attachCustomKeyEventHandler((ev) => {
      // Copy and paste. On macOS ⌘C/⌘V pass straight through to the browser and already work;
      // off macOS xterm turns Ctrl+C/Ctrl+V into ^C and ^V, so the terminal had no clipboard keys
      // at all. Give them back the way Windows Terminal does: Ctrl+C copies only when something is
      // selected and drops the selection, so a second press still interrupts. Paste is left to the
      // browser — its paste event lands on xterm's textarea, which brackets the text itself.
      if (!isMac && ev.ctrlKey && !ev.altKey && !ev.metaKey && /^[cv]$/i.test(ev.key)) {
        if (/v/i.test(ev.key)) return false;
        if (!ev.shiftKey && !t.hasSelection()) return true; // nothing selected: Ctrl+C is still SIGINT
        ev.preventDefault(); // xterm's own copy handler would race our write with an empty selection
        if (ev.type === "keydown" && t.hasSelection()) {
          // Reached over the LAN (http://<host>:14711, not localhost) the origin is insecure and
          // navigator.clipboard is undefined; the legacy command still works inside a key handler,
          // and xterm fills the copy event it fires from its own selection.
          if (navigator.clipboard) void navigator.clipboard.writeText(t.getSelection());
          else document.execCommand("copy");
          t.clearSelection();
        }
        return false;
      }
      // The window-level handlers own Cmd/Ctrl+1..9, Cmd+arrows, Cmd+K, Cmd+F and Cmd+/ (App.tsx)
      // and Cmd/Ctrl+N (Rail.tsx); off macOS the arrows and N sit on Alt and / on Ctrl instead.
      const n = ev.key === "n" || ev.key === "N";
      if (n && !ev.shiftKey && ((ev.metaKey || ev.ctrlKey) && !ev.altKey || (!isMac && ev.altKey && !ev.ctrlKey))) return false;
      if ((ev.metaKey || ev.ctrlKey) && !ev.altKey && (/^[1-9]$/.test(ev.key) || (ev.metaKey && /^[kf]$/i.test(ev.key)) || (mod(ev) && ev.key === "/"))) return false;
      // Off macOS the explorer sits on Alt+F in here, since Ctrl+F stays the terminal's forward-char,
      // and fork (Rail.tsx) on Alt+Shift+D.
      if (!isMac && ev.altKey && !ev.ctrlKey && !ev.metaKey && (/^f$/i.test(ev.key) || (ev.shiftKey && /^d$/i.test(ev.key)))) return false;
      if (arrowMod(ev) && !ev.ctrlKey && ev.key.startsWith("Arrow")) return false;
      if (isNotesKey(ev)) return false; // Notes.tsx
      // Shift+Enter inserts a newline in Claude Code's prompt: send ESC CR, the sequence its own
      // /terminal-setup binds. Plain shells keep a normal Enter. keypress must be swallowed too or
      // xterm still emits "\r" from it.
      if (ev.key === "Enter" && ev.shiftKey && !ev.metaKey && !ev.ctrlKey && !ev.altKey) {
        const s = getState().sessions.find((x) => x.id === sessionId);
        if (!s || !isClaudeSession(s)) return true;
        if (ev.type === "keydown") send({ type: "pty:input", sessionId, data: "\x1b\r" });
        return false;
      }
      return true;
    });
    // OSC 52: an app asking the terminal to set the clipboard. Claude Code copies its own
    // selection this way as well as through the clipboard of the machine it runs on, and for a
    // session on a peer that machine is not this one. Writes only: a read ("?") would hand the
    // clipboard to whatever runs in the PTY. Replayed scrollback does not copy again.
    t.parser.registerOscHandler(52, (data) => {
      const b64 = data.slice(data.indexOf(";") + 1);
      if (replaying.current || !b64 || b64 === "?") return true;
      try {
        const text = new TextDecoder().decode(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)));
        void copyLate(text);
      } catch {}
      return true;
    });
    // xterm reports focus on every CSI ?1004h, even when the mode is already on. A backgrounded
    // Claude sets it again, with a full repaint, on every focus report it reads, so the two fed
    // each other at ~20 Hz and the screen flickered. Send a report only when it
    // differs from the last one; turning the mode off forgets the last one.
    let lastFocus: string | null = null;
    t.parser.registerCsiHandler({ prefix: "?", final: "l" }, (params) => {
      if (params.includes(1004)) lastFocus = null;
      return false;
    });
    t.onData((data) => {
      // Scrollback replay re-parses old device queries (DA, DSR, OSC colour asks) and xterm
      // answers each one again; the app that asked is long gone, so the reply would land in
      // the shell as typed text ("1;2c"). Drop reports while replaying, keep keystrokes.
      if (replaying.current && REPORT_RE.test(data)) return;
      if (data === "\x1b[I" || data === "\x1b[O") {
        if (data === lastFocus) return;
        lastFocus = data;
      }
      send({ type: "pty:input", sessionId, data });
    });
    // ⌘-click belongs to Henry (the link provider below). While an app has mouse tracking on,
    // xterm also reports the press to the PTY, and Claude Code answers by opening the file
    // itself — so one click peeked *and* jumped to Finder. Swallow the press on .xterm-screen:
    // the linkifier listens there and has already seen it, while the PTY report and the
    // selection start are bound on .xterm, one level up.
    // A plain click on a URL is Henry's too while an app tracks the mouse: Claude Code opens
    // the URL on the machine it runs on, which for a peer's session is not this one.
    const screen = box.current!.querySelector(".xterm-screen");
    const swallowModClick = (ev: Event) => {
      const e = ev as MouseEvent;
      const urlClick = overUrl && tracking() && !e.shiftKey && !e.altKey;
      if (e.button !== 0 || (!e.metaKey && !e.ctrlKey && !urlClick)) return;
      e.preventDefault();
      e.stopPropagation();
      t.focus(); // .xterm's handler would have done this
    };
    screen?.addEventListener("mousedown", swallowModClick);

    // Drag to scroll. xterm has touch handling of its own, but it stands down whenever an app has
    // mouse tracking on — Claude Code always does — and the scrollable viewport a finger would
    // otherwise pan sits *under* .xterm-screen, so it never sees the touch either. On a phone
    // that left the scrollback unreachable: there is no wheel to fall back on. Turn a drag into
    // wheel events aimed at the terminal, the same path the mouse wheel takes, so touch inherits
    // whatever the wheel already does here — reported to an app that asked for it, arrow keys on
    // an alt screen, or the viewport moving — instead of a second scrolling story to keep true.
    // A line of travel is a notch of wheel, so a drag moves the text the distance the finger went.
    const SLOP = 6; // px of travel before a tap becomes a drag
    const FRICTION = 0.94, FLICK_MIN = 2, COAST_MIN = 0.5; // px/frame
    let dragging = false, dragged = false, startY = 0, lastY = 0, lastT = 0, velocity = 0, carry = 0, coast = 0;
    // When the last tap lifted. A phone has no ⌘ to hold, so the click the browser synthesises
    // right after a tap is the one click that opens a path with no modifier.
    let tapAt = -Infinity;
    const TAP_CLICK_MS = 700;
    const notch = (px: number) => screen?.dispatchEvent(new WheelEvent("wheel", { deltaY: px, deltaMode: 0, bubbles: true, cancelable: true }));
    const scrollPx = (px: number) => {
      // .xterm-screen is exactly rows tall, which is the cell height without reaching into xterm.
      const cell = (screen?.clientHeight ?? 0) / t.rows || (t.options.fontSize ?? DEFAULT_FONT_SIZE);
      carry += px;
      const lines = Math.trunc(carry / cell);
      if (!lines) return;
      carry -= lines * cell;
      for (let i = 0; i < Math.abs(lines); i++) notch(Math.sign(lines) * cell);
    };
    const onTouchStart = (ev: TouchEvent) => {
      cancelAnimationFrame(coast);
      coast = 0;
      dragging = ev.touches.length === 1;
      if (!dragging) return; // two fingers: leave the browser its pinch
      ev.stopPropagation(); // xterm's own touch scroll would move the viewport a second time
      dragged = false;
      velocity = carry = 0;
      startY = lastY = ev.touches[0]!.clientY;
      lastT = ev.timeStamp;
    };
    const onTouchMove = (ev: TouchEvent) => {
      if (!dragging || ev.touches.length !== 1) return;
      ev.stopPropagation();
      const y = ev.touches[0]!.clientY;
      if (!dragged && Math.abs(y - startY) < SLOP) return;
      dragged = true;
      ev.preventDefault(); // a cancelled move is what keeps the drag from landing on the app as a click
      const dy = lastY - y; // finger up, text up: the buffer follows the finger
      const dt = ev.timeStamp - lastT;
      if (dt > 0) velocity = (dy / dt) * 16;
      lastY = y;
      lastT = ev.timeStamp;
      scrollPx(dy);
    };
    const onTouchEnd = () => {
      if (!dragging) return;
      dragging = false;
      if (!dragged) tapAt = performance.now();
      if (!dragged || Math.abs(velocity) < FLICK_MIN) return;
      // A flick coasts and settles, the way every other scroller on the phone does.
      const step = () => {
        velocity *= FRICTION;
        if (Math.abs(velocity) < COAST_MIN) return void (coast = 0);
        scrollPx(velocity);
        coast = requestAnimationFrame(step);
      };
      coast = requestAnimationFrame(step);
    };
    screen?.addEventListener("touchstart", onTouchStart as EventListener, { passive: true });
    screen?.addEventListener("touchmove", onTouchMove as EventListener, { passive: false });
    screen?.addEventListener("touchend", onTouchEnd);
    screen?.addEventListener("touchcancel", onTouchEnd);

    // A Claude session sent to the background (/bg) is drawn by Claude Code's attach view: the
    // alternate screen with mouse tracking off. There xterm turns the wheel into arrow keys,
    // which Claude Code reads as prompt history, not scrolling; its view scrolls on PageUp and
    // PageDown. So the wheel (and a drag, which arrives as wheel) pages instead, a key per
    // third of a screen of travel.
    let pageCarry = 0;
    t.attachCustomWheelEventHandler((ev) => {
      if (ev.ctrlKey || t.modes.mouseTrackingMode !== "none" || t.buffer.active.type !== "alternate") return true;
      const s = getState().sessions.find((x) => x.id === sessionId);
      if (!s || !isClaudeSession(s)) return true;
      ev.preventDefault();
      const cell = (screen?.clientHeight ?? 0) / t.rows || (t.options.fontSize ?? DEFAULT_FONT_SIZE);
      const lines = ev.deltaMode === 2 ? ev.deltaY * t.rows : ev.deltaMode === 1 ? ev.deltaY : ev.deltaY / cell;
      if (Math.sign(lines) !== Math.sign(pageCarry)) pageCarry = 0;
      pageCarry += lines;
      const page = Math.max(1, t.rows / 3);
      while (Math.abs(pageCarry) >= page) {
        send({ type: "pty:input", sessionId, data: pageCarry < 0 ? "\x1b[5~" : "\x1b[6~" });
        pageCarry -= Math.sign(pageCarry) * page;
      }
      return false;
    });

    // A URL opens in this machine's browser: a new window, which the native shell hands to the
    // default browser. A click does it while an app tracks the mouse (as clicking it in Claude
    // Code would); in a plain shell, where a click starts a selection, it takes ⌘ like a path.
    function tracking() {
      return t.modes.mouseTrackingMode !== "none";
    }
    function openUrl(ev: MouseEvent, url: string) {
      if (ev.shiftKey || ev.altKey) return;
      if (!ev.metaKey && !ev.ctrlKey && !tracking() && performance.now() - tapAt > TAP_CLICK_MS) return;
      window.open(url, "_blank", "noopener");
    }

    // ⌘-click a path in the output to peek at it (a tap on a phone). Relative paths resolve
    // against the session's cwd.
    t.registerLinkProvider({
      provideLinks(y, cb) {
        const links = [];
        // URLs match across xterm's soft wraps; paths stay per row.
        const { text: whole, top } = logicalLine(t, y - 1);
        const at = (o: number) => ({ x: (o % t.cols) + 1, y: top + Math.floor(o / t.cols) + 1 });
        const urlCols: [number, number][] = [];
        for (const m of whole.matchAll(URL_RE)) {
          const url = m[0].replace(URL_TAIL_RE, "");
          const start = at(m.index), end = at(m.index + url.length - 1);
          if (end.y < y || start.y > y) continue;
          urlCols.push([start.y === y ? start.x : 1, end.y === y ? end.x : t.cols]);
          links.push({
            range: { start, end },
            text: url,
            decorations: { underline: true, pointerCursor: true },
            activate: openUrl,
            hover: () => void (overUrl = true),
            leave: () => void (overUrl = false),
          });
        }
        // `#157` gets a card (RefCard.tsx), but only where there is a GitHub repo to read it from.
        if ((getState().repos[sessionId] ?? []).some((r) => r.remoteUrl?.startsWith("https://github.com/"))) {
          for (const m of whole.matchAll(REF_RE)) {
            const start = at(m.index), end = at(m.index + m[0].length - 1);
            if (end.y < y || start.y > y) continue;
            const a = start.y === y ? start.x : 1, b = end.y === y ? end.x : t.cols;
            if (urlCols.some(([ua, ub]) => a <= ub && b >= ua)) continue;
            const mention = (ev: MouseEvent): RefAt => ({ n: Number(m[1]), context: refContext(t, top, whole), x: ev.clientX, y: ev.clientY });
            links.push({
              range: { start, end },
              text: m[0],
              decorations: { underline: true, pointerCursor: true },
              activate: (ev: MouseEvent) => {
                if (!ev.metaKey && !ev.ctrlKey && !tracking() && performance.now() - tapAt > TAP_CLICK_MS) return;
                refApi.current.pin(mention(ev));
              },
              hover: (ev: MouseEvent) => refApi.current.hover(mention(ev)),
              leave: () => refApi.current.leave(),
            });
          }
        }
        const text = t.buffer.active.getLine(y - 1)?.translateToString(true) ?? "";
        for (const m of text.matchAll(PATH_RE)) {
          const raw = m[0].replace(TRAIL_PUNCT_RE, "");
          if (!raw || raw.length < 3) continue;
          if (urlCols.some(([a, b]) => m.index + 1 <= b && m.index + raw.length >= a)) continue;
          links.push({
            range: { start: { x: m.index + 1, y }, end: { x: m.index + raw.length, y } },
            text: raw,
            decorations: { underline: true, pointerCursor: true },
            activate: (ev: MouseEvent) => {
              if (!ev.metaKey && !ev.ctrlKey && performance.now() - tapAt > TAP_CLICK_MS) return;
              const cands = pathCandidates(t, y - 1, text, m.index, m[0]);
              const s = getState().sessions.find((x) => x.id === sessionId);
              // A folder opens in Finder/Explorer, but only one on this machine.
              void (async () => {
                if (!s?.peer && (await openIfFolder(cands, s?.cwd))) return;
                await peekAnywhere(cands, s?.cwd, sessionId);
              })();
            },
          });
        }
        cb(links.length ? links : undefined);
      },
    });

    let last = "";
    let settle: ReturnType<typeof setTimeout> | undefined;
    const doFit = () => {
      // A hidden dock tab has no size; fitting to it would shrink the PTY to nothing.
      if (!box.current?.clientWidth || !box.current.clientHeight) return;
      f.fit();
      const dims = `${t.cols}x${t.rows}`;
      // Hidden terminals stay quiet; the daemon takes the latest report.
      if (visibleRef.current && dims !== last) {
        last = dims;
        clearTimeout(settle);
        settle = setTimeout(() => send({ type: "pty:resize", sessionId, cols: t.cols, rows: t.rows }), RESIZE_SETTLE_MS);
      }
    };
    // On becoming visible again, re-assert the size unconditionally and ask for a repaint. The
    // PTY may already agree with us while the app's last painted frame was wrapped for a
    // different width; how the daemon provokes the redraw depends on the PTY's platform.
    const resync = () => {
      if (!box.current?.clientWidth || !box.current.clientHeight) return;
      f.fit();
      last = `${t.cols}x${t.rows}`;
      clearTimeout(settle);
      send({ type: "pty:resize", sessionId, cols: t.cols, rows: t.rows, redraw: true });
    };
    // A plain report of the size on screen, even unchanged here: another window may hold the PTY
    // at its own size. The same size again is a no-op all the way down.
    const claim = () => {
      if (!visibleRef.current || !box.current?.clientWidth || !box.current.clientHeight) return;
      f.fit();
      last = `${t.cols}x${t.rows}`;
      clearTimeout(settle);
      send({ type: "pty:resize", sessionId, cols: t.cols, rows: t.rows });
    };
    doFit();
    const offTheme = onTheme(() => {
      t.options.theme = xtermTheme();
      t.options.minimumContrastRatio = minContrast();
    });
    const ro = new ResizeObserver(() => doFit());
    ro.observe(box.current!);
    term.current = t;
    fit.current = f;
    live.set(sessionId, t);
    Object.assign(t as unknown as Henry, { _henryFit: doFit, _henryResync: resync, _henryClaim: claim });
    watchReturns();
    return () => {
      ro.disconnect();
      clearTimeout(settle);
      offTheme();
      cancelAnimationFrame(coast);
      screen?.removeEventListener("mousedown", swallowModClick);
      screen?.removeEventListener("touchstart", onTouchStart as EventListener);
      screen?.removeEventListener("touchmove", onTouchMove as EventListener);
      screen?.removeEventListener("touchend", onTouchEnd);
      screen?.removeEventListener("touchcancel", onTouchEnd);
      if (live.get(sessionId) === t) live.delete(sessionId);
      t.dispose();
      term.current = null;
    };
  }, [sessionId]);

  // (Re)attach on mount and after every reconnect; scrollback replay repaints from scratch.
  useEffect(() => {
    const t = term.current;
    if (!t || !connectionId) return;
    t.reset();
    // Claude Code redraws the whole screen when its live part is taller than the terminal (a
    // turn with shells still running, a long task list): a clear, then the repaint, which reach
    // here as separate messages, so xterm could paint the empty screen between them on every
    // keystroke. Output from a full clear is held until the burst goes quiet and written at once.
    let held: string[] | null = null;
    let quiet: ReturnType<typeof setTimeout> | undefined;
    let cap: ReturnType<typeof setTimeout> | undefined;
    const flush = () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      if (held) t.write(held.join(""));
      held = null;
    };
    const out = (data: string) => {
      if (held) {
        held.push(data);
        clearTimeout(quiet);
        quiet = setTimeout(flush, CLEAR_QUIET_MS);
        return;
      }
      const at = data.indexOf("\x1b[2J");
      if (at < 0) return t.write(data);
      if (at > 0) t.write(data.slice(0, at));
      held = [data.slice(at)];
      quiet = setTimeout(flush, CLEAR_QUIET_MS);
      cap = setTimeout(flush, CLEAR_HOLD_MAX_MS);
    };
    const unsub = subscribePty(sessionId, (m) => {
      if (m.type === "pty:exit") {
        flush();
        t.write(`\r\n\x1b[90m[henry] process exited with code ${m.exitCode}\x1b[0m\r\n`);
      } else if (m.type === "pty:scrollback") {
        flush();
        replaying.current = true;
        t.write(m.data, () => (replaying.current = false));
      } else out(m.data);
    });
    send({ type: "attach", sessionId });
    return () => {
      clearTimeout(quiet);
      clearTimeout(cap);
      unsub();
      send({ type: "detach", sessionId });
    };
  }, [sessionId, connectionId]);

  // Becoming visible: re-measure and re-assert the size to the PTY.
  useEffect(() => {
    if (!visible) return;
    // Two frames: the first lets dockview finish laying the panel out, so the second measures a
    // box that has its real size. Fitting in a single frame can read 0 (or the pre-hide size).
    let inner = 0;
    const outer = requestAnimationFrame(() => {
      inner = requestAnimationFrame(() => {
        repaintAll();
        (term.current as unknown as Henry | null)?._henryResync?.();
      });
    });
    return () => {
      cancelAnimationFrame(outer);
      cancelAnimationFrame(inner);
    };
  }, [visible, sessionId]);

  useEffect(() => {
    if (!visible || !focused) return;
    const id = requestAnimationFrame(() => term.current?.focus());
    return () => cancelAnimationFrame(id);
  }, [visible, focused]);

  // The session that carries its PTY host's Windows build may arrive after this terminal was
  // built; xterm reads the option on every buffer resize, so setting it late still counts.
  useEffect(() => {
    const t = term.current;
    if (!t || !windowsBuild) return;
    t.options.windowsPty = { backend: "conpty", buildNumber: windowsBuild };
  }, [windowsBuild]);

  // Zooming: same terminal, new cell size, so the PTY is told about the new column count.
  useEffect(() => {
    const t = term.current;
    if (!t) return;
    const next = fontSize ?? DEFAULT_FONT_SIZE;
    if (t.options.fontSize === next) return;
    t.options.fontSize = next;
    (t as unknown as Henry)._henryFit?.();
  }, [fontSize]);

  return (
    <>
      <div ref={box} className="term" onMouseDown={() => term.current?.focus()} />
      {refCard.node}
    </>
  );
}
