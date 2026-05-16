/**
 * The floating "pill" — the app's home screen.
 *
 * Layout:
 *   [ mic button ] [ live transcript ............... ] [ rec dot ] [ gear ]
 *
 * Wiring:
 *   - Tapping the mic toggles `useRealtimeTranscription.start/stop`.
 *   - The transcript text reflects the hook's `finalText + partialText`.
 *   - The red status dot pulses while a session is recording.
 *   - The gear opens the settings panel (state lifted to `App.tsx`).
 *
 * The pill body has `data-tauri-drag-region` so it can be dragged by the
 * white space. Interactive children opt out individually.
 */

import { useEffect, useLayoutEffect, useRef } from 'react';
import type { ApiKeyProviderId } from '@voice-dictation/bridge';
import { useRealtimeTranscription } from '../realtime/useRealtimeTranscription';
import { bridge } from '../bridge/tauriBridge';
import { MicIcon, MicOffIcon, SettingsIcon } from './Icon';

interface Props {
  provider: ApiKeyProviderId;
  onOpenSettings: () => void;
}

export function FloatingPill({ provider, onOpenSettings }: Props) {
  const {
    status,
    error,
    finalText,
    partialText,
    start,
    stop,
    isRunning,
    isSupported,
  } = useRealtimeTranscription({
    provider,
    openaiModel: 'gpt-4o-transcribe',
    language: 'en-US',
  });

  // Auto-scroll the transcript to the right so the latest words stay visible
  // even when the text overflows the pill's fixed width.
  //
  // This MUST run after the new text is in the DOM (otherwise scrollWidth is
  // the previous value and we end up showing stale content with the latest
  // words clipped off the right edge). useLayoutEffect runs synchronously
  // after the commit phase, so the browser never has a chance to paint the
  // un-scrolled state.
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.scrollLeft = el.scrollWidth;
  }, [finalText, partialText]);

  // Wire the global hotkeys (Ctrl+D / Alt+S) to start/stop the realtime
  // session. The hotkeys are registered system-wide by the Rust shell
  // (see `tauri-plugin-global-shortcut` in lib.rs), so this listener also
  // fires when the app window isn't focused — which is the whole point
  // for a dictation tool. We use refs to access the latest start/stop
  // closures without re-subscribing on every render.
  const startRef = useRef(start);
  const stopRef = useRef(stop);
  startRef.current = start;
  stopRef.current = stop;
  useEffect(() => {
    const unsubStart = bridge.hotkey.onStartDictation(() => {
      console.log('[hotkey] Ctrl+D → start dictation');
      void startRef.current();
    });
    const unsubStop = bridge.hotkey.onStopDictation(() => {
      console.log('[hotkey] Alt+S → stop dictation');
      void stopRef.current();
    });
    return () => {
      unsubStart();
      unsubStop();
    };
  }, []);

  const toggle = () => {
    if (status === 'connecting' || status === 'stopping') return;
    if (isRunning) void stop();
    else void start();
  };

  const recording = isRunning && status !== 'connecting';
  const transcript = (finalText + (partialText ? ' ' + partialText : '')).trim();

  return (
    <div className="app-pill-root" data-tauri-drag-region>
      <div className="pill" data-tauri-drag-region>
        <button
          type="button"
          className={`pill__mic${recording ? ' pill__mic--recording' : ''}`}
          onClick={toggle}
          disabled={!isSupported || status === 'connecting' || status === 'stopping'}
          aria-label={recording ? 'Stop dictation' : 'Start dictation'}
          aria-pressed={recording}
          data-tauri-drag-region="false"
        >
          <span className="pill__mic-grid" aria-hidden />
          {recording ? <MicOffIcon size={28} /> : <MicIcon size={28} />}
        </button>

        <div className="pill__transcript" data-tauri-drag-region>
          <div
            ref={textRef}
            className={
              transcript || isRunning
                ? 'pill__transcript-text'
                : 'pill__transcript-text placeholder'
            }
            aria-live="polite"
            data-tauri-drag-region
          >
            {transcript ? (
              <>
                {finalText}
                {partialText && (
                  <span className="partial">
                    {finalText ? ' ' : ''}
                    {partialText}
                  </span>
                )}
              </>
            ) : isRunning ? (
              'Listening — start speaking…'
            ) : error ? (
              error
            ) : !isSupported ? (
              'Live transcription needs OpenAI or Azure Speech — open settings.'
            ) : (
              'Tap the mic to start dictating.'
            )}
          </div>

          <div className="pill__status" data-tauri-drag-region="false">
            <span
              className={`pill__rec-dot${recording ? '' : ' pill__rec-dot--idle'}`}
              aria-label={recording ? 'Recording' : 'Idle'}
              title={recording ? 'Recording' : 'Idle'}
            />
            <button
              type="button"
              className="icon-btn"
              onClick={onOpenSettings}
              aria-label="Open settings"
              data-tauri-drag-region="false"
            >
              <SettingsIcon size={20} />
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
