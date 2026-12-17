// Talking to Henry, from the status strip. Hold right option to dictate into the session you
// are in, or shift with it to ask Henry instead; holding "voice" in the strip does the latter.
// On release the clip goes to /api/voice/transcribe, and an ask follows it with
// /api/voice/answer for the spoken reply.
//
// Two calls rather than one so the words appear as soon as the ear is done (about a second)
// instead of after the model has finished several seconds later.
//
// The browser does the resampling. MediaRecorder gives whatever the platform likes (webm/opus
// in Chrome) and whisper.cpp wants 16 kHz mono PCM, so the clip is decoded and rendered through
// an OfflineAudioContext here rather than shelling out to ffmpeg on the daemon's two platforms.
//
// The small canvas beside "voice" shows whichever side is making sound — the microphone
// while recording, Henry's own output while speaking — off one AnalyserNode wired to whichever
// source is live.
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { isClaudeSession, type TalkSay, type VocabTerm, type VoiceReply, type VoiceVocabulary } from "@henry/shared";
import { showSession } from "./dock";
import { focusTerminal } from "./Terminal";
import { isMac } from "./platform";
import { cssVar, onTheme } from "./theme";
import { lifted, loudness, Nearness } from "./nearness";
import { carriesOn, openMic, pcmToWav16k, Segmenter, splitStop, tapNode, toWav16k, transcribeWav, voiced, within } from "./voice-audio";
import { createSession, getState, send, setTalkSession, subscribeTalk, useStore, whenSession } from "./ws";

const SAMPLE_RATE = 16_000;
/** A held key that never comes back up should not record forever. */
const MAX_MS = 60_000;
/**
 * How long the microphone stream is kept after a hold ends.
 *
 * Opening a device costs a few hundred milliseconds, which is exactly the window in which you
 * have already started talking, so the first words of every hold were being cut off. Holding
 * the stream open across a conversation makes every hold after the first one instant. Its
 * tracks are disabled the moment a hold ends — no audio is captured in between — and the
 * stream is dropped entirely once you stop for a minute, so the mic does not stay open on a
 * window left alone.
 */
const WARM_MS = 60_000;
/** A right-option press shorter than this is a tap, and a tap keeps dictation on until the next. */
const TAP_MS = 300;
/** Continuous dictation turns itself off after this long without a word, so a window left
 * alone does not keep a microphone open for days. */
const IDLE_OFF_MS = 10 * 60_000;
/** Continuous dictation with no audio blocks for this long has a dead context under it. */
const NO_AUDIO_MS = 3_000;
/** In talk mode, this long without a word is the end of your turn: what you said is sent. Well
 * past the pause that cuts a clip, so a breath mid-thought types the words and waits for more. */
const TURN_PAUSE_MS = 1_600;
/** Talking over a reply stops it. The bar is higher than the one for a word (Nearness.barge), and
 * has to hold this long, because the microphone hears some of the reply itself. */
const BARGE_MS = 320;
/** Audio kept while a reply plays, so the words that cut it off are not lost with it. */
const BARGE_KEEP_MS = 600;
/** After a reply ends the room is still ringing with it. */
const ECHO_TAIL_MS = 250;
/** Clips skipped as somebody else's are offered back for this long, the last few of them. */
const SKIPPED_MS = 30_000;
const SKIPPED_MAX = 5;
/** Your usual loudness on each microphone, by its name: a headset and a laptop differ a lot. */
const LEVELS_KEY = "henry.voice.levels";
function levels(): Record<string, number[]> {
  try {
    return (JSON.parse(localStorage.getItem(LEVELS_KEY) ?? "{}") as Record<string, number[]>) ?? {};
  } catch {
    return {};
  }
}
/** Longest each phase may last before the strip calls itself stuck and resets. Each is well past
 * what the phase's own timeouts allow: the watchdog is for a hang nobody anticipated. */
const PHASE_LIMIT_MS: Partial<Record<Phase, number>> = {
  arming: 25_000,
  recording: MAX_MS + 15_000,
  thinking: 10 * 60_000,
  speaking: 5 * 60_000,
};

// The panel kept a log of every exchange here; it has none now, so drop what an old one left.
try {
  localStorage.removeItem("henry.voice.v1");
} catch {
  // private mode
}

/** "streaming" is continuous dictation: listening, cutting at pauses, collecting what it hears. */
type Phase = "idle" | "arming" | "recording" | "thinking" | "speaking" | "streaming";
/** Who the held key is talking to: Henry, or the session you are looking at. */
type Mode = "ask" | "dictate";
/** What continuous dictation has heard and not yet handed to a session: the next clip continues
 * it. It stays in the window, shown over the strip, so the whole of it can be read again as one
 * turn and put right before any of it is in a prompt. `held` is the last clip's full stop, kept
 * off until the next clip shows whether it was one. */
interface Said {
  text: string;
  held: string;
}
/** The overlay: what has been heard so far, and a turn on its way into the session. */
interface Draft {
  to: string;
  text: string;
  going?: string;
  /** Enter was pressed for it: it is sent once typed. */
  send?: boolean;
}
/** Words headed for a session's prompt, and whether Enter was pressed for them meanwhile. */
interface Handoff {
  target: string | null | undefined;
  enter: boolean;
}
/** A clip taken for somebody further away, and what it would have joined. */
interface Skipped {
  clip: Float32Array;
  rate: number;
  loud: number;
  said: Said;
  talk?: Talk;
  target: string | null;
}
/** After a send that was refused, how long before the same words are tried again. */
const RESEND_MS = 5_000;

/**
 * Talk mode: continuous dictation bound to one session, where a pause sends what you said and
 * the opening of the session's reply is read back (daemon/talk.ts). While a reply plays the
 * microphone feeds nothing to the ear, or Henry would transcribe its own voice into the prompt;
 * it only watches for you talking over it.
 */
interface Talk {
  sessionId: string;
  title: string;
  /** When a voice was last heard, which is what a turn's end is measured from. */
  voiceAt: number;
  sending: boolean;
  /** No send before this: the last one was refused. */
  holdUntil: number;
  /** Enter was pressed: the turn goes as soon as its last clip is words, with no wait for a pause. */
  sendNow: boolean;
  queue: TalkSay[];
  draining: boolean;
  /** A reply is coming out of the speakers. */
  speaking: boolean;
  playing: AudioBufferSourceNode | null;
  /** The reply being played, and the ones cut off: their later pieces are dropped on arrival. */
  turn: string | null;
  cut: Set<string>;
  deafUntil: number;
  loudMs: number;
  kept: Float32Array[];
  tick: ReturnType<typeof setInterval> | null;
}

/** One physical key for both, and a bare modifier at that: it types nothing, so it collides with
 * nothing — not a system chord, not a password manager, not a TUI. Shift aims the same hold. */
const ASK_KEY = isMac ? "⇧ right ⌥" : "shift + right alt";
const DICTATE_KEY = isMac ? "right ⌥" : "right alt";

const MODIFIERS = new Set(["ShiftLeft", "ShiftRight", "AltLeft", "AltRight", "ControlLeft", "ControlRight", "MetaLeft", "MetaRight", "CapsLock"]);
const isShift = (code: string) => code === "ShiftLeft" || code === "ShiftRight";

