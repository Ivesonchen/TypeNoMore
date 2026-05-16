/**
 * Enumerates audio-input devices via `navigator.mediaDevices.enumerateDevices`.
 *
 * The browser only returns device *labels* once the page has been granted
 * `getUserMedia` access — otherwise we get opaque IDs like
 * `"default-id-1234"`. We therefore (best-effort) request mic permission on
 * first call to populate labels. Re-enumerates on `devicechange`.
 */

import { useEffect, useState } from 'react';

export interface AudioInputDevice {
  deviceId: string;
  label: string;
}

export interface UseAudioDevicesResult {
  devices: AudioInputDevice[];
  error: string | null;
}

let primedLabels = false;

async function primeLabels(): Promise<void> {
  if (primedLabels) return;
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia)
    return;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    // We don't actually want the audio — just the permission grant.
    stream.getTracks().forEach((t) => t.stop());
    primedLabels = true;
  } catch {
    // User denied — labels will stay anonymized, which is fine.
  }
}

export function useAudioInputDevices(): UseAudioDevicesResult {
  const [devices, setDevices] = useState<AudioInputDevice[]>([]);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;

    const refresh = async () => {
      if (
        typeof navigator === 'undefined' ||
        !navigator.mediaDevices?.enumerateDevices
      ) {
        if (!cancelled) setError('mediaDevices API not available');
        return;
      }
      try {
        await primeLabels();
        const all = await navigator.mediaDevices.enumerateDevices();
        if (cancelled) return;
        const inputs = all
          .filter((d) => d.kind === 'audioinput')
          .map((d, i) => ({
            deviceId: d.deviceId,
            label: d.label || `Microphone ${i + 1}`,
          }));
        setDevices(inputs);
      } catch (e) {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      }
    };

    void refresh();

    const md = navigator.mediaDevices;
    const handler = () => void refresh();
    md?.addEventListener?.('devicechange', handler);
    return () => {
      cancelled = true;
      md?.removeEventListener?.('devicechange', handler);
    };
  }, []);

  return { devices, error };
}
