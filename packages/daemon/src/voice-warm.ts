// A voice that stays loaded while talk mode is on. `voice.tts` starts a process per answer,
// which for a local model means loading it every time: seconds of silence before each reply in
// a conversation. `voice.ttsServe` names a command that loads once and then answers one line
// with one line for as long as its stdin stays open: `{"text": "..."}` in, the WAV as base64
// out, or a line starting with "!" when it could not. It runs only between a talk starting and
// ending (or going quiet), and anything it cannot do falls back to the per-answer command.
import { config } from "./config";

/** A talk left on in a window nobody is at should not hold a model in memory all day. */
const IDLE_MS = 5 * 60_000;
const REQUEST_MS = 30_000;

interface Warm {
  command: string;
  proc: ReturnType<typeof start>;
  /** The request in flight, if any: requests go one at a time, so a line out answers it. */
  answer?: (line: string | undefined) => void;
  chain: Promise<unknown>;
  idle?: ReturnType<typeof setTimeout>;
}

let warm: Warm | undefined;

function start(command: string) {
  const [cmd, ...args] = command.split(/\s+/);
  return Bun.spawn([cmd!, ...args], { stdin: "pipe", stdout: "pipe", stderr: "ignore" });
}

/** Talk mode is on, or a spoken turn was just sent: load the voice if it is not, and keep it. */
export function warmUp(): void {
  const command = config.voice.ttsServe?.trim();
  if (!command || (warm && warm.command !== command)) cool();
  if (!command) return;
  if (!warm) {
    let proc: Warm["proc"];
    try {
      proc = start(command);
    } catch (e) {
      return console.warn(`[voice] ttsServe did not start: ${e instanceof Error ? e.message : e}`);
    }
    const w: Warm = { command, proc, chain: Promise.resolve() };
    warm = w;
    void read(w);
  }
  clearTimeout(warm.idle);
  warm.idle = setTimeout(cool, IDLE_MS);
}

/** Talk mode ended: let the model go. */
export function cool(): void {
  const w = warm;
  if (!w) return;
  warm = undefined;
  clearTimeout(w.idle);
  w.proc.kill();
  w.answer?.(undefined);
}

async function read(w: Warm): Promise<void> {
  let buf = "";
  const text = new TextDecoder();
  try {
    for await (const chunk of w.proc.stdout as ReadableStream<Uint8Array>) {
      buf += text.decode(chunk, { stream: true });
      for (let nl = buf.indexOf("\n"); nl >= 0; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        w.answer?.(line);
      }
    }
  } catch {
    // killed
  }
  // It exited: by cool(), or by itself, in which case the next answer starts it again.
  if (warm === w) {
    warm = undefined;
    clearTimeout(w.idle);
  }
  w.answer?.(undefined);
}

/** The text as WAV bytes from the loaded voice, or nothing when there is none or it failed, and
 * the caller renders it the slow way. */
export function speakWarm(text: string): Promise<Uint8Array | undefined> {
  const w = warm;
  if (!w) return Promise.resolve(undefined);
  const run = w.chain.then(async () => {
    if (warm !== w) return undefined;
    const line = await new Promise<string | undefined>((resolve) => {
      // One that stops answering is not coming back, and a late line would answer the wrong request.
      const timer = setTimeout(() => (warm === w ? cool() : resolve(undefined)), REQUEST_MS);
      w.answer = (l) => {
        clearTimeout(timer);
        w.answer = undefined;
        resolve(l);
      };
      try {
        w.proc.stdin.write(`${JSON.stringify({ text })}\n`);
        w.proc.stdin.flush();
      } catch {
        if (warm === w) cool();
        else w.answer?.(undefined);
      }
    });
    if (!line || line.startsWith("!")) return undefined;
    const wav = new Uint8Array(Buffer.from(line, "base64"));
    return wav.byteLength ? wav : undefined;
  });
  w.chain = run.catch(() => undefined);
  return run.catch(() => undefined);
}
