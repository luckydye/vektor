/**
 * Audio helpers shared by the transcription endpoint and its callers.
 *
 * Vektor records raw PCM in the browser (see `#transcribe/capture.ts`) and
 * posts it as 16-bit little-endian mono samples. Everything here works on
 * `Float32Array` samples in the -1..1 range.
 */

/** The sample rate every speech model in Vektor expects. */
export const TRANSCRIBE_SAMPLE_RATE = 16_000;

/** Decode 16-bit little-endian PCM into float samples in the -1..1 range. */
export function decodePcm16le(buffer: Uint8Array): Float32Array {
  const sampleCount = Math.floor(buffer.byteLength / 2);
  const samples = new Float32Array(sampleCount);
  const view = new DataView(buffer.buffer, buffer.byteOffset, sampleCount * 2);
  for (let i = 0; i < sampleCount; i++) {
    samples[i] = view.getInt16(i * 2, true) / 32_768;
  }
  return samples;
}

/** Encode float samples in the -1..1 range as 16-bit little-endian PCM. */
export function encodePcm16le(samples: Float32Array): Uint8Array {
  const bytes = new Uint8Array(samples.length * 2);
  const view = new DataView(bytes.buffer);
  for (let i = 0; i < samples.length; i++) {
    const sample = Math.max(-1, Math.min(1, samples[i] ?? 0));
    view.setInt16(i * 2, Math.round(sample * 32_767), true);
  }
  return bytes;
}

/**
 * Resample to `toRate` with linear interpolation.
 *
 * Speech recognition only needs intelligible formants, and the browser
 * recording path already low-passes before it downsamples, so linear
 * interpolation is enough here and keeps the code dependency-free. When the
 * ratio is a whole number the input is box-filtered first, which avoids most
 * of the aliasing a plain point-sampling resampler would introduce.
 */
export function resample(
  samples: Float32Array,
  fromRate: number,
  toRate = TRANSCRIBE_SAMPLE_RATE,
): Float32Array {
  if (fromRate === toRate || samples.length === 0) {
    return samples;
  }

  if (fromRate <= 0 || toRate <= 0) {
    throw new RangeError(`invalid sample rate: ${fromRate} -> ${toRate}`);
  }

  const input =
    fromRate > toRate && fromRate % toRate === 0
      ? boxFilter(samples, fromRate / toRate)
      : samples;
  const sourceRate = input === samples ? fromRate : toRate;
  const ratio = sourceRate / toRate;
  const length = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(length);

  for (let i = 0; i < length; i++) {
    const position = i * ratio;
    const index = Math.floor(position);
    const next = Math.min(index + 1, input.length - 1);
    const fraction = position - index;
    const a = input[index] ?? 0;
    const b = input[next] ?? a;
    out[i] = a + (b - a) * fraction;
  }

  return out;
}

function boxFilter(samples: Float32Array, factor: number): Float32Array {
  const length = Math.floor(samples.length / factor);
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) {
      sum += samples[i * factor + j] ?? 0;
    }
    out[i] = sum / factor;
  }
  return out;
}

/** Root-mean-square level of a block, in the 0..1 range. */
export function rms(samples: Float32Array): number {
  if (samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) {
    sum += samples[i]! * samples[i]!;
  }
  return Math.sqrt(sum / samples.length);
}

/**
 * Drop leading and trailing silence so the model is not fed dead air.
 * Returns the samples unchanged when the whole clip is quiet.
 */
export function trimSilence(
  samples: Float32Array,
  options: { sampleRate?: number; threshold?: number; paddingMs?: number } = {},
): Float32Array {
  const sampleRate = options.sampleRate ?? TRANSCRIBE_SAMPLE_RATE;
  const threshold = options.threshold ?? 0.006;
  const padding = Math.floor(((options.paddingMs ?? 120) * sampleRate) / 1000);

  let first = -1;
  let last = -1;
  for (let i = 0; i < samples.length; i++) {
    if (Math.abs(samples[i]!) >= threshold) {
      if (first < 0) first = i;
      last = i;
    }
  }

  if (first < 0) return samples;

  const from = Math.max(0, first - padding);
  const to = Math.min(samples.length, last + padding);
  return samples.subarray(from, to);
}

