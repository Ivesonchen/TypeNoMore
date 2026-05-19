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

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ApiKeyProviderId } from '@voice-dictation/bridge';
import { useRealtimeTranscription } from '../realtime/useRealtimeTranscription';
import { bridge } from '../bridge/tauriBridge';
import {
  CollapseIcon,
  CopyIcon,
  MicIcon,
  MicOffIcon,
  SettingsIcon,
} from './Icon';

interface Props {
  provider: ApiKeyProviderId;
  expanded: boolean;
  onToggleExpand: () => void;
  onOpenSettings: () => void;
}

export function FloatingPill({
  provider,
  expanded,
  onToggleExpand,
  onOpenSettings,
}: Props) {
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

  // Auto-scroll the transcript to the right (collapsed) or bottom (expanded)
  // so the latest words stay visible as new content streams in.
  //
  // This MUST run after the new text is in the DOM. useLayoutEffect runs
  // synchronously after the commit phase, so the browser never paints the
  // un-scrolled state.
  const textRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    if (expanded) {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollLeft = el.scrollWidth;
    }
  }, [finalText, partialText, expanded]);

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

  // Auto-type each newly-finalised transcript segment into the focused
  // window on the user's desktop. We diff `finalText` against the last
  // value we typed — any *new* trailing characters are sent through
  // `bridge.injection.typeText`, which goes through the OS input-event
  // pipeline (SendInput on Windows / CGEvent on macOS / XTest on Linux).
  //
  // We deliberately only inject **final** fragments, not partials. Typing
  // partials would require backspacing them as the recogniser refines its
  // hypothesis, which is both annoying for the user and racy against any
  // typing they're doing concurrently.
  //
  // When `finalText` resets to '' (new session started), `prevTypedRef`
  // is shorter or equal, so we type nothing — we just update the ref.
  const prevTypedRef = useRef('');
  useEffect(() => {
    const prev = prevTypedRef.current;
    if (finalText.length > prev.length && finalText.startsWith(prev)) {
      const newPart = finalText.slice(prev.length);
      if (newPart.trim().length > 0) {
        void bridge.injection
          .typeText(newPart)
          .catch((e) => console.warn('[inject] failed:', e));
      }
    }
    // Always update so a reset to '' or a non-prefix replacement just
    // re-baselines without injecting.
    prevTypedRef.current = finalText;
  }, [finalText]);

  const toggle = () => {
    if (status === 'connecting' || status === 'stopping') return;
    if (isRunning) void stop();
    else void start();
  };

  const recording = isRunning && status !== 'connecting';
  const transcript = (finalText + (partialText ? ' ' + partialText : '')).trim();

  // Brief "Copied!" affordance after a successful copy.
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const id = window.setTimeout(() => setCopied(false), 1500);
    return () => window.clearTimeout(id);
  }, [copied]);

  const handleCopy = useCallback(async () => {
    if (!transcript) return;
    try {
      await navigator.clipboard.writeText(transcript);
      setCopied(true);
    } catch (err) {
      console.warn('[copy] clipboard write failed', err);
    }
  }, [transcript]);

  // Clicking the transcript area toggles expansion. Stops propagation so the
  // click doesn't also trigger the drag region or other parents.
  const handleTranscriptClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    onToggleExpand();
  };

  return (
    <div
      className={`app-pill-root${expanded ? ' app-pill-root--expanded' : ''}`}
      data-tauri-drag-region
    >
      <div
        className={`pill${expanded ? ' pill--expanded' : ''}`}
        data-tauri-drag-region
      >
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
          {recording ? <MicOffIcon size={20} /> : <MicIcon size={20} />}
        </button>

        <div className="pill__transcript" data-tauri-drag-region>
          {expanded && (
            <div className="pill__transcript-header" data-tauri-drag-region="false">
              <span className="pill__transcript-label">Transcription</span>
              <div className="pill__status">
                <span
                  className={`pill__rec-dot${recording ? '' : ' pill__rec-dot--idle'}`}
                  aria-label={recording ? 'Recording' : 'Idle'}
                  title={recording ? 'Recording' : 'Idle'}
                />
                <span className="pill__rec-label">
                  {recording ? 'Live' : 'Idle'}
                </span>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onToggleExpand}
                  aria-label="Collapse transcription"
                  title="Collapse"
                >
                  <CollapseIcon size={18} />
                </button>
                <button
                  type="button"
                  className="icon-btn"
                  onClick={onOpenSettings}
                  aria-label="Open settings"
                >
                  <SettingsIcon size={20} />
                </button>
              </div>
            </div>
          )}

          <div
            ref={textRef}
            className={
              (transcript
                ? 'pill__transcript-text'
                : 'pill__transcript-text placeholder') +
              (expanded ? ' pill__transcript-text--expanded' : '')
            }
            aria-live="polite"
            onClick={handleTranscriptClick}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                onToggleExpand();
              }
            }}
            title={expanded ? 'Click to collapse' : 'Click to expand'}
            data-tauri-drag-region="false"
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
              'Listening…'
            ) : error ? (
              error
            ) : !isSupported ? (
              'Open settings to add an API key.'
            ) : (
              'Tap mic to dictate.'
            )}
          </div>

          {expanded && (
            <div className="pill__copy-footer" data-tauri-drag-region="false">
              <button
                type="button"
                className={`icon-btn${copied ? ' icon-btn--success' : ''}`}
                onClick={handleCopy}
                disabled={!transcript}
                aria-label="Copy transcription"
                title={copied ? 'Copied!' : 'Copy transcription'}
              >
                <CopyIcon size={18} />
              </button>
            </div>
          )}

          {!expanded && (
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
              >
                <SettingsIcon size={20} />
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
