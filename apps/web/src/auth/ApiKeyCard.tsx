import { useEffect, useState } from 'react';
import type { ApiKeyProviderId } from '@voice-dictation/bridge';
import { useApiKey } from './useApiKey';

const PROVIDER_LABELS: Record<ApiKeyProviderId, string> = {
  whisperLocal: 'Local Whisper',
  openai: 'OpenAI',
  azure: 'Azure Speech',
  azureOpenAI: 'Azure OpenAI / Foundry',
  deepgram: 'Deepgram',
};

const PROVIDER_HINTS: Record<ApiKeyProviderId, string> = {
  whisperLocal:
    'Bundled whisper.cpp ggml-base.en model. No API key required.',
  openai: 'Starts with "sk-…". Get one at platform.openai.com/api-keys.',
  azure:
    'Subscription key + endpoint URL from your Azure AI Speech resource ' +
    '(Azure Portal → your Speech resource → Keys and Endpoint, e.g. ' +
    'https://eastus.api.cognitive.microsoft.com/). Used for real-time STT ' +
    'via the official Speech SDK.',
  azureOpenAI:
    'Connects to a model deployed on Azure AI Foundry / Azure OpenAI. ' +
    'Provide both the resource endpoint URL and the API key from the ' +
    'Azure Portal → your AI/OpenAI resource → Keys and Endpoint.',
  deepgram: 'API key from console.deepgram.com.',
};

interface Props {
  providerId: ApiKeyProviderId;
  onChangeProvider: (id: ApiKeyProviderId) => void;
}

export function ApiKeyCard({ providerId, onChangeProvider }: Props) {
  const {
    hasKey,
    endpoint,
    needsEndpoint,
    busy,
    error,
    save,
    clear,
  } = useApiKey(providerId);
  const [draft, setDraft] = useState('');
  const [endpointDraft, setEndpointDraft] = useState('');
  const [reveal, setReveal] = useState(false);

  // Keep the endpoint input in sync with the saved value when the user
  // switches providers or the saved endpoint loads in.
  useEffect(() => {
    if (needsEndpoint) {
      setEndpointDraft(endpoint ?? '');
    } else {
      setEndpointDraft('');
    }
  }, [needsEndpoint, endpoint, providerId]);

  const onSave = async () => {
    await save(draft, needsEndpoint ? endpointDraft : undefined);
    setDraft('');
  };

  const canSave =
    !busy &&
    !!draft.trim() &&
    (!needsEndpoint || !!endpointDraft.trim());

  return (
    <section className="card" aria-label="API key">
      <h2 style={{ marginTop: 0 }}>STT API key</h2>

      <div className="row" style={{ marginBottom: 12 }}>
        <label htmlFor="api-key-provider" className="muted">
          Provider:
        </label>
        <select
          id="api-key-provider"
          value={providerId}
          onChange={(e) => onChangeProvider(e.target.value as ApiKeyProviderId)}
        >
          {(Object.keys(PROVIDER_LABELS) as ApiKeyProviderId[]).map((id) => (
            <option key={id} value={id}>
              {PROVIDER_LABELS[id]}
            </option>
          ))}
        </select>
      </div>

      <p className="muted" style={{ marginTop: 0 }}>
        {PROVIDER_HINTS[providerId]} The key is stored in your OS keychain;
        no GitHub sign-in is required.
      </p>

      {needsEndpoint && (
        <div className="row" style={{ marginBottom: 8 }}>
          <label
            htmlFor="api-key-endpoint"
            className="muted"
            style={{ minWidth: 80 }}
          >
            Endpoint:
          </label>
          <input
            id="api-key-endpoint"
            type="url"
            value={endpointDraft}
            onChange={(e) => setEndpointDraft(e.target.value)}
            placeholder="https://my-resource.openai.azure.com"
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
            style={{
              flex: 1,
              minWidth: 0,
              padding: '6px 10px',
              background: '#0b0c0f',
              color: 'inherit',
              border: '1px solid #3a3d44',
              borderRadius: 6,
              font: 'inherit',
            }}
          />
        </div>
      )}

      <div className="row">
        <input
          type={reveal ? 'text' : 'password'}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={
            hasKey ? 'Enter a new key to replace the saved one' : 'Paste your API key'
          }
          autoComplete="off"
          spellCheck={false}
          style={{
            flex: 1,
            minWidth: 0,
            padding: '6px 10px',
            background: '#0b0c0f',
            color: 'inherit',
            border: '1px solid #3a3d44',
            borderRadius: 6,
            font: 'inherit',
          }}
        />
        <button
          className="secondary"
          onClick={() => setReveal((r) => !r)}
          type="button"
        >
          {reveal ? 'Hide' : 'Show'}
        </button>
        <button onClick={onSave} disabled={!canSave}>
          {busy ? 'Saving…' : 'Save'}
        </button>
      </div>

      <div className="row" style={{ marginTop: 12 }}>
        <span className="muted" style={{ flex: 1 }}>
          {hasKey === null && 'Loading…'}
          {hasKey === true && (
            <>
              A key for <strong>{PROVIDER_LABELS[providerId]}</strong> is saved
              in the keychain ✓
              {needsEndpoint && endpoint ? (
                <>
                  {' '}
                  <span style={{ wordBreak: 'break-all' }}>
                    (endpoint: <code>{endpoint}</code>)
                  </span>
                </>
              ) : null}
            </>
          )}
          {hasKey === false && 'No key saved for this provider.'}
        </span>
        {hasKey && (
          <button className="secondary" onClick={clear} disabled={busy}>
            Clear
          </button>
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
