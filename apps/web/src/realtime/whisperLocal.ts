/**
 * Renderer-side driver for the local whisper.cpp sidecar.
 *
 * Whisper isn't streaming-native — it transcribes complete audio segments.
 * To make it feel like "real-time" dictation we:
 *
 *   1. Capture PCM16 mono @ 16 kHz from the mic (via `startPcmStream`).
 *   2. Buffer frames into a rolling window.
 *   3. Every `CHUNK_INTERVAL_MS` (or earlier on silence), close the
 *      current window and ship it to the Rust shell for transcription.
 *   4. The Rust side calls `whisper-cli`, returns text; we emit it as a
 *      completed segment via `onCompleted`.
 *
 * No partials are emitted today — the latency is ~chunk-length + inference
 * (typically 3–4 s on base.en CPU). Word-by-word partials would require
 * either overlapping windows or moving to a streaming-aware model
 * (whisper.cpp's `whisper-stream` example, or a different backend).
 *
 * The session terminates as soon as the caller drops the returned handle.
 */

import { bridge } from '../bridge/tauriBridge';
import { startPcmStream, type PcmStream } from '../audio/streamPcm';

/** Whisper expects 16 kHz, mono, PCM16. */
const SAMPLE_RATE = 16_000;
/** Polling interval for the ticker that triggers chunk submission. */
const TICKER_INTERVAL_MS = 100;

/**
 * Per-model tuning. The right values depend almost entirely on how fast
 * inference is for one chunk on the current host CPU:
 *
 *   - When inference >> chunk size, running multiple chunks in parallel
 *     just thrashes the CPU — each parallel inference shares threads with
 *     the others and ends up 2-3× slower than it would be alone. For
 *     slow models we therefore cap in-flight at **1** and make chunks
 *     longer so each inference does meaningful work.
 *
 *   - When inference << chunk size (the `base.en` case on a modern CPU),
 *     small chunks + a few parallel calls is a clean win.
 *
 * Numbers below are conservative defaults that work on a mid-range laptop
 * CPU; users on faster hardware can ignore the cap by clicking through
 * faster, and users on slower hardware will see chunks back up but won't
 * see runaway 3× oversubscription.
 */
export interface WhisperPerfProfile {
  chunkIntervalMs: number;
  maxChunkMs: number;
  maxInflight: number;
}

const PROFILES: Record<string, WhisperPerfProfile> = {
  'base.en': { chunkIntervalMs: 800, maxChunkMs: 4_000, maxInflight: 3 },
  'small.en': { chunkIntervalMs: 1_500, maxChunkMs: 6_000, maxInflight: 2 },
  'medium.en': { chunkIntervalMs: 2_500, maxChunkMs: 8_000, maxInflight: 1 },
  'large-v3': { chunkIntervalMs: 4_000, maxChunkMs: 14_000, maxInflight: 1 },
};

/** Conservative fallback when we don't recognise the model id. */
const DEFAULT_PROFILE: WhisperPerfProfile = {
  chunkIntervalMs: 1_500,
  maxChunkMs: 6_000,
  maxInflight: 1,
};

export interface WhisperLocalTranscriberOptions {
  /** Optional language hint (e.g. `'en'`). Defaults to `'en'`. */
  language?: string;
  onOpen?: () => void;
  /**
   * Called once the mic has started capturing audio (and again after each
   * chunk completes, if the user kept talking). The text passed here is a
   * fragment, not a delta — concatenate fragments client-side to form the
   * full transcript.
   */
  onCompleted: (text: string) => void;
  onError: (message: string) => void;
  onClose?: () => void;
}

export interface WhisperLocalTranscriber {
  /** Stop capture, drain any pending chunk, and tear down the session. */
  close(): Promise<void>;
  readonly state: () => 'connecting' | 'open' | 'closing' | 'closed';
}