export function VoiceStrip() {
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  /** Henry's last answer, shown only when it came back without audio to speak it. */
  const [reply, setReply] = useState<string | null>(null);
  /** The mic is open and instant. Shown, because a held-open device should never be a secret. */
  const [warm, setWarm] = useState(false);
  const [mode, setModeState] = useState<Mode>("dictate");
  const [ready, setReady] = useState<{ ready: boolean; reason?: string } | null>(null);
  const [showVocab, setShowVocab] = useState(false);
  /** Clicked open: hovering away no longer closes it. */
  const [pinned, setPinned] = useState(false);
  /** Measured when the popover opens: it is rendered in a portal, so it needs the icon's place
   * on screen rather than a position in this tree. */
  const [anchor, setAnchor] = useState<DOMRect | null>(null);
  const vocabButton = useRef<HTMLButtonElement | null>(null);
  const vocabTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const canvas = useRef<HTMLCanvasElement | null>(null);
  const audioCtx = useRef<AudioContext | null>(null);
  const analyser = useRef<AnalyserNode | null>(null);
  const recorder = useRef<MediaRecorder | null>(null);
  const chunks = useRef<Blob[]>([]);
  const stopTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Both: the ref is read by the key handlers and by the recorder's stop, which run outside
  // React; the state is what the label renders, so shift joining a hold shows up immediately.
  const modeRef = useRef<Mode>("dictate");
  /** Set when a hold turned out to be a chord: the recorder still stops, the clip is dropped. */
  const discard = useRef(false);
  /** False once the key is up, so a release during the mic handshake does not start a recording. */
  const held = useRef(false);
  const stream = useRef<MediaStream | null>(null);
  const warmTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // The key handlers are bound once; they read the phase here rather than close over a stale one.
  const phaseRef = useRef<Phase>("idle");
  phaseRef.current = phase;
  /** When right option went down, to tell a tap from a hold. */
  const pressedAt = useRef(0);
  /** Set by a tap: the hold it began ends in continuous dictation rather than a clip. */
  const latch = useRef(false);
  /** The right-option release after a press that turned dictation off: swallowed, not a hold. */
  const swallowUp = useRef(false);
  /** Continuous dictation's audio graph, while it runs. */
  const live = useRef<{ mic: MediaStream; src: MediaStreamAudioSourceNode; node: AudioWorkletNode; seg: Segmenter; said: Said; idle: ReturnType<typeof setInterval>; heardAt: number; blockAt: number; talk?: Talk } | null>(null);
  /** Clips are transcribed one at a time, so the words land in the order they were said. */
  const chain = useRef<Promise<void>>(Promise.resolve());
  const [pending, setPending] = useState(0);
  /** The same count for the turn timer, which runs outside React: no send while a clip is still words-to-be. */
  const pendingRef = useRef(0);
  const bump = (by: number) => setPending((pendingRef.current += by));
  /** The session talk mode is on with, and whether its reply is being read out. */
  const [talking, setTalking] = useState<{ sessionId: string; title: string } | null>(null);
  const [replying, setReplying] = useState(false);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Words on their way into a session after a stop or a hold, each with its own Enter: one
   * pressed for the second of two must not send the first. */
  const handoffs = useRef<Handoff[]>([]);
  const hand = (target: string | null | undefined, enter = false) => {
    const h: Handoff = { target, enter };
    handoffs.current.push(h);
    return h;
  };
  const drop = (h: Handoff) => void (handoffs.current = handoffs.current.filter((x) => x !== h));
  /** Talk mode as push to talk: the microphone is heard only while the dictation key is held.
   * Kept across reloads, since it is a choice about the room you are in. */
  const [ptt, setPttState] = useState(() => {
    try {
      return localStorage.getItem("henry.voice.ptt") === "1";
    } catch {
      return false;
    }
  });
  const pttRef = useRef(ptt);
  /** The key is down in talk mode: you are being heard. */
  const talkHeld = useRef(false);
  const [holding, setHolding] = useState(false);
  const setPtt = (on: boolean) => {
    pttRef.current = on;
    setPttState(on);
    if (!on) releaseTalk();
    try {
      localStorage.setItem("henry.voice.ptt", on ? "1" : "0");
    } catch {
      // private mode
    }
  };
  /** The key came up: what was said while it was down is the turn, and it goes now. */
  function releaseTalk() {
    if (!talkHeld.current) return;
    talkHeld.current = false;
    setHolding(false);
    const run = live.current;
    if (!run?.talk) return;
    run.seg.flush();
    run.talk.sendNow = true;
  }
  /** An Enter the strip took is still down: its repeats are taken with it. */
  const enterDown = useRef(false);
  /** The Enter, a beat behind the text, so the prompt has taken the words before it is sent. */
  const pressEnter = (sessionId: string) => setTimeout(() => send({ type: "pty:input", sessionId, data: "\r" }), 150);
  const titleOf = (sessionId: string | null | undefined) => getState().sessions.find((s) => s.id === sessionId)?.title ?? "the session in view";
  /** The overlay, from what is held: gone when there is nothing heard and nothing on its way. */
  const showDraft = (said: Said, to: string, going?: string) => setDraft(said.text || going ? { to, text: said.text + said.held, going } : null);
  const talkSession = useStore((s) => (talking ? s.sessions.find((x) => x.id === talking.sessionId) : undefined));
  // The rail marks the row: you may be looking at another session while you talk to this one.
  useEffect(() => {
    setTalkSession(talking?.sessionId ?? null);
    return () => setTalkSession(null);
  }, [talking]);
  /** Dictated clips whisper could not turn into words even after retrying, kept so a busy
   * machine costs a click on "retry" rather than saying it all again. Gone on reload. */
  const kept = useRef<{ wav: ArrayBuffer; target: string }[]>([]);
  const [keptCount, setKeptCount] = useState(0);
  /** How loud you usually are on the microphone in use, which tells your clips from the room's. */
  const near = useRef<{ mic: string; by: Nearness }>({ mic: "", by: new Nearness() });
  const skipped = useRef<Skipped[]>([]);
  const [skippedCount, setSkippedCount] = useState(0);
  const skippedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const unmounted = useRef(false);

  useEffect(() => {
    fetch("/api/voice/status")
      .then((r) => r.json())
      .then(setReady)
      .catch(() => setReady({ ready: false, reason: "daemon unreachable" }));
  }, []);

  const context = () => (audioCtx.current ??= new AudioContext());

  /**
   * The context, running. One that will not resume (its device went away, or Chromium's resume
   * simply never answers) is thrown away and built again on the current device, once; a second
   * that will not start either is an error rather than a wait that never ends.
   */
  async function liveContext(): Promise<AudioContext> {
    for (let attempt = 0; ; attempt++) {
      const ctx = context();
      if (ctx.state === "running") return ctx;
      await within(ctx.resume(), 2_000, "the audio device").catch(() => {});
      if ((ctx.state as AudioContextState) === "running") return ctx;
      void ctx.close().catch(() => {});
      if (audioCtx.current === ctx) {
        audioCtx.current = null;
        analyser.current = null;
      }
      if (attempt) throw new Error("the audio device would not start");
    }
  }

  // A context binds its output device when it is made, and Chrome can keep rendering to one
  // that has since gone — a dock's speakers after the unplug — so an answer plays into nothing.
  // Any change in the device set throws the context away; the next hold or answer builds one
  // on whatever the system now calls its output. A busy context waits for idle, because the
  // analyser and the nodes feeding it are its own.
  const staleCtx = useRef(false);
  const dropContext = useCallback(() => {
    if (phaseRef.current !== "idle") {
      staleCtx.current = true;
      return;
    }
    staleCtx.current = false;
    void audioCtx.current?.close();
    audioCtx.current = null;
    analyser.current = null;
  }, []);
  useEffect(() => {
    const devices = navigator.mediaDevices;
    if (!devices) return;
    devices.addEventListener("devicechange", dropContext);
    return () => devices.removeEventListener("devicechange", dropContext);
  }, [dropContext]);
  useEffect(() => {
    if (phase === "idle" && staleCtx.current) dropContext();
  }, [phase, dropContext]);

  /**
   * The popover is in a portal, so moving the pointer towards it leaves the icon's element and
   * would close the thing you are reaching for. A short grace period covers the gap between the
   * two, and the popover holds it open once the pointer is inside. Clicking the icon pins it,
   * for reading a long list without keeping the mouse still at all.
   */
  const keepVocab = useCallback(() => {
    if (vocabTimer.current) clearTimeout(vocabTimer.current);
    vocabTimer.current = null;
  }, []);

  const openVocab = useCallback(
    (open: boolean) => {
      keepVocab();
      if (open) {
        setAnchor(vocabButton.current?.getBoundingClientRect() ?? null);
        setShowVocab(true);
        return;
      }
      if (pinned) return;
      vocabTimer.current = setTimeout(() => setShowVocab(false), 160);
    },
    [keepVocab, pinned],
  );

  const toggleVocabPin = useCallback(() => {
    keepVocab();
    setAnchor(vocabButton.current?.getBoundingClientRect() ?? null);
    setPinned(!pinned);
    setShowVocab(!pinned);
  }, [keepVocab, pinned]);

  // Escape closes a pinned list, and an unmount must not leave a timer behind.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setPinned(false);
      setShowVocab(false);
    };
    addEventListener("keydown", onKey);
    return () => {
      removeEventListener("keydown", onKey);
      if (vocabTimer.current) clearTimeout(vocabTimer.current);
    };
  }, []);

  const setMode = useCallback((m: Mode) => {
    modeRef.current = m;
    setModeState(m);
  }, []);

  // One analyser, repointed at whatever is currently making sound.
  const listenTo = useCallback((node: AudioNode | null) => {
    const ctx = context();
    analyser.current ??= ctx.createAnalyser();
    analyser.current.fftSize = 1024;
    try {
      analyser.current.disconnect();
    } catch {
      // not connected yet
    }
    if (node) node.connect(analyser.current);
  }, []);

  // The waveform: a small box of its own beside "voice" in the strip, not behind the strip's
  // text, where a line through the gauges read as strikethrough.
  const audible = phase === "recording" || phase === "streaming" || phase === "speaking";
  useEffect(() => {
    let raf = 0;
    // Resolved once per phase (and again when the theme moves) rather than every frame:
    // getComputedStyle at 60fps is a layout read nobody needs.
    let stroke = strokeFor(phase);
    const offTheme = onTheme(() => (stroke = strokeFor(phase)));
    const draw = () => {
      const el = canvas.current;
      const a = analyser.current;
      if (!el) return;
      const ctx2d = el.getContext("2d");
      if (!ctx2d) return;
      const { width, height } = el.getBoundingClientRect();
      if (el.width !== width * devicePixelRatio || el.height !== height * devicePixelRatio) {
        el.width = width * devicePixelRatio;
        el.height = height * devicePixelRatio;
      }
      ctx2d.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
      ctx2d.clearRect(0, 0, width, height);
      const mid = height / 2;
      ctx2d.strokeStyle = stroke;
      ctx2d.lineWidth = 1.2;
      ctx2d.beginPath();
      // Silent: one flat line, drawn once. Frames run only while there is sound.
      if (!audible || !a) {
        ctx2d.moveTo(0, mid);
        ctx2d.lineTo(width, mid);
      } else {
        raf = requestAnimationFrame(draw);
        const buf = new Uint8Array(a.fftSize);
        a.getByteTimeDomainData(buf);
        for (let i = 0; i < buf.length; i++) {
          const x = (i / (buf.length - 1)) * width;
          const y = mid + ((buf[i]! - 128) / 128) * mid * 0.9;
          i ? ctx2d.lineTo(x, y) : ctx2d.moveTo(x, y);
        }
      }
      ctx2d.stroke();
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      offTheme();
    };
    // `ready`: the canvas mounts only once the status is known, after the first idle draw.
  }, [phase, audible, ready]);

  /** The live capture stream, kept warm between holds. Tracks are off unless a hold is open. */
  const streamOf = useCallback(async (): Promise<MediaStream> => {
    if (warmTimer.current) {
      clearTimeout(warmTimer.current);
      warmTimer.current = null;
    }
    const existing = stream.current;
    // A muted track is one its device has stopped feeding (taken by another app, asleep): it
    // would record silence for as long as it stays warm, so it is replaced rather than reused.
    if (existing?.active && !existing.getAudioTracks().some((t) => t.muted)) {
      for (const t of existing.getTracks()) t.enabled = true;
      return existing;
    }
    for (const t of existing?.getTracks() ?? []) t.stop();
    stream.current = null;
    const fresh = await openMic(false);
    stream.current = fresh;
    setWarm(true);
    return fresh;
  }, []);

  /** End a hold's use of the device: capture off, release scheduled. Every path that opened the
   * microphone has to come through here, including the ones that never started a recorder. */
  const idleMic = useCallback((mic: MediaStream) => {
    for (const t of mic.getTracks()) t.enabled = false;
    if (warmTimer.current) clearTimeout(warmTimer.current);
    warmTimer.current = setTimeout(() => release(), WARM_MS);
  }, []);

  const release = useCallback(() => {
    if (warmTimer.current) clearTimeout(warmTimer.current);
    warmTimer.current = null;
    for (const t of stream.current?.getTracks() ?? []) t.stop();
    stream.current = null;
    setWarm(false);
  }, []);

  // A closed panel must not leave a device open behind it — nor deliver what it was holding.
  // Ending the tracks ends the recorder, whose onstop would otherwise run after unmount and type
  // half a second of audio into whatever session was active.
  useEffect(
    () => () => {
      discard.current = true;
      unmounted.current = true;
      const run = live.current;
      live.current = null;
      if (run) {
        clearInterval(run.idle);
        if (run.talk) endTalk(run.talk);
        run.node.port.onmessage = null;
        run.src.disconnect();
      }
      if (stopTimer.current) clearTimeout(stopTimer.current);
      if (skippedTimer.current) clearTimeout(skippedTimer.current);
      const rec = recorder.current;
      recorder.current = null;
      if (rec && rec.state !== "inactive") rec.stop();
      release();
    },
    [release],
  );

  const start = useCallback(
    async (m: Mode) => {
      if (phase !== "idle" || !ready?.ready) return;
      setError(null);
      setReply(null);
      setMode(m);
      held.current = true;
      // Set before the await: opening a device is not instant, and the one thing worse than a
      // slow microphone is a slow microphone that looks ready.
      setPhase("arming");
      try {
        // http:// on a tailnet address is not a secure context, so the browser does not define
        // mediaDevices at all and the call below would be a bare TypeError. The phone listener
        // is plain HTTP, so this is the message anyone reaching the panel from a phone gets.
        if (!navigator.mediaDevices?.getUserMedia) {
          setError(isSecureContext ? "this browser has no microphone API" : "the microphone needs a secure origin — Henry is on plain http here");
          setPhase("idle");
          return;
        }
        const mic = await streamOf();
        // Released during the handshake. A tap of the dictation key latches it on; anything else
        // leaves the device open by now, so it has to be quieted and scheduled for release exactly
        // as a finished hold would be — otherwise a mistimed tap leaves the microphone live for
        // the life of the panel.
        if (!held.current) {
          if (latch.current) return void beginStream(mic);
          idleMic(mic);
          setPhase("idle");
          return;
        }
        listenTo(context().createMediaStreamSource(mic));
        const rec = new MediaRecorder(mic);
        chunks.current = [];
        rec.ondataavailable = (e) => e.data.size && chunks.current.push(e.data);
        rec.onstop = () => {
          listenTo(null);
          if (latch.current) return void beginStream(mic);
          idleMic(mic);
          if (discard.current) return;
          // Read now, not from the closure: shift may have joined the hold after it started.
          void deliver(new Blob(chunks.current, { type: rec.mimeType }), modeRef.current, getState().activeSessionId);
        };
        recorder.current = rec;
        discard.current = false;
        rec.start();
        setPhase("recording");
        stopTimer.current = setTimeout(() => stop(), MAX_MS);
      } catch (e) {
        latch.current = false;
        // Same reason: the throw may have come from MediaRecorder, after the device was opened.
        if (stream.current) idleMic(stream.current);
        setError(e instanceof Error ? e.message : "microphone unavailable");
        setPhase("idle");
      }
      // eslint-disable-next-line react-hooks/exhaustive-deps
    },
    [phase, ready, listenTo, streamOf, release, setMode],
  );

  const stop = useCallback(() => {
    held.current = false;
    if (stopTimer.current) clearTimeout(stopTimer.current);
    stopTimer.current = null;
    const rec = recorder.current;
    recorder.current = null;
    if (rec && rec.state !== "inactive") rec.stop();
  }, []);

  /** End the hold and throw the clip away: the key was part of something else. */
  const cancel = useCallback(() => {
    discard.current = true;
    stop();
    setPhase("idle");
  }, [stop]);

  // The last resort. A phase that outlives its limit is a hang nothing above caught, and the
  // strip used to stay in it, deaf to keys and buttons, until the app was restarted. Everything
  // is let go — recorder, microphone, context — and the message says where it was stuck.
  useEffect(() => {
    const limit = PHASE_LIMIT_MS[phase];
    if (!limit) return;
    const timer = setTimeout(() => {
      if (phaseRef.current !== phase) return;
      console.warn(`[voice] stuck in "${phase}" for ${limit / 1000}s; resetting`);
      held.current = false;
      latch.current = false;
      discard.current = true;
      stop();
      stopStream();
      release();
      staleCtx.current = true;
      setError(`voice was stuck ${phase === "arming" ? "opening the microphone" : phase} and has been reset`);
      setPhase("idle");
    }, limit);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [phase]);

  /**
   * Continuous dictation on an open microphone: raw audio through a worklet into the segmenter,
   * which cuts a clip at each pause; each clip is transcribed and typed in while you keep
   * talking. Typed, never sent, as with a hold.
   */
  async function beginStream(mic: MediaStream, withSession?: { sessionId: string; title: string }) {
    latch.current = false;
    if (unmounted.current) return;
    try {
      const ctx = await liveContext();
      for (const t of mic.getTracks()) t.enabled = true;
      const src = ctx.createMediaStreamSource(mic);
      const name = mic.getAudioTracks()[0]?.label || "microphone";
      const by = new Nearness(levels()[name]);
      near.current = { mic: name, by };
      takeSkipped();
      const said: Said = { text: "", held: "" };
      const talk: Talk | undefined = withSession && { ...withSession, voiceAt: Date.now(), sending: false, holdUntil: 0, sendNow: false, queue: [], draining: false, speaking: false, playing: null, turn: null, cut: new Set(), deafUntil: 0, loudMs: 0, kept: [], tick: null };
      const seg = new Segmenter(ctx.sampleRate, (clip) => queueClip(clip, ctx.sampleRate, said, talk), () => by.floor);
      const node = await tapNode(ctx, (block) => {
        if (live.current) live.current.blockAt = Date.now();
        if (!talk) return seg.push(block);
        const now = Date.now();
        // Push to talk: the key is the ear. Nothing else in the room is heard, and nothing in it
        // can cut a reply off; the key does that.
        if (pttRef.current) {
          if (!talkHeld.current) return;
          talk.voiceAt = now;
          return seg.push(block);
        }
        if (!talk.speaking && now >= talk.deafUntil) {
          talk.kept.length = 0;
          if (voiced(block, by.floor)) talk.voiceAt = now;
          return seg.push(block);
        }
        // A reply is playing: the ear is closed, and only you talking over it opens it again.
        const ms = (block.length / ctx.sampleRate) * 1000;
        talk.kept.push(block);
        while (talk.kept.length * ms > BARGE_KEEP_MS) talk.kept.shift();
        if (!talk.speaking) return;
        talk.loudMs = voiced(block, by.barge) ? talk.loudMs + ms : 0;
        if (talk.loudMs < BARGE_MS) return;
        hush(talk);
        talk.voiceAt = now;
        for (const b of talk.kept.splice(0)) seg.push(b);
      });
      if (talk) {
        talk.tick = setInterval(() => {
          if (live.current?.talk !== talk) return;
          const s = getState().sessions.find((x) => x.id === talk.sessionId);
          if (s?.status !== "running") return stopStream(`${talk.title} has ended, and talk mode with it`);
          if (talk.sending || talk.speaking || talkHeld.current || pendingRef.current || Date.now() < talk.holdUntil) return;
          if (!said.text.trim()) return void (talk.sendNow = false);
          if (talk.sendNow || Date.now() - talk.voiceAt >= TURN_PAUSE_MS) void sendTurn(talk, said);
        }, 200);
        setTalking(withSession!);
      }
      src.connect(node);
      listenTo(src);
      live.current = {
        mic,
        src,
        node,
        seg,
        said,
        talk,
        heardAt: Date.now(),
        blockAt: Date.now(),
        idle: setInterval(() => {
          const run = live.current;
          if (!run) return;
          if (Date.now() - run.heardAt > IDLE_OFF_MS) return stopStream("stopped after ten quiet minutes");
          // The worklet sends a block every ~40 ms, silence or not. None for seconds means the
          // context stopped rendering under us: listening to nothing would look like listening.
          if (Date.now() - run.blockAt > NO_AUDIO_MS) {
            staleCtx.current = true;
            stopStream("no sound was reaching dictation; the audio device has been reset, so try again");
          }
        }, 1_000),
      };
      setError(null);
      setPhase("streaming");
    } catch (e) {
      idleMic(mic);
      setTalking(null);
      fail(e instanceof Error ? e.message : "microphone unavailable");
    }
  }

  /** The button's way in: no key to tap, so open the device and go straight to listening. */
  async function startStream(withSession?: { sessionId: string; title: string }) {
    if (phaseRef.current !== "idle" || !ready?.ready) return;
    if (!navigator.mediaDevices?.getUserMedia) return fail("this browser has no microphone API");
    setError(null);
    setReply(null);
    setPhase("arming");
    try {
      await beginStream(await streamOf(), withSession);
    } catch (e) {
      fail(e instanceof Error ? e.message : "microphone unavailable");
    }
  }

  /** Talk mode with the session in view. Turning it on is what lets a pause send your words
   * there, so it is bound to that session and does not follow you to another. */
  function startTalk() {
    const s = getState().sessions.find((x) => x.id === getState().activeSessionId);
    if (!s || s.status !== "running") return fail("no running session in view to talk with");
    if (s.peer) return fail(`talk mode works with this machine's sessions; ${s.title} is on ${s.peer}`);
    if (!isClaudeSession(s) || !s.claudeActive) return fail("talk mode needs a session with Claude running in it");
    talkMode(true);
    void startStream({ sessionId: s.id, title: s.title });
  }

  /** Your turn is over: the daemon reads the whole of it once, types it into the session, marks
   * the turn as spoken and presses Enter. A send that is refused keeps the words here, ahead of
   * whatever you say next, and is tried again. */
  async function sendTurn(talk: Talk, said: Said) {
    talk.sending = true;
    talk.sendNow = false;
    const text = said.text + said.held;
    said.text = "";
    said.held = "";
    showDraft(said, talk.title, text);
    // Anything still to come of the last reply answers a question you have moved on from.
    hush(talk);
    let failed: string | undefined;
    try {
      const res = await fetch("/api/voice/talk", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: talk.sessionId, text, type: true }) });
      if (!res.ok) failed = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `could not send (${res.status})`;
    } catch (e) {
      failed = e instanceof Error ? e.message : String(e);
    }
    if (failed) {
      setError(failed);
      const { body, stop } = splitStop(text);
      if (said.text) said.text = `${text} ${said.text}`;
      else [said.text, said.held] = [body, stop];
      talk.holdUntil = Date.now() + RESEND_MS;
    }
    talk.sending = false;
    if (live.current?.talk === talk) showDraft(said, talk.title);
    // Talk ended while this was on its way: what is left goes where stopping puts words.
    else {
      const h = hand(talk.sessionId);
      void commit(said, talk.sessionId, false, h).finally(() => drop(h));
    }
  }

  /**
   * What was heard and never sent, when listening stops: read once as a whole, then typed into
   * the session, unsent. The Enter is yours, and one pressed while this was still on its way
   * follows the words in.
   */
  async function commit(said: Said, target: string | null | undefined, focus: boolean, h: Handoff) {
    const raw = said.text + said.held;
    said.text = "";
    said.held = "";
    if (!raw.trim()) {
      setDraft(null);
      // Nothing was heard after all: the Enter is still an Enter.
      if (h.enter && target) send({ type: "pty:input", sessionId: target, data: "\r" });
      return;
    }
    if (!target) {
      setDraft(null);
      return setError(`no session in view to type into. You said: ${raw}`);
    }
    setDraft({ to: titleOf(target), text: "", going: raw, send: h.enter });
    let text = raw;
    try {
      const res = await fetch("/api/voice/tidy", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: target, text: raw }) });
      if (res.ok) text = ((await res.json()) as { text?: string }).text || raw;
    } catch {
      // as it was heard
    }
    if (unmounted.current) return;
    send({ type: "pty:input", sessionId: target, data: h.enter ? text : `${text} ` });
    if (h.enter) pressEnter(target);
    setDraft(null);
    if (focus) requestAnimationFrame(() => focusTerminal(target));
  }

  /** Throw away what has been heard and not sent. */
  function discardDraft() {
    const said = live.current?.said;
    if (said) said.text = said.held = "";
    setDraft(null);
  }

  /**
   * Enter while words are still being heard, transcribed or tidied means "send this when it is
   * ready": dictation stops and the Enter follows the words in, and talk mode sends the turn
   * without waiting for a pause. True when the key was taken. It is taken only in the session the
   * words are for: with nothing of yours in hand for the session in view it is an ordinary
   * Enter, in a field of Henry's own it is that field's, and a session asking a question of its
   * own gets it as the answer.
   */
  function enterSends(at: EventTarget | null): boolean {
    const el = at instanceof Element ? at : null;
    if (el?.closest("input, textarea, select, [contenteditable]") && !el.closest(".xterm")) return false;
    const active = getState().activeSessionId;
    if (!active || getState().sessions.find((s) => s.id === active)?.activity === "needsInput") return false;
    const run = live.current;
    if (run && (run.said.text || pendingRef.current || run.seg.holds)) {
      if (!run.talk) {
        stopStream(undefined, true);
        return true;
      }
      // A refused send is waiting out its retry: this Enter is for whatever refused it.
      if (run.talk.sessionId === active && Date.now() >= run.talk.holdUntil) {
        hush(run.talk);
        run.seg.flush();
        run.talk.sendNow = true;
        return true;
      }
    }
    const h = [...handoffs.current].reverse().find((x) => x.target === active);
    if (!h) return false;
    h.enter = true;
    setDraft((d) => d && { ...d, send: true });
    return true;
  }

  /** Stop the reply being read out, and whatever of it has yet to arrive. The ear opens at once,
   * with no wait for the room to go quiet: this is you talking, and the next word is yours. */
  function hush(talk: Talk) {
    if (talk.turn) talk.cut.add(talk.turn);
    talk.queue.length = 0;
    if (talk.speaking) {
      talk.speaking = false;
      setReplying(false);
    }
    try {
      talk.playing?.stop();
    } catch {
      // not started yet
    }
  }

  /** Tells the daemon talk mode is on or off here, so it holds a voice loaded only meanwhile. */
  const talkMode = (on: boolean) => void fetch("/api/voice/talk/mode", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ on }) }).catch(() => {});

  function endTalk(talk: Talk) {
    talkMode(false);
    if (talk.tick) clearInterval(talk.tick);
    talk.tick = null;
    hush(talk);
    talkHeld.current = false;
    setHolding(false);
    setReplying(false);
    setTalking(null);
  }

  /** The pieces of a reply, played in order as they arrive. A piece without audio is shown. */
  async function drain(talk: Talk) {
    if (talk.draining) return;
    talk.draining = true;
    try {
      while (talk.queue.length && live.current?.talk === talk) {
        const say = talk.queue.shift()!;
        if (talk.cut.has(say.turn)) continue;
        talk.turn = say.turn;
        if (!say.audio) {
          if (say.text) setReply(say.text);
          continue;
        }
        const ctx = await liveContext();
        const bytes = Uint8Array.from(atob(say.audio), (c) => c.charCodeAt(0));
        const buffer = await ctx.decodeAudioData(bytes.buffer as ArrayBuffer);
        if (live.current?.talk !== talk || talk.cut.has(say.turn)) continue;
        const src = ctx.createBufferSource();
        src.buffer = buffer;
        // Straight to the speakers: the waveform stays on the microphone, which is still open.
        src.connect(ctx.destination);
        talk.playing = src;
        if (!talk.speaking) {
          talk.speaking = true;
          talk.loudMs = 0;
          setReplying(true);
        }
        live.current.heardAt = Date.now();
        await new Promise<void>((done) => {
          const late = setTimeout(done, buffer.duration * 1000 + 3_000);
          src.onended = () => (clearTimeout(late), done());
          src.start();
        });
        talk.playing = null;
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      talk.draining = false;
      talk.playing = null;
      if (talk.speaking) {
        talk.speaking = false;
        talk.deafUntil = Date.now() + ECHO_TAIL_MS;
        talk.voiceAt = Date.now();
        setReplying(false);
      }
    }
  }

  useEffect(
    () =>
      subscribeTalk((say) => {
        const talk = live.current?.talk;
        if (!talk || say.sessionId !== talk.sessionId || talk.cut.has(say.turn)) return;
        talk.queue.push(say);
        void drain(talk);
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  /** Stop listening. What was said since the last pause is still transcribed, and everything
   * heard and not sent is tidied and typed into the session: the one talk mode is with, or the
   * one in view. Stopping by hand hands that session the keyboard, so Enter sends what was said;
   * the idle timeout (`note`) moves nothing, since you may be anywhere by then. */
  function stopStream(note?: string, enter = false) {
    const run = live.current;
    live.current = null;
    if (!run) return;
    clearInterval(run.idle);
    if (run.talk) endTalk(run.talk);
    run.seg.flush();
    const target = run.talk ? run.talk.sessionId : getState().activeSessionId;
    // After the last clip lands. A turn on its way to the session carries its own words.
    const h = hand(target, enter);
    chain.current = chain.current.then(() => (run.talk?.sending ? undefined : commit(run.said, target, !note, h))).finally(() => drop(h));
    run.node.port.onmessage = null;
    run.src.disconnect();
    run.node.disconnect();
    listenTo(null);
    // Let go at once, device and context both, not kept warm as after a hold: an open capture
    // keeps the system in call audio (other sound ducked, a headset in its low-quality mode).
    for (const t of run.mic.getTracks()) t.stop();
    release();
    staleCtx.current = true;
    if (note) setError(note);
    else {
      const target = getState().activeSessionId;
      if (target) requestAnimationFrame(() => focusTerminal(target));
    }
    setPhase("idle");
  }

  /** One clip into the queue. The session (the one in view, outside talk mode) only biases the
   * ear: the words join `said`, in the overlay, and the daemon hears the clip as the rest of it.
   * One far below your usual level is somebody else's and is skipped, unless it is surely yours:
   * said with the push-to-talk key down, or asked back (`yours`). */
  function queueClip(clip: Float32Array, rate: number, said: Said, talk?: Talk, yours = false) {
    const target = talk ? talk.sessionId : getState().activeSessionId;
    const { by } = near.current;
    const loud = loudness(clip, rate);
    if (!yours && !(talk && pttRef.current) && !by.near(loud)) return skip({ clip, rate, loud, said, talk, target });
    if (live.current) live.current.heardAt = Date.now();
    bump(1);
    chain.current = chain.current.then(async () => {
      let wav: ArrayBuffer | undefined;
      try {
        wav = await pcmToWav16k(lifted(clip, rate), rate);
        const text = await hear(wav, target ?? undefined, said.text);
        if (!text || unmounted.current) return;
        // Only what had words in it says how loud you are; one asked back has already counted.
        if (!yours) {
          by.learn(loud);
          saveLevel();
        }
        const { body, stop } = splitStop(text);
        const joint = said.text ? (carriesOn(body) ? " " : `${said.held} `) : "";
        said.text = `${said.text}${joint}${body}`;
        said.held = stop;
        // Still listening: shown. Stopped meanwhile: the stop is waiting behind this to type it.
        if (live.current?.said === said) setDraft((d) => ({ to: talk ? talk.title : titleOf(getState().activeSessionId), text: said.text + said.held, going: d?.going }));
      } catch (e) {
        if (wav && target) keep(wav, target);
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        bump(-1);
      }
    });
  }

  function saveLevel() {
    const { mic, by } = near.current;
    try {
      localStorage.setItem(LEVELS_KEY, JSON.stringify({ ...levels(), [mic]: by }));
    } catch {
      // private mode
    }
  }

  function skip(clip: Skipped) {
    skipped.current = [...skipped.current, clip].slice(-SKIPPED_MAX);
    setSkippedCount(skipped.current.length);
    if (skippedTimer.current) clearTimeout(skippedTimer.current);
    skippedTimer.current = setTimeout(takeSkipped, SKIPPED_MS);
  }

  function takeSkipped(): Skipped[] {
    const clips = skipped.current;
    skipped.current = [];
    setSkippedCount(0);
    if (skippedTimer.current) clearTimeout(skippedTimer.current);
    skippedTimer.current = null;
    return clips;
  }

  /** The skipped clips were you: they go where they would have gone, and the bar comes down so
   * the next one as quiet is heard. Typed in, unsent, when listening has stopped since. */
  async function keepSkipped() {
    const clips = takeSkipped();
    if (!clips.length) return;
    near.current.by.loosen(Math.max(...clips.map((c) => c.loud)));
    saveLevel();
    const late = clips.filter((c) => live.current?.said !== c.said);
    for (const c of clips) if (!late.includes(c)) queueClip(c.clip, c.rate, c.said, c.talk, true);
    for (const c of late) if (c.target) keep(await pcmToWav16k(lifted(c.clip, c.rate), c.rate), c.target);
    if (late.length) retryKept();
  }

  async function deliver(blob: Blob, m: Mode, target: string | null) {
    setPhase("thinking");
    const h = m === "dictate" ? hand(target) : null;
    try {
      const wav = await toWav16k(await blob.arrayBuffer(), context(), true);
      if (h) return await dictate(wav, target, h);

      const question = await hear(wav, target ?? undefined);
      if (!question) return fail("nothing heard");

      const res = await fetch("/api/voice/answer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ text: question }) });
      const body = (await res.json()) as VoiceReply & { error?: string };
      if (!res.ok) throw new Error(body.error ?? `answer failed (${res.status})`);
      // Spoken when there is audio; written only when there is not, or it would be lost.
      if (!body.audio && body.text) setReply(body.text);
      // Act before speaking: the sentence describes what has already happened.
      if (body.action?.kind === "switch") showSession(body.action.sessionId);
      // Typed, never submitted. A relayed message still needs a person to send it, which is what
      // keeps Henry out of the loop between you and an agent.
      if (body.action?.kind === "type" && body.action.text) typeInto(body.action.sessionId, body.action.text);
      // The session starts now; its first prompt lands once Claude is up, while Henry speaks.
      if (body.action?.kind === "open") void open(body.action.cwd, body.action.peer, body.action.text);
      if (body.audio) await play(body.audio);
      else setPhase("idle");
    } catch (e) {
      fail(e instanceof Error ? e.message : String(e));
    } finally {
      if (h) drop(h);
    }
  }

  /**
   * Typed into the active session, not sent. Whisper mishears names, and the difference between
   * reviewing a line and having it land in an agent's prompt is the difference between a typo
   * and a wrong instruction already being acted on. Press Enter yourself.
   */
  async function dictate(wav: ArrayBuffer, sessionId: string | null, h: Handoff) {
    // Captured when the hold ended, not now: whisper takes about a second, and switching tabs
    // while it runs would otherwise land the words in the session you moved to.
    if (!sessionId) return fail("no active session to type into");
    let text: string;
    try {
      text = await hear(wav, sessionId);
    } catch (e) {
      keep(wav, sessionId);
      throw e;
    }
    if (!text) {
      // The Enter pressed for it is still an Enter.
      if (h.enter) send({ type: "pty:input", sessionId, data: "\r" });
      return fail("nothing heard");
    }
    // Trailing space: two holds in a row are one sentence continuing, and without it the second
    // one arrives welded to the first ("...three.Wow, it's").
    typeInto(sessionId, h.enter ? text : text + " ");
    if (h.enter) pressEnter(sessionId);
    setPhase("idle");
  }

  /** A clip through whisper. `sessionId` biases the decode toward that session's own vocabulary. */
  const hear = transcribeWav;

  function keep(wav: ArrayBuffer, target: string) {
    kept.current.push({ wav, target });
    setKeptCount(kept.current.length);
  }

  /** The kept clips again, in the order they were said, each typed into the session it was
   * meant for. One that fails again is kept again. */
  function retryKept() {
    const clips = kept.current;
    kept.current = [];
    setKeptCount(0);
    setError(null);
    for (const { wav, target } of clips) {
      bump(1);
      chain.current = chain.current.then(async () => {
        try {
          const text = await hear(wav, target);
          if (text && !unmounted.current) send({ type: "pty:input", sessionId: target, data: text + " " });
        } catch (e) {
          keep(wav, target);
          setError(e instanceof Error ? e.message : String(e));
        } finally {
          bump(-1);
        }
      });
    }
  }

  /**
   * Put words in a session's prompt and hand it the keyboard. Never submitted — the Enter is the
   * user's, which is what keeps dictated and relayed text something a person sent.
   *
   * `showSession` only brings a tab forward, and when it is already the active tab that changes
   * nothing, so focus is taken explicitly rather than inferred from the tab moving.
   */
  function typeInto(sessionId: string, data: string) {
    send({ type: "pty:input", sessionId, data });
    showSession(sessionId);
    requestAnimationFrame(() => focusTerminal(sessionId));
  }

  /**
   * A session Henry was asked to open, with its first prompt typed in and left unsent. The
   * words wait for Claude's first hook: typed before its prompt exists they land in whatever
   * reads the terminal first. Hooks that never arrive would wait forever, so after a while the
   * text goes in anyway — a Claude that is up by then takes it, and one that is not was never
   * going to.
   */
  async function open(cwd: string, peer: string | undefined, text: string | undefined) {
    const session = await Promise.race([createSession(cwd, undefined, "claude", peer), new Promise<undefined>((r) => setTimeout(() => r(undefined), 10_000))]);
    if (!session) return setError(`could not open a session in ${cwd}${peer ? ` on ${peer}` : ""}`);
    if (!text) return;
    await whenSession(session.id, (s) => !!s.claudeActive, 20_000);
    // Give the input box a beat to appear after the hook — the hook fires as Claude boots.
    await new Promise((r) => setTimeout(r, 800));
    if (getState().sessions.find((s) => s.id === session.id)?.status === "running") typeInto(session.id, text);
  }

  function fail(message: string) {
    setError(message);
    setPhase("idle");
  }

  /**
   * Decoded whole, then played from a buffer — not streamed through an <audio> element.
   *
   * An element starts as soon as it has *some* data, which is before `resume()` has settled the
   * context and before the analyser is carrying the signal to the destination, so the first
   * word or two went out through a graph that was not connected yet. A buffer source cannot
   * start early: everything is decoded and wired before `start()` is called.
   */
  async function play(base64: string) {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    try {
      const ctx = await liveContext();
      const buffer = await ctx.decodeAudioData(bytes.buffer.slice(0) as ArrayBuffer);
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      listenTo(src);
      analyser.current?.connect(ctx.destination);
      setPhase("speaking");
      // `ended` never comes from a context that stopped rendering; the length of the clip does.
      await new Promise<void>((done) => {
        const late = setTimeout(done, buffer.duration * 1000 + 3_000);
        src.onended = () => (clearTimeout(late), done());
        src.start();
      });
    } finally {
      listenTo(null);
      setPhase("idle");
    }
  }

  // Both holds are global and on the capture phase: the point is to speak while a terminal has
  // focus, which means seeing the key before xterm does.
  //
  // Dictation is a *bare right option*, held. A key that types nothing cannot be stolen from
  // anything that types — no chord to collide with an OS or 1Password binding, and plain space
  // stays Claude Code's. Option+letter still works, because this never calls preventDefault and
  // cancels the moment a second key joins the hold. Repeat events fire while held; ignore them.
  //
  // The one exception to "never preventDefault" is the bare Alt itself on Windows: a press and
  // release with nothing in between is how Chrome and Edge focus the browser menu, so every
  // dictation would end with the keyboard taken from the terminal and handed to the toolbar.
  // Cancelling the default on the events the hold consumes stops that; an Alt+letter chord is a
  // different keydown, with its default untouched.
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      // Before the terminal sees it, or the Enter would arrive ahead of the words it is for. A
      // held key's repeats are swallowed with it.
      if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && !e.isComposing && (e.repeat ? enterDown.current : (enterDown.current = enterSends(e.target)))) {
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (e.repeat) return;
      // ctrlKey rules out AltGr, which Windows synthesizes as ControlLeft+AltRight — otherwise
      // every accented character on an EU layout opens the microphone.
      if (e.code === "AltRight" && !e.ctrlKey && phaseRef.current === "idle") {
        if (!isMac) e.preventDefault();
        pressedAt.current = performance.now();
        void start(e.shiftKey ? "ask" : "dictate");
        return;
      }
      // While dictation is latched on, the same key turns it off; nothing else touches it.
      if (e.code === "AltRight" && !e.ctrlKey && phaseRef.current === "streaming") {
        if (!isMac) e.preventDefault();
        const talk = live.current?.talk;
        // In talk mode the key first of all shuts the reply up. Held, with push to talk on, it
        // is also the ear; otherwise a press over a reply stops the reply and talk mode goes on.
        if (talk && pttRef.current) {
          hush(talk);
          talk.deafUntil = 0;
          talkHeld.current = true;
          setHolding(true);
          return;
        }
        swallowUp.current = true;
        if (talk && (talk.speaking || talk.queue.length)) return hush(talk);
        // Any render's stopStream will do: it reads only refs.
        stopStream();
        return;
      }
      if (phaseRef.current !== "recording" && phaseRef.current !== "arming") return;
      // Shift joining a hold already in progress aims it at Henry instead. Deciding on the way
      // up rather than the way down is what makes the order you press the two keys irrelevant.
      if (isShift(e.code)) {
        setMode("ask");
        return;
      }
      // Any key that actually types is someone writing ø, not talking: drop the clip and let
      // the character through untouched. Modifiers are not that, and must not cancel.
      if (!MODIFIERS.has(e.code)) cancel();
    };
    const up = (e: KeyboardEvent) => {
      if (e.key === "Enter") enterDown.current = false;
      if (e.code === "AltRight" && talkHeld.current) {
        if (!isMac) e.preventDefault();
        return releaseTalk();
      }
      if (e.code === "AltRight" && swallowUp.current) {
        swallowUp.current = false;
        if (!isMac) e.preventDefault();
        return;
      }
      // "arming" counts: a release during the mic handshake must still end the hold.
      if (phaseRef.current !== "recording" && phaseRef.current !== "arming") return;
      // The hold is the option key, whichever destination it ended up pointing at.
      if (e.code !== "AltRight") return;
      if (!isMac) e.preventDefault();
      // A tap is too short to have said anything: it means "keep listening", and the clip it
      // started is dropped on the way into continuous dictation.
      if (modeRef.current === "dictate" && performance.now() - pressedAt.current < TAP_MS) {
        latch.current = true;
        discard.current = true;
      }
      stop();
    };
    // A hold that survives the window losing focus would leave the microphone open.
    const blur = () => {
      releaseTalk();
      if (phaseRef.current === "recording" || phaseRef.current === "arming") cancel();
    };
    addEventListener("keydown", down, true);
    addEventListener("keyup", up, true);
    addEventListener("blur", blur);
    return () => {
      removeEventListener("keydown", down, true);
      removeEventListener("keyup", up, true);
      removeEventListener("blur", blur);
    };
  }, [start, stop, cancel, setMode]);

  const label =
    phase === "arming"
      ? "opening mic…"
      : phase === "recording"
        ? mode === "dictate"
          ? "listening → session"
          : "listening → Henry"
        : phase === "thinking"
          ? "thinking…"
          : phase === "speaking"
            ? "speaking"
            : phase === "streaming"
              ? `${!talking ? "dictating" : replying ? "speaking" : talkSession?.activity === "working" ? `${talking.title} is working` : ptt && !holding ? `muted · hold ${DICTATE_KEY} to talk` : `talking → ${talking.title}`}${pending ? " · transcribing…" : ""}`
              : "voice";
  const hot = phase === "recording" || phase === "streaming";
  const message = error ?? reply;

  // Lives in the status strip (StatusBar), which is always mounted: the keys work with no pane
  // open.
  return (
    <>
      {ready && !ready.ready ? (
        <span className="sb-item" title={ready.reason}>voice off</span>
      ) : (
        <>
          <canvas ref={canvas} className="sb-wave" style={{ opacity: audible ? 1 : 0.4 }} />
          <button
            className="sb-item"
            onPointerDown={() => (phase !== "streaming" ? void start("ask") : replying && live.current?.talk ? hush(live.current.talk) : stopStream())}
            onPointerUp={stop}
            onPointerLeave={() => phase === "recording" && stop()}
            disabled={!ready?.ready || phase === "thinking" || phase === "speaking"}
            title={`hold here or ${ASK_KEY} to ask Henry; ${DICTATE_KEY} types into the session instead: hold for one thought, tap to keep listening${warm ? " (mic open and ready)" : ""}`}
            style={{ color: hot ? "var(--warn)" : phase === "idle" ? undefined : "var(--fg)", fontWeight: hot ? 600 : undefined }}
          >
            <span style={{ color: warm || hot ? "var(--warn)" : undefined }}>●</span>
            {label}
          </button>
          <button
            className="sb-item"
            onClick={() => (phase === "streaming" ? stopStream() : void startStream())}
            disabled={!ready?.ready || !!talking || (phase !== "idle" && phase !== "streaming")}
            title={phase === "streaming" ? "stop listening: what you said is tidied and typed into the session in view, unsent. Enter stops and sends it" : `keep listening (or tap ${DICTATE_KEY}): what you say collects over the strip, and is tidied and typed into the session in view when you stop`}
            style={{ color: hot && !talking ? "var(--warn)" : undefined }}
          >
            {phase === "streaming" && !talking ? "stop" : "dictate"}
          </button>
          <button
            className="sb-item"
            onClick={() => (talking ? stopStream() : startTalk())}
            disabled={!ready?.ready || (phase !== "idle" && !talking)}
            title={
              talking
                ? `stop talking with ${talking.title}${ptt ? "" : ` (or tap ${DICTATE_KEY} when it is not speaking)`}; words not sent yet are typed into its prompt`
                : `talk with the session in view: a pause sends what you said, and the start of its reply is read back to you. ${DICTATE_KEY} stops a reply`
            }
            style={{ color: talking ? "var(--warn)" : undefined }}
          >
            {talking ? "end talk" : "talk"}
          </button>
          <button
            className="sb-item"
            onClick={() => setPtt(!ptt)}
            disabled={!ready?.ready}
            title={
              ptt
                ? `talk mode is push to talk: you are heard only while you hold ${DICTATE_KEY}, pressing it stops a reply, and letting go sends what you said. Click for an open microphone`
                : `talk mode has an open microphone: a pause sends what you said. Click for push to talk, where you are heard only while you hold ${DICTATE_KEY}`
            }
            style={{ color: talking && ptt ? (holding ? "var(--warn)" : "var(--fg-dim)") : undefined }}
          >
            {ptt ? "push to talk" : "open mic"}
          </button>
          <span onMouseEnter={() => openVocab(true)} onMouseLeave={() => openVocab(false)} style={{ display: "flex", height: "100%" }}>
            <button
              ref={vocabButton}
              className="sb-item"
              aria-label="what it listens for"
              title="what it listens for"
              onClick={toggleVocabPin}
              style={{ color: showVocab || pinned ? "var(--accent)" : undefined }}
            >
              <WordListIcon />
            </button>
            {showVocab && anchor && <Vocabulary anchor={anchor} onEnter={keepVocab} onLeave={() => openVocab(false)} />}
          </span>
        </>
      )}
      {draft &&
        createPortal(
          // Over the strip, not in a session: what you said is here until it is whole.
          <div
            style={{
              position: "fixed",
              left: "50%",
              transform: "translateX(-50%)",
              bottom: 34,
              width: "min(720px, calc(100vw - 48px))",
              maxHeight: "40vh",
              overflowY: "auto",
              zIndex: 60,
              padding: "8px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
              fontSize: 13,
              lineHeight: 1.45,
              display: "flex",
              flexDirection: "column",
              gap: 6,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", gap: 8, fontSize: 11, color: "var(--fg-dim)" }}>
              <span>{draft.going ? (draft.send || talking ? `tidying, then sent to ${draft.to}…` : `tidying, then to ${draft.to}… Enter sends it`) : `heard, for ${draft.to} · Enter sends it`}</span>
              {draft.text && (
                <button onClick={discardDraft} title="throw away what has been heard and not sent" style={{ background: "none", border: "none", color: "var(--fg-dim)", cursor: "pointer", padding: 0, fontSize: 11 }}>
                  discard
                </button>
              )}
            </div>
            {draft.going && <div style={{ color: "var(--fg-dim)" }}>{draft.going}</div>}
            {draft.text && <div>{draft.text}</div>}
          </div>,
          document.body,
        )}
      {skippedCount > 0 && (
        <button
          className="sb-item"
          onClick={() => void keepSkipped()}
          title={`${skippedCount === 1 ? "something was" : `${skippedCount} things were`} said much more quietly than you usually speak, taken for someone else in the room and left out. Click if it was you: it is put back, and quieter speech is heard from now on`}
        >
          skipped {skippedCount} quiet · that was me
        </button>
      )}
      {keptCount > 0 && (
        <button
          className="sb-item"
          onClick={retryKept}
          title={`${keptCount} dictated clip${keptCount === 1 ? "" : "s"} could not be transcribed and ${keptCount === 1 ? "is" : "are"} kept until you retry or reload; click to try again`}
          style={{ color: "var(--warn)", fontWeight: 600 }}
        >
          retry {keptCount === 1 ? "clip" : `${keptCount} clips`}
        </button>
      )}
      {message && (
        <button
          className="sb-item"
          onClick={() => (setError(null), setReply(null))}
          title={`${message}\n(click to dismiss)`}
          style={{ color: error ? "var(--warn)" : "var(--fg)", flex: "0 1 auto", minWidth: 0, maxWidth: "40vw", overflow: "hidden" }}
        >
          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{message}</span>
        </button>
      )}
    </>
  );
}

/**
 * A canvas takes colour strings, not custom properties: `var(--accent)` is not a colour and
 * paints black. Recording is the one state that earns its own colour, because it is the one
 * where you need to know at a glance that the microphone is open.
 */
function WordListIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" aria-hidden="true">
      <path d="M2 3.5h6M2 7h9M2 10.5h5" />
      <circle cx="11.5" cy="3.5" r="1.1" fill="currentColor" stroke="none" />
    </svg>
  );
}

/** The words whisper was primed with, grouped by where they came from. The ear is otherwise a
 * black box: you say a word, it comes back wrong, and nothing tells you whether it was even on
 * the list. Read for the session in view, since that is what the next hold will be biased with. */
/**
 * Kept outside the component so a hover does not refetch what it already knows: the popover
 * mounts and unmounts constantly, and a fresh fetch each time showed "reading…" every pass. The
 * list only moves when the session does, so it is cached against that.
 */
let vocabCache: { key: string; value: VoiceVocabulary } | null = null;

function useVocabulary(sessionId: string | null): VoiceVocabulary | null {
  const key = sessionId ?? "";
  const [vocab, setVocab] = useState<VoiceVocabulary | null>(vocabCache?.key === key ? vocabCache.value : null);

  useEffect(() => {
    if (vocabCache?.key === key) {
      setVocab(vocabCache.value);
      return;
    }
    const url = sessionId ? `/api/voice/vocabulary?session=${encodeURIComponent(sessionId)}` : "/api/voice/vocabulary";
    let live = true;
    fetch(url)
      .then((r) => r.json())
      .then((v: VoiceVocabulary) => {
        vocabCache = { key, value: v };
        if (live) setVocab(v);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [key, sessionId]);

  return vocab;
}

/**
 * A popover in a portal, positioned against the icon.
 *
 * The panel lives inside a dock pane that clips its overflow, so an absolutely positioned child
 * is trapped inside a box a couple of hundred pixels tall — the list was there and unreadable.
 * Rendering into the body escapes the clip; fixed coordinates off the icon's rect keep it
 * anchored, flipping below when there is not enough room above.
 */
function Vocabulary({ anchor, onEnter, onLeave }: { anchor: DOMRect; onEnter: () => void; onLeave: () => void }) {
  const sessionId = useStore((s) => s.activeSessionId);
  const vocab = useVocabulary(sessionId);

  const width = Math.min(420, window.innerWidth - 24);
  const above = anchor.top > 280;
  const style: CSSProperties = {
    position: "fixed",
    left: Math.max(12, Math.min(anchor.right - width, window.innerWidth - width - 12)),
    [above ? "bottom" : "top"]: above ? window.innerHeight - anchor.top + 6 : anchor.bottom + 6,
    width,
    maxHeight: 260,
    zIndex: 60,
  };

  if (!vocab) return <div style={{ ...style, color: "var(--fg-dim)", fontSize: 11 }} />;
  const groups: [VocabTerm["source"], string][] = [
    ["you", "yours (voice.vocabulary in config.json)"],
    ["said", "names from the conversation"],
    ["session", "open sessions"],
    ["repo", "repos"],
    ["branch", "branches"],
    ["file", "files this session is touching"],
  ];
  const chip = (t: VocabTerm, dim: boolean) => (
    <span
      key={t.source + t.term}
      style={{
        fontSize: 11,
        padding: "1px 5px",
        borderRadius: 4,
        border: "1px solid var(--border)",
        color: dim ? "var(--fg-dim)" : "var(--fg)",
        opacity: dim ? 0.6 : 1,
        textDecoration: dim ? "line-through" : "none",
      }}
    >
      {t.term}
    </span>
  );
  return createPortal(
    <div
      onMouseEnter={onEnter}
      onMouseLeave={onLeave}
      style={{
        ...style,
        overflowY: "auto",
        padding: 8,
        borderRadius: 6,
        border: "1px solid var(--border)",
        background: "var(--bg)",
        boxShadow: "0 6px 20px rgba(0,0,0,0.35)",
        fontSize: 11,
        display: "flex",
        flexDirection: "column",
        gap: 6,
      }}
    >
      {groups.map(([source, label]) => {
        const mine = vocab.used.filter((t) => t.source === source);
        if (!mine.length) return null;
        return (
          <div key={source} style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            <div style={{ color: "var(--fg-dim)" }}>{label}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{mine.map((t) => chip(t, false))}</div>
          </div>
        );
      })}
      {vocab.dropped.length > 0 && (
        <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
          <div style={{ color: "var(--warn)" }}>
            {vocab.dropped.length} did not fit whisper's prompt budget and were not listened for:
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>{vocab.dropped.map((t) => chip(t, true))}</div>
        </div>
      )}
      <div style={{ color: "var(--fg-dim)" }}>
        A word it keeps mishearing goes in <code>voice.vocabulary</code> in config.json — those come first and are never dropped.
      </div>
    </div>,
    document.body,
  );
}

function strokeFor(phase: Phase): string {
  if (phase === "recording" || phase === "streaming") return cssVar("--warn") || "#d29922";
  if (phase === "arming") return cssVar("--fg-dim") || "#8b949e";
  return cssVar("--accent") || "#6ea8fe";
}
