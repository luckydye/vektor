import { describe, expect, it } from "vitest";
import {
  decodePcm16le,
  decodeRecording,
  decodeWav,
  durationMs,
  encodePcm16le,
  encodeWav,
  resample,
  rms,
  TRANSCRIBE_SAMPLE_RATE,
  trimSilence,
} from "#transcribe/audio.ts";

function tone(frequency: number, seconds: number, rate = 48_000): Float32Array {
  const samples = new Float32Array(Math.round(seconds * rate));
  for (let i = 0; i < samples.length; i++) {
    samples[i] = 0.5 * Math.sin((2 * Math.PI * frequency * i) / rate);
  }
  return samples;
}

describe("pcm codec", () => {
  it("round-trips samples within one LSB", () => {
    const samples = tone(440, 0.05);
    const decoded = decodePcm16le(encodePcm16le(samples));
    expect(decoded.length).toBe(samples.length);
    for (let i = 0; i < samples.length; i += 97) {
      expect(Math.abs(decoded[i]! - samples[i]!)).toBeLessThan(1 / 30_000);
    }
  });

  it("clips samples outside the representable range", () => {
    const decoded = decodePcm16le(encodePcm16le(new Float32Array([2, -2])));
    expect(decoded[0]).toBeCloseTo(1, 3);
    expect(decoded[1]).toBeCloseTo(-1, 3);
  });
});

describe("resample", () => {
  it("keeps the duration when downsampling a device rate", () => {
    const input = tone(440, 0.25, 48_000);
    const output = resample(input, 48_000, TRANSCRIBE_SAMPLE_RATE);
    expect(output.length).toBe(4_000);
    expect(durationMs(output.length, TRANSCRIBE_SAMPLE_RATE)).toBe(250);
  });

  it("passes 16 kHz audio through untouched", () => {
    const input = tone(440, 0.1, TRANSCRIBE_SAMPLE_RATE);
    expect(resample(input, TRANSCRIBE_SAMPLE_RATE)).toBe(input);
  });

  it("handles rates that are not a whole multiple", () => {
    // 44.1 kHz is what macOS often hands us.
    const input = tone(300, 0.5, 44_100);
    const output = resample(input, 44_100, TRANSCRIBE_SAMPLE_RATE);
    expect(Math.abs(output.length - 8_000)).toBeLessThanOrEqual(1);
    expect(rms(output)).toBeGreaterThan(0.2);
  });
});

describe("trimSilence", () => {
  it("drops quiet edges but keeps the speech", () => {
    const silence = new Float32Array(4_800);
    const speech = tone(220, 1, TRANSCRIBE_SAMPLE_RATE)
      .fill(0)
      .map((_, i) => Math.sin(i / 4) * 0.3);
    const samples = new Float32Array(silence.length * 2 + speech.length);
    samples.set(speech, silence.length);
    const trimmed = trimSilence(samples, { sampleRate: TRANSCRIBE_SAMPLE_RATE });
    expect(trimmed.length).toBeGreaterThanOrEqual(speech.length);
    expect(trimmed.length).toBeLessThan(samples.length);
  });

  it("leaves an all-quiet clip alone", () => {
    const quiet = new Float32Array(800);
    expect(trimSilence(quiet).length).toBe(quiet.length);
  });
});

describe("wav", () => {
  it("round-trips a 16-bit mono recording", () => {
    const samples = tone(500, 0.2, TRANSCRIBE_SAMPLE_RATE);
    const wav = encodeWav(samples, TRANSCRIBE_SAMPLE_RATE);
    const decoded = decodeWav(wav);
    expect(decoded).not.toBeNull();
    expect(decoded!.sampleRate).toBe(TRANSCRIBE_SAMPLE_RATE);
    expect(decoded!.samples.length).toBe(samples.length);
  });

  it("downmixes stereo", () => {
    const frames = 100;
    const stereo = new Uint8Array(44 + frames * 4);
    const view = new DataView(stereo.buffer);
    const write = (offset: number, text: string) => {
      for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
    };
    write(0, "RIFF");
    view.setUint32(4, 36 + frames * 4, true);
    write(8, "WAVEfmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 2, true);
    view.setUint32(24, TRANSCRIBE_SAMPLE_RATE, true);
    view.setUint32(28, TRANSCRIBE_SAMPLE_RATE * 4, true);
    view.setUint16(32, 4, true);
    view.setUint16(34, 16, true);
    write(36, "data");
    view.setUint32(40, frames * 4, true);
    for (let i = 0; i < frames; i++) {
      view.setInt16(44 + i * 4, 16_384, true);
      view.setInt16(46 + i * 4, -16_384, true);
    }

    const decoded = decodeWav(stereo);
    expect(decoded?.samples.length).toBe(frames);
    expect(decoded!.samples[0]).toBeCloseTo(0, 3);
  });

  it("falls back to raw PCM for non-wav bodies", () => {
    const raw = encodePcm16le(tone(440, 0.01, TRANSCRIBE_SAMPLE_RATE));
    const decoded = decodeRecording(raw, TRANSCRIBE_SAMPLE_RATE);
    expect(decoded.sampleRate).toBe(TRANSCRIBE_SAMPLE_RATE);
    expect(decoded.samples.length).toBe(raw.length / 2);
  });

  it("rejects out-of-range WAV sample rates and truncated fmt chunks", () => {
    const wav = encodeWav(
      tone(440, 0.05, TRANSCRIBE_SAMPLE_RATE),
      TRANSCRIBE_SAMPLE_RATE,
    );
    const lowRate = new Uint8Array(wav);
    new DataView(lowRate.buffer).setUint32(24, 1, true);
    expect(decodeWav(lowRate)).toBeNull();

    const highRate = new Uint8Array(wav);
    new DataView(highRate.buffer).setUint32(24, 500_000, true);
    expect(decodeWav(highRate)).toBeNull();

    const truncatedFmt = new Uint8Array(24);
    truncatedFmt.set(wav.subarray(0, 24));
    expect(decodeWav(truncatedFmt)).toBeNull();
  });
});
