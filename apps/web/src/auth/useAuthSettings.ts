import { useCallback, useEffect, useState } from 'react';
import type { AuthMode, ApiKeyProviderId } from '@voice-dictation/bridge';

const MODE_KEY = 'auth.mode';
const PROVIDER_KEY = 'auth.apiKey.providerId';

const VALID_MODES: AuthMode[] = ['apiKey', 'github'];
const VALID_PROVIDERS: ApiKeyProviderId[] = [
  'whisperLocal',
  'openai',
  'azure',
  'azureOpenAI',
  'deepgram',
];

function readMode(): AuthMode {
  try {
    const v = localStorage.getItem(MODE_KEY);
    if (v && (VALID_MODES as string[]).includes(v)) return v as AuthMode;
  } catch {
    // localStorage unavailable (private mode, etc.) — fall through.
  }
  return 'apiKey';
}

function readProvider(): ApiKeyProviderId {
  try {
    const v = localStorage.getItem(PROVIDER_KEY);
    if (v && (VALID_PROVIDERS as string[]).includes(v)) {
      return v as ApiKeyProviderId;
    }
  } catch {
    // ignore
  }
  return 'whisperLocal';
}

/**
 * Persists the chosen auth mode and (for `apiKey` mode) the selected
 * provider id in `localStorage`. Non-sensitive — no secrets here.
 */
export function useAuthSettings() {
  const [mode, setModeState] = useState<AuthMode>(readMode);
  const [apiKeyProvider, setApiKeyProviderState] =
    useState<ApiKeyProviderId>(readProvider);

  useEffect(() => {
    try {
      localStorage.setItem(MODE_KEY, mode);
    } catch {
      // ignore
    }
  }, [mode]);

  useEffect(() => {
    try {
      localStorage.setItem(PROVIDER_KEY, apiKeyProvider);
    } catch {
      // ignore
    }
  }, [apiKeyProvider]);

  const setMode = useCallback((m: AuthMode) => setModeState(m), []);
  const setApiKeyProvider = useCallback(
    (p: ApiKeyProviderId) => setApiKeyProviderState(p),
    [],
  );

  return { mode, setMode, apiKeyProvider, setApiKeyProvider };
}