/** Wrap 16-bit PCM samples in a RIFF/WAVE container (handy for CLI tools). */
export function encodeWav(samples: Float32Array, sampleRate: number): Uint8Array {
  const pcm = encodePcm16le(samples);
  const buffer = new Uint8Array(44 + pcm.byteLength);
  const view = new DataView(buffer.buffer);
  const ascii = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  ascii(0, "RIFF");
  view.setUint32(4, 36 + pcm.byteLength, true);
  ascii(8, "WAVE");
  ascii(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  ascii(36, "data");
  view.setUint32(40, pcm.byteLength, true);
  buffer.set(pcm, 44);
  return buffer;
}

/** Duration of a sample buffer in milliseconds. */
export function durationMs(sampleCount: number, sampleRate: number): number {
  return Math.round((sampleCount / sampleRate) * 1000);
}

export interface DecodedAudio {
  samples: Float32Array;
  sampleRate: number;
}

function isRiffWav(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 12 &&
    bytes[0] === 0x52 && // R
    bytes[1] === 0x49 && // I
    bytes[2] === 0x46 && // F
    bytes[3] === 0x46 && // F
    bytes[8] === 0x57 && // W
    bytes[9] === 0x41 && // A
    bytes[10] === 0x56 && // V
    bytes[11] === 0x45 // E
  );
}

const MIN_WAV_SAMPLE_RATE = 8_000;
const MAX_WAV_SAMPLE_RATE = 192_000;

/**
 * Parse a 16-bit PCM RIFF/WAVE file and downmix it to mono.
 * Returns null for anything this helper does not understand.
 */
export function decodeWav(bytes: Uint8Array): DecodedAudio | null {
  if (!isRiffWav(bytes)) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 12;
  let channels = 1;
  let sampleRate = TRANSCRIBE_SAMPLE_RATE;
  let bitsPerSample = 16;
  let data: Uint8Array | null = null;

  while (offset + 8 <= bytes.byteLength) {
    const id = String.fromCharCode(
      bytes[offset]!,
      bytes[offset + 1]!,
      bytes[offset + 2]!,
      bytes[offset + 3]!,
    );
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;

    if (id === "fmt ") {
      if (size < 16 || body + 16 > bytes.byteLength) return null;
      const format = view.getUint16(body, true);
      if (format !== 1 && format !== 0xfffe) return null;
      channels = Math.max(1, view.getUint16(body + 2, true));
      sampleRate = view.getUint32(body + 4, true);
      bitsPerSample = view.getUint16(body + 14, true);
    } else if (id === "data") {
      data = bytes.subarray(body, Math.min(bytes.byteLength, body + size));
    }

    offset = body + size + (size % 2);
  }

  if (
    !data ||
    bitsPerSample !== 16 ||
    sampleRate < MIN_WAV_SAMPLE_RATE ||
    sampleRate > MAX_WAV_SAMPLE_RATE
  ) {
    return null;
  }

  const interleaved = decodePcm16le(data);
  if (channels === 1) return { samples: interleaved, sampleRate };

  const frames = Math.floor(interleaved.length / channels);
  const mono = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame++) {
    let sum = 0;
    for (let channel = 0; channel < channels; channel++) {
      sum += interleaved[frame * channels + channel]!;
    }
    mono[frame] = sum / channels;
  }
  return { samples: mono, sampleRate };
}

/**
 * Decode a request body that is either 16-bit PCM (mono, at `sampleRate`) or
 * a WAV file. WAV is what `ffmpeg` and `whisper-cli` hand you, so accepting it
 * keeps the endpoint easy to exercise from a shell.
 */
export function decodeRecording(body: Uint8Array, sampleRate: number): DecodedAudio {
  return decodeWav(body) ?? { samples: decodePcm16le(body), sampleRate };
}
