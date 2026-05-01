import type { ApiKeyProviderId } from '@voice-dictation/bridge';
import { useRealtimeTranscription } from './useRealtimeTranscription';

const STATUS_LABELS: Record<string, string> = {
  idle: 'Idle',
  connecting: 'Connecting…',
  listening: 'Listening',
  speaking: 'Speech detected',
  stopping: 'Stopping…',
  error: 'Error',
};

const STATUS_COLOR: Record<string, string> = {
  idle: '#9aa0a6',
  connecting: '#f0b429',
  listening: '#2563eb',
  speaking: '#16a34a',
  stopping: '#9aa0a6',
  error: '#b9094f',
};

const PROVIDER_BADGE: Partial<Record<ApiKeyProviderId, string>> = {
  openai: 'OpenAI Realtime',
  azure: 'Azure AI Speech',
  azureOpenAI: 'Azure OpenAI / Foundry',
  deepgram: 'Deepgram',
};

interface Props {
  provider: ApiKeyProviderId;
}

export function LiveTranscribeCard({ provider }: Props) {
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
    // Azure expects BCP-47; OpenAI accepts BCP-47 too (uses the language part).
    language: 'en-US',
  });

  return (
    <section className="card" aria-label="Live transcription">
      <h2 style={{ marginTop: 0 }}>Live transcription</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Streams microphone audio directly to{' '}
        <strong>{PROVIDER_BADGE[provider] ?? provider}</strong> and renders
        the transcript as it arrives. Uses the credentials saved in the
        keychain for the selected provider above.
      </p>

      <div className="row" style={{ marginBottom: 12 }}>
        {!isRunning ? (
          <button
            onClick={start}
            disabled={status === 'connecting' || !isSupported}
          >
            {status === 'connecting' ? 'Connecting…' : 'Start streaming'}
          </button>
        ) : (
          <button className="secondary" onClick={stop}>
            Stop
          </button>
        )}
        <span
          className="muted"
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 6,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              display: 'inline-block',
              width: 8,
              height: 8,
              borderRadius: '50%',
              background: STATUS_COLOR[status] ?? '#9aa0a6',
            }}
          />
          {STATUS_LABELS[status] ?? status}
        </span>
      </div>

      {!isSupported && (
        <div className="banner" style={{ marginBottom: 12 }}>
          Live transcription isn't wired up for this provider yet. Switch the
          provider above to <strong>OpenAI</strong> or{' '}
          <strong>Azure Speech</strong>.
        </div>
      )}

      <div
        aria-live="polite"
        style={{
          minHeight: 96,
          background: '#0b0c0f',
          border: '1px solid #2a2d33',
          borderRadius: 8,
          padding: '10px 12px',
          font: 'inherit',
          whiteSpace: 'pre-wrap',
          wordBreak: 'break-word',
        }}
      >
        {finalText}
        {partialText && (
          <span style={{ color: '#9aa0a6' }}>
            {finalText ? ' ' : ''}
            {partialText}
          </span>
        )}
        {!finalText && !partialText && (
          <span className="muted">
            {isRunning
              ? 'Listening — start speaking…'
              : 'Click "Start streaming" to begin.'}
          </span>
        )}
      </div>

      {error && (
        <div className="banner error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </section>
  );
}
