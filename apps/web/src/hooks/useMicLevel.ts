/**
 * Subscribes to a live microphone-input level (0..1) from `getUserMedia`
 * for the given device id. Used by the settings panel's input-level meter.
 *
 * Lifecycle: starts the AudioContext lazily when `enabled` is true and
 * tears everything down when `enabled` flips false or the deviceId
 * changes. Returns `null` while the stream is still warming up.
 */

import { useEffect, useRef, useState } from 'react';

interface Options {
  deviceId?: string | undefined;
  enabled: boolean;
}

export function useMicLevel({ deviceId, enabled }: Options): number | null {
  const [level, setLevel] = useState<number | null>(null);
  const cleanupRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    if (!enabled) {
      cleanupRef.current?.();
      cleanupRef.current = null;
      setLevel(null);
      return;
    }

    let cancelled = false;
    let raf: number | null = null;
    let ctx: AudioContext | null = null;
    let stream: MediaStream | null = null;

    (async () => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.getUserMedia
      ) {
        return;
      }
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: deviceId ? { deviceId: { exact: deviceId } } : true,
        });
        if (cancelled) {
          stream.getTracks().forEach((t) => t.stop());
          return;
        }
        ctx = new AudioContext();
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.6;
        source.connect(analyser);
        const buf = new Uint8Array(analyser.frequencyBinCount);

        const tick = () => {
          if (cancelled) return;
          analyser.getByteTimeDomainData(buf);
          // RMS amplitude across the buffer, mapped to 0..1.
          let sum = 0;
          for (let i = 0; i < buf.length; i++) {
            const sample = buf[i] ?? 128;
            const v = (sample - 128) / 128;
            sum += v * v;
          }
          const rms = Math.sqrt(sum / buf.length);
          // A spoken voice peaks around ~0.2 RMS; scale so the bars fill
          // out naturally rather than only nudging the first segment.
          setLevel(Math.min(1, rms * 3));
          raf = requestAnimationFrame(tick);
        };
        tick();
      } catch {
        // Mic denied or device disappeared — keep level at null.
      }
    })();

    const cleanup = () => {
      if (raf !== null) cancelAnimationFrame(raf);
      stream?.getTracks().forEach((t) => t.stop());
      void ctx?.close();
    };
    cleanupRef.current = () => {
      cancelled = true;
      cleanup();
    };
    return () => {
      cancelled = true;
      cleanup();
    };
  }, [deviceId, enabled]);

  return level;
}