export async function startWhisperLocalTranscriber(
  opts: WhisperLocalTranscriberOptions,
): Promise<WhisperLocalTranscriber> {
  // Probe before we spin up the mic so users get a clean error if the
  // sidecar wasn't installed, and so we can pick a perf profile sized
  // to the active model.
  let activeModelId = 'base.en';
  try {
    const status = await bridge.whisper.status();
    if (!status.available) {
      throw new Error(
        status.error ??
          'Whisper sidecar is not installed. Run `npm run install-whisper` ' +
            'in apps/shell-tauri or reinstall the app.',
      );
    }
    activeModelId = status.activeModelId;
  } catch (e) {
    opts.onError(e instanceof Error ? e.message : String(e));
    return { close: async () => {}, state: () => 'closed' as const };
  }

  const profile = PROFILES[activeModelId] ?? DEFAULT_PROFILE;
  console.log(
    `[whisper] perf profile for ${activeModelId}: ` +
      `chunk=${profile.chunkIntervalMs}ms maxChunk=${profile.maxChunkMs}ms ` +
      `maxInflight=${profile.maxInflight}`,
  );

  // Rolling buffer of Int16 samples for the current chunk.
  let chunkSamples = new Int16Array(0);
  let chunkStartedAt = performance.now();
  let closed = false;
  let inFlight = 0;
  let nextSeq = 0;
  /**
   * Tracks the sequence number of the last completed chunk that we've
   * already emitted. Whisper-server is fast enough that out-of-order
   * responses are unlikely, but we still gate emission on monotonic
   * sequence numbers so a slow response can't reorder text.
   */
  let lastEmittedSeq = -1;
  // Pending results that finished out of order, keyed by their sequence.
  const pending = new Map<number, string>();
  let phase: 'connecting' | 'open' | 'closing' | 'closed' = 'connecting';
  let stream: PcmStream | null = null;

  const appendFrame = (frame: Int16Array) => {
    // Concatenate by allocating once — avoids per-frame array copy churn
    // that you'd get from `Array.from(...).push(...)`.
    const merged = new Int16Array(chunkSamples.length + frame.length);
    merged.set(chunkSamples, 0);
    merged.set(frame, chunkSamples.length);
    chunkSamples = merged;
  };

  /** Submits the current chunk if it's non-empty. Safe to call repeatedly. */
  const flushChunk = async (final: boolean): Promise<void> => {
    if (chunkSamples.length === 0) return;
    if (inFlight >= profile.maxInflight && !final) {
      // We're at the in-flight cap. Skip this tick rather than queueing —
      // backpressure on a slow machine means we'd otherwise drift further
      // and further behind.
      console.log(`[whisper] skip flush; ${inFlight} already in flight`);
      return;
    }
    const samples = chunkSamples;
    chunkSamples = new Int16Array(0);
    chunkStartedAt = performance.now();
    const seq = nextSeq++;

    const t0 = performance.now();
    console.log(
      `[whisper] flush #${seq} → ${samples.length} samples ` +
        `(${(samples.length / SAMPLE_RATE).toFixed(2)}s) final=${final}`,
    );
    inFlight += 1;
    try {
      const pcmBase64 = int16ArrayToBase64(samples);
      const res = await bridge.whisper.transcribe({
        pcmBase64,
        sampleRate: SAMPLE_RATE,
        // whisper-cli expects ISO-639-1 ("en"), not BCP-47 ("en-US").
        // Callers may pass either; strip any region/script suffix.
        language: normalizeLanguage(opts.language),
      });
      const text = res.text.trim();
      const dt = (performance.now() - t0).toFixed(0);
      // Whisper sometimes emits placeholder noise tokens like "[BLANK_AUDIO]"
      // or "(silence)" for chunks that contain no speech. Drop them so the
      // UI doesn't show garbage between utterances.
      const emitText = text && !isNoiseToken(text) ? text : '';
      if (emitText) {
        console.log(`[whisper] result #${seq} (${dt}ms): ${JSON.stringify(emitText)}`);
      } else {
        console.log(
          `[whisper] result #${seq} (${dt}ms) suppressed (noise/empty): ${JSON.stringify(text)}`,
        );
      }
      // Queue result for ordered emission.
      pending.set(seq, emitText);
      drainPending();
    } catch (e) {
      // A single failed chunk shouldn't kill the session; surface it but
      // keep the mic open so the user can try again. We still advance the
      // emit cursor so a future success isn't blocked behind this seq.
      console.error('[whisper] transcribe failed:', e);
      pending.set(seq, '');
      drainPending();
      opts.onError(e instanceof Error ? e.message : String(e));
    } finally {
      inFlight -= 1;
    }
  };

  /** Emit any contiguous completed results in sequence order. */
  const drainPending = () => {
    while (pending.has(lastEmittedSeq + 1)) {
      const seq = lastEmittedSeq + 1;
      const text = pending.get(seq)!;
      pending.delete(seq);
      lastEmittedSeq = seq;
      if (text) opts.onCompleted(text);
    }
  };

  // Drive the per-chunk schedule from a single interval — simpler than a
  // setTimeout chain and stays accurate even if a chunk's IPC is slow.
  const ticker = window.setInterval(() => {
    if (closed) return;
    const age = performance.now() - chunkStartedAt;
    if (age >= profile.maxChunkMs || age >= profile.chunkIntervalMs) {
      void flushChunk(false);
    }
  }, TICKER_INTERVAL_MS);

  try {
    stream = await startPcmStream({
      sampleRate: SAMPLE_RATE,
      onFrame: (pcm) => {
        if (closed) return;
        appendFrame(pcm);
      },
    });
    phase = 'open';
    console.log(
      `[whisper] mic opened; target ${SAMPLE_RATE} Hz, chunks every ${profile.chunkIntervalMs}ms`,
    );
    opts.onOpen?.();
  } catch (e) {
    closed = true;
    phase = 'closed';
    window.clearInterval(ticker);
    opts.onError(
      e instanceof Error ? `Could not access microphone: ${e.message}` : String(e),
    );
  }

  return {
    async close() {
      if (closed) return;
      closed = true;
      phase = 'closing';
      window.clearInterval(ticker);
      if (stream) {
        try {
          await stream.stop();
        } catch {
          // ignore — already torn down
        }
      }
      // Drain whatever audio is still buffered. This blocks on the final
      // IPC so any tail-end speech still shows up in the transcript.
      try {
        await flushChunk(true);
      } catch {
        // ignore — already reported via onError
      }
      phase = 'closed';
      opts.onClose?.();
    },
    state: () => phase,
  };
}

