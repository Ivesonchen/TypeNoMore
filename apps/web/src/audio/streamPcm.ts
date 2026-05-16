/**
 * Live mic capture for the OpenAI Realtime API.
 *
 * Produces small frames of mono 16-bit PCM at 24 kHz — the format the
 * Realtime API expects (`input_audio_format: 'pcm16'`).
 *
 * We open the AudioContext at 24 kHz directly so the browser handles
 * resampling, then use a ScriptProcessorNode to pull Float32 samples,
 * convert them to Int16, and hand them to the caller's `onFrame` callback.
 *
 * ScriptProcessorNode is technically deprecated in favour of AudioWorklet,
 * but it works in every Chromium/WebView2 build today and avoids shipping
 * a separate worklet file. The plan (§6.2) calls for migrating to an
 * AudioWorklet later.
 */

export interface PcmStream {
  /** Stop capture, close the audio graph, and release the mic. */
  stop(): Promise<void>;
}

export interface PcmStreamOptions {
  /**
   * Called on every audio frame. The Int16Array is owned by the callback
   * (a fresh allocation each tick) — feel free to base64-encode and forget.
   */
  onFrame: (pcm16: Int16Array) => void;
  /** Optional: live RMS level in [0, 1] for HUD/meter UI. */
  onLevel?: (level: number) => void;
  /**
   * Output sample rate in Hz. Defaults to 24000 (OpenAI Realtime's expected
   * input format). Whisper.cpp expects 16000; other paths can request
   * whatever they need and we'll resample.
   */
  sampleRate?: number;
}

const DEFAULT_SAMPLE_RATE = 24_000;
const FRAME_SIZE = 2048; // ~85 ms @ 24 kHz — small enough for snappy turn-taking

export async function startPcmStream(opts: PcmStreamOptions): Promise<PcmStream> {
  const targetRate = opts.sampleRate ?? DEFAULT_SAMPLE_RATE;
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: {
      channelCount: 1,
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  // Some browsers/devices reject an exact target sample-rate request; in that
  // case we let the AudioContext pick its native rate and downsample below.
  let ctx: AudioContext;
  try {
    ctx = new AudioContext({ sampleRate: targetRate });
  } catch {
    ctx = new AudioContext();
  }

  const source = ctx.createMediaStreamSource(stream);
  const processor = ctx.createScriptProcessor(FRAME_SIZE, 1, 1);

  // Resampler state — only used if the context's actual sample rate isn't the target.
  const ratio = ctx.sampleRate / targetRate;
  let resampleAcc = 0;

  processor.onaudioprocess = (e) => {
    const input = e.inputBuffer.getChannelData(0);

    let pcm: Int16Array;
    if (Math.abs(ctx.sampleRate - targetRate) < 1) {
      pcm = floatToPcm16(input);
    } else {
      // Crude linear resampler. Fine for speech; we can swap in a sinc
      // resampler later if quality becomes an issue.
      const outLen = Math.floor((input.length - resampleAcc) / ratio);
      const out = new Float32Array(Math.max(outLen, 0));
      let pos = resampleAcc;
      for (let i = 0; i < out.length; i++) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const a = input[idx] ?? 0;
        const b = input[Math.min(idx + 1, input.length - 1)] ?? a;
        out[i] = a + (b - a) * frac;
        pos += ratio;
      }
      resampleAcc = pos - input.length;
      pcm = floatToPcm16(out);
    }

    if (opts.onLevel) {
      let sumSq = 0;
      for (let i = 0; i < input.length; i++) sumSq += input[i]! * input[i]!;
      opts.onLevel(Math.sqrt(sumSq / input.length));
    }

    if (pcm.length > 0) opts.onFrame(pcm);
  };

  source.connect(processor);
  // Connecting to destination is required for ScriptProcessor to actually
  // run in some browsers, but we don't want to hear ourselves — route
  // through a silent gain.
  const muted = ctx.createGain();
  muted.gain.value = 0;
  processor.connect(muted);
  muted.connect(ctx.destination);

  let stopped = false;
  return {
    async stop() {
      if (stopped) return;
      stopped = true;
      try {
        processor.disconnect();
        source.disconnect();
        muted.disconnect();
      } catch {
        // ignore — graph may already be torn down
      }
      stream.getTracks().forEach((t) => t.stop());
      try {
        await ctx.close();
      } catch {
        // ignore
      }
    },
  };
}

function floatToPcm16(input: Float32Array): Int16Array {
  const out = new Int16Array(input.length);
  for (let i = 0; i < input.length; i++) {
    const s = Math.max(-1, Math.min(1, input[i] ?? 0));
    out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }
  return out;
}

/** Base64-encode an Int16Array (little-endian, as PCM16 bytes). */
export function pcm16ToBase64(pcm: Int16Array): string {
  const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength);
  // chunked to avoid the per-arg stack-size limit on String.fromCharCode
  let binary = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(
      null,
      Array.from(bytes.subarray(i, i + CHUNK)),
    );
  }
  return btoa(binary);
}
