import { describe, expect, test } from "bun:test";
import { lifted, loudness, Nearness } from "../src/nearness";

const RATE = 16_000;
const tone = (ms: number, level: number) => new Float32Array((RATE * ms) / 1000).fill(level);
const join = (...parts: Float32Array[]) => Float32Array.from(parts.flatMap((p) => [...p]));
const known = (level = 0.1) => new Nearness(Array(10).fill(level));

describe("Nearness", () => {
  test("skips nothing until it knows your level", () => {
    const n = new Nearness();
    for (let i = 0; i < 3; i++) n.learn(0.1);
    expect(n.near(0.001)).toBe(true);
    n.learn(0.1);
    expect(n.near(0.001)).toBe(false);
  });

  test("going suddenly quiet (10 dB down) is heard; a voice across the room is not", () => {
    expect(known().near(0.1 * 10 ** (-10 / 20))).toBe(true);
    expect(known().near(0.1 * 10 ** (-16 / 20))).toBe(false);
  });

  test("a sentence that trails off is as loud as its start", () => {
    expect(known().near(loudness(join(tone(400, 0.1), tone(3000, 0.01)), RATE))).toBe(true);
  });

  test("staying quiet brings the bar down with you", () => {
    const n = known();
    for (let i = 0; i < 14; i++) n.learn(0.03);
    expect(n.near(0.01)).toBe(true);
  });

  test("one loud noise does not shut you out", () => {
    const n = known();
    n.learn(0.9);
    expect(n.near(0.05)).toBe(true);
  });

  test("keeping a skipped clip lets the next one like it, and quieter, through", () => {
    const n = known();
    expect(n.near(0.01)).toBe(false);
    n.loosen(0.01);
    expect(n.near(0.01)).toBe(true);
    expect(n.near(0.006)).toBe(true);
  });
});

describe("lifted", () => {
  test("quiet speech is raised, loud speech and near-silence are left alone", () => {
    expect(loudness(lifted(tone(500, 0.02), RATE), RATE)).toBeCloseTo(0.1, 3);
    expect(lifted(tone(500, 0.2), RATE)[0]).toBeCloseTo(0.2, 5);
    expect(lifted(tone(500, 0.001), RATE)[0]).toBeCloseTo(0.001, 5);
  });

  test("a peak is never pushed past full scale", () => {
    const clip = join(tone(500, 0.02), tone(1, 0.8));
    expect(Math.max(...lifted(clip, RATE))).toBeLessThan(1);
  });
});
