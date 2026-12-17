// Whose voice a clip is, judged by how loud it is. You are close to the microphone and the rest
// of the room is not, so a clip well under your usual level is taken for somebody else. It leans
// towards hearing you: nothing is skipped until your level is known, the loudest part of a clip
// speaks for all of it (trailing off is fine), and every quiet clip that passes lowers the bar.
//
// It only works with the browser's automatic gain off, which would lift a far voice to the level
// of a near one. With it off everything arrives quieter, so thresholds follow your level and a
// clip is lifted (`lifted`) before whisper gets it.

/** 12 dB under your usual level. Speaking softly is 6 to 10 under; across a room is more. */
const FAR = 0.25;
/** Clips heard before anything may be skipped, and how many recent ones make up your level. */
const LEARN = 4;
const REMEMBER = 24;
/** The loudest this much of a clip is its loudness, so one short word is not averaged away. */
const LOUDEST_MS = 240;
const BLOCK_MS = 40;
/** Where a lifted clip's loudness lands (-20 dBFS), and the most it is lifted by. */
const LIFT_TO = 0.1;
const LIFT_MAX = 8;
/** Below this there is no voice to lift, only noise that would then pass for one. */
const LIFT_FROM = 0.004;

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** RMS over the loudest quarter second of a clip. */
export function loudness(clip: Float32Array, rate: number): number {
  const size = Math.max(1, Math.round((rate * BLOCK_MS) / 1000));
  const powers: number[] = [];
  for (let at = 0; at < clip.length; at += size) {
    const end = Math.min(clip.length, at + size);
    let sum = 0;
    for (let i = at; i < end; i++) sum += clip[i]! * clip[i]!;
    powers.push(sum / (end - at));
  }
  const top = powers.sort((a, b) => b - a).slice(0, LOUDEST_MS / BLOCK_MS);
  return top.length ? Math.sqrt(top.reduce((a, b) => a + b, 0) / top.length) : 0;
}

/** A quiet clip brought up to speaking level, without clipping its peaks. */
export function lifted(clip: Float32Array, rate: number): Float32Array {
  const loud = loudness(clip, rate);
  if (loud < LIFT_FROM || loud >= LIFT_TO) return clip;
  let peak = 0;
  for (const s of clip) peak = Math.max(peak, Math.abs(s));
  const gain = Math.min(LIFT_TO / loud, LIFT_MAX, 0.99 / peak);
  return gain > 1 ? clip.map((s) => s * gain) : clip;
}

export class Nearness {
  constructor(private heard: number[] = []) {
    this.heard = heard.filter((n) => Number.isFinite(n) && n > 0).slice(-REMEMBER);
  }

  /** Your usual loudness, or undefined while there is too little to go by. */
  get level(): number | undefined {
    if (this.heard.length < LEARN) return undefined;
    return [...this.heard].sort((a, b) => a - b)[Math.floor(this.heard.length / 2)];
  }

  /** A block above this has a voice in it, near or far: where clips start and pauses end. */
  get floor(): number {
    return this.level === undefined ? 0.006 : clamp(this.level * 0.15, 0.003, 0.01);
  }

  /** A block above this, held, is you talking over a reply. */
  get barge(): number {
    return this.level === undefined ? 0.03 : clamp(this.level * 0.5, 0.015, 0.05);
  }

  near(loud: number): boolean {
    return this.level === undefined || loud >= this.level * FAR;
  }

  /** A clip that was you. */
  learn(loud: number): void {
    if (loud > 0) this.heard = [...this.heard, loud].slice(-REMEMBER);
  }

  /** A skipped clip was you after all: the bar drops to half of it at once. */
  loosen(loud: number): void {
    const most = (loud * 0.5) / FAR;
    this.heard = this.heard.map((n) => Math.min(n, most));
    this.learn(loud);
  }

  toJSON(): number[] {
    return this.heard;
  }
}