/**
 * Base64-encodes the little-endian byte representation of an Int16Array.
 * Browser `Int16Array` is platform-endian (always LE on x64/arm64), so a
 * straight view onto its buffer is the right wire format for whisper-cli's
 * 16-bit PCM input.
 */
function int16ArrayToBase64(samples: Int16Array): string {
  const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
  // For chunks under a few MB, building a string in 64 KB slices avoids
  // the "Maximum call stack size exceeded" you get from a single
  // `String.fromCharCode(...bytes)` call.
  let binary = '';
  const STEP = 0x8000;
  for (let i = 0; i < bytes.length; i += STEP) {
    const slice = bytes.subarray(i, Math.min(i + STEP, bytes.length));
    binary += String.fromCharCode.apply(null, slice as unknown as number[]);
  }
  return btoa(binary);
}

function isNoiseToken(text: string): boolean {
  const t = text.toLowerCase().trim();
  return (
    t === '[blank_audio]' ||
    t === '[silence]' ||
    t === '(silence)' ||
    t === '[music]' ||
    t === '(music)' ||
    /^\[[^\]]+\]$/.test(t) ||
    /^\([^)]+\)$/.test(t)
  );
}

/**
 * Normalises a language tag to the ISO-639-1 prefix whisper-cli expects.
 * `'en-US'` → `'en'`, `'en'` → `'en'`, `undefined` → `'en'`.
 */
function normalizeLanguage(input: string | undefined): string {
  if (!input) return 'en';
  const head = input.split(/[-_]/)[0] ?? input;
  return head.toLowerCase() || 'en';
}
