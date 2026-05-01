/**
 * Thin wrapper around OpenAI's Realtime API in **transcription-only** mode.
 *
 * Reference:
 *   https://platform.openai.com/docs/guides/realtime
 *   https://platform.openai.com/docs/api-reference/realtime-client-events
 *   https://github.com/openai/openai-node  (`OpenAIRealtimeWebSocket`)
 *
 * This module is browser-only — it uses the standard `WebSocket` API and
 * authenticates with subprotocols, the same trick `openai-node`'s
 * `OpenAIRealtimeWebSocket` uses. That mechanism is explicitly marked
 * "insecure" by OpenAI because it puts the API key on a public web page;
 * inside the Tauri WebView the page isn't network-reachable, but the key
 * still lives in renderer memory while a session is open. Treat it
 * accordingly (BYO-key, never logged).
 */

const OPENAI_REALTIME_URL =
  'wss://api.openai.com/v1/realtime?intent=transcription';

/** Models known to work with realtime transcription. */
export type RealtimeTranscribeModel =
  | 'gpt-4o-transcribe'
  | 'gpt-4o-mini-transcribe'
  | 'whisper-1';

export interface RealtimeTranscriberOptions {
  apiKey: string;
  model?: RealtimeTranscribeModel;
  /**
   * Optional ISO-639-1 language hint (e.g. `'en'`). When omitted the model
   * auto-detects, which is slower for the first segment but works in any
   * language.
   */
  language?: string;

  onOpen?: () => void;
  /** Final transcript for a committed audio segment. */
  onCompleted: (text: string) => void;
  /**
   * The current full partial text for the in-flight utterance. Each call
   * replaces the previous value (it's not a delta). Empty string when the
   * partial buffer is reset (e.g. between utterances).
   */
  onPartial?: (text: string) => void;
  /** Server VAD detected speech start. */
  onSpeechStarted?: () => void;
  /** Server VAD detected speech end. */
  onSpeechStopped?: () => void;
  onError: (message: string) => void;
  onClose?: (info: { code: number; reason: string }) => void;
}

export interface RealtimeTranscriber {
  /** Send a PCM16 frame as a base64 string (see `pcm16ToBase64`). */
  appendAudioBase64(b64: string): void;
  /** Force a commit of the buffered audio (server VAD usually does this). */
  commit(): void;
  /** Close the connection. Idempotent. */
  close(): void;
  readonly state: () => 'connecting' | 'open' | 'closing' | 'closed';
}

interface ServerEvent {
  type: string;
  // Field shapes vary per event type — we look at a few specific ones below.
  [key: string]: unknown;
}

export function startRealtimeTranscriber(
  opts: RealtimeTranscriberOptions,
): RealtimeTranscriber {
  const model: RealtimeTranscribeModel = opts.model ?? 'gpt-4o-transcribe';

  // Subprotocol-based auth, matching `openai-node`'s OpenAIRealtimeWebSocket.
  // The API key is never appended to the URL or any header that gets logged.
  const ws = new WebSocket(OPENAI_REALTIME_URL, [
    'realtime',
    `openai-insecure-api-key.${opts.apiKey}`,
    'openai-beta.realtime-v1',
  ]);

  let closed = false;
  /** Accumulated partial for the in-flight utterance. */
  let partial = '';

  ws.addEventListener('open', () => {
    // Configure the transcription session. Server-side VAD chops the audio
    // into utterances and emits a `transcription.completed` per segment.
    const sessionUpdate = {
      type: 'transcription_session.update',
      session: {
        input_audio_format: 'pcm16',
        input_audio_transcription: {
          model,
          ...(opts.language ? { language: opts.language } : {}),
        },
        turn_detection: {
          type: 'server_vad',
          threshold: 0.5,
          prefix_padding_ms: 300,
          silence_duration_ms: 500,
        },
      },
    };
    ws.send(JSON.stringify(sessionUpdate));
    opts.onOpen?.();
  });

  ws.addEventListener('message', (msg) => {
    let evt: ServerEvent;
    try {
      evt = JSON.parse(typeof msg.data === 'string' ? msg.data : '');
    } catch {
      return; // ignore non-JSON frames
    }

    switch (evt.type) {
      case 'conversation.item.input_audio_transcription.delta': {
        const delta = typeof evt.delta === 'string' ? evt.delta : '';
        if (delta) {
          partial += delta;
          opts.onPartial?.(partial);
        }
        break;
      }
      case 'conversation.item.input_audio_transcription.completed': {
        const t = typeof evt.transcript === 'string' ? evt.transcript : '';
        partial = '';
        opts.onPartial?.('');
        opts.onCompleted(t);
        break;
      }
      case 'input_audio_buffer.speech_started':
        opts.onSpeechStarted?.();
        break;
      case 'input_audio_buffer.speech_stopped':
        opts.onSpeechStopped?.();
        break;
      case 'error': {
        const err = evt.error as { message?: string } | undefined;
        opts.onError(err?.message ?? 'Unknown realtime error');
        break;
      }
      default:
        // Other events (session.created, rate_limits.updated, etc.) are
        // harmless to ignore for an MVP transcription UI.
        break;
    }
  });

  ws.addEventListener('error', () => {
    // The browser intentionally hides details for security; the server
    // usually follows up with a close frame carrying the real reason.
    opts.onError('WebSocket error (see browser console for details)');
  });

  ws.addEventListener('close', (ev) => {
    closed = true;
    opts.onClose?.({ code: ev.code, reason: ev.reason });
  });

  return {
    appendAudioBase64(b64: string) {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'input_audio_buffer.append', audio: b64 }));
    },
    commit() {
      if (ws.readyState !== WebSocket.OPEN) return;
      ws.send(JSON.stringify({ type: 'input_audio_buffer.commit' }));
    },
    close() {
      if (closed) return;
      try {
        ws.close(1000, 'client done');
      } catch {
        // ignore
      }
    },
    state: () => {
      switch (ws.readyState) {
        case WebSocket.CONNECTING:
          return 'connecting';
        case WebSocket.OPEN:
          return 'open';
        case WebSocket.CLOSING:
          return 'closing';
        default:
          return 'closed';
      }
    },
  };
}
