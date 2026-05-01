import { useCallback, useEffect, useState } from 'react';
import {
  apiKeyEndpointSecretName,
  apiKeySecretName,
  providerRequiresEndpoint,
  type ApiKeyProviderId,
} from '@voice-dictation/bridge';
import { bridge, isInTauri } from '../bridge/tauriBridge';

export interface ApiKeyState {
  providerId: ApiKeyProviderId;
  hasKey: boolean | null; // null = still loading
  /**
   * Saved endpoint URL for providers that need one. `null` while loading,
   * `''` when none is saved yet, `undefined` when the provider doesn't use
   * an endpoint at all.
   */
  endpoint: string | null | undefined;
  busy: boolean;
  error: string | null;
}

/**
 * Manages a single STT-provider API key (and, for providers like
 * `azureOpenAI`, its companion endpoint URL) stored in the OS keychain.
 *
 * The actual key value is never held in React state — we only track whether
 * one is present so the UI can render "Saved" vs "Not set". The endpoint
 * URL is not sensitive so we do load it into state for display.
 *
 * Callers that need the key value at request time should call
 * `bridge.secrets.get(...)` directly.
 */
export function useApiKey(providerId: ApiKeyProviderId) {
  const needsEndpoint = providerRequiresEndpoint(providerId);

  const [state, setState] = useState<ApiKeyState>({
    providerId,
    hasKey: null,
    endpoint: needsEndpoint ? null : undefined,
    busy: false,
    error: null,
  });

  const refresh = useCallback(async () => {
    if (!isInTauri()) {
      setState((s) => ({
        ...s,
        hasKey: false,
        endpoint: needsEndpoint ? '' : undefined,
      }));
      return;
    }
    try {
      const [key, endpoint] = await Promise.all([
        bridge.secrets.get(apiKeySecretName(providerId)),
        needsEndpoint
          ? bridge.secrets.get(apiKeyEndpointSecretName(providerId))
          : Promise.resolve<string | null>(null),
      ]);
      setState((s) => ({
        ...s,
        hasKey: !!key && key.length > 0,
        endpoint: needsEndpoint ? endpoint ?? '' : undefined,
        error: null,
      }));
    } catch (e) {
      setState((s) => ({ ...s, error: errMsg(e) }));
    }
  }, [providerId, needsEndpoint]);

  useEffect(() => {
    setState({
      providerId,
      hasKey: null,
      endpoint: needsEndpoint ? null : undefined,
      busy: false,
      error: null,
    });
    void refresh();
  }, [providerId, needsEndpoint, refresh]);

  const save = useCallback(
    async (value: string, endpoint?: string) => {
      const trimmedKey = value.trim();
      if (!trimmedKey) {
        setState((s) => ({ ...s, error: 'API key cannot be empty.' }));
        return;
      }
      let trimmedEndpoint: string | undefined;
      if (needsEndpoint) {
        trimmedEndpoint = (endpoint ?? '').trim();
        const validation = validateEndpoint(trimmedEndpoint);
        if (validation) {
          setState((s) => ({ ...s, error: validation }));
          return;
        }
      }
      setState((s) => ({ ...s, busy: true, error: null }));
      try {
        await bridge.secrets.set(apiKeySecretName(providerId), trimmedKey);
        if (needsEndpoint && trimmedEndpoint !== undefined) {
          await bridge.secrets.set(
            apiKeyEndpointSecretName(providerId),
            trimmedEndpoint,
          );
        }
        setState((s) => ({
          ...s,
          busy: false,
          hasKey: true,
          endpoint: needsEndpoint ? trimmedEndpoint ?? '' : undefined,
        }));
      } catch (e) {
        setState((s) => ({ ...s, busy: false, error: errMsg(e) }));
      }
    },
    [providerId, needsEndpoint],
  );

  const clear = useCallback(async () => {
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      await bridge.secrets.delete(apiKeySecretName(providerId));
      if (needsEndpoint) {
        await bridge.secrets.delete(apiKeyEndpointSecretName(providerId));
      }
      setState((s) => ({
        ...s,
        busy: false,
        hasKey: false,
        endpoint: needsEndpoint ? '' : undefined,
      }));
    } catch (e) {
      setState((s) => ({ ...s, busy: false, error: errMsg(e) }));
    }
  }, [providerId, needsEndpoint]);

  return { ...state, needsEndpoint, save, clear, refresh };
}

/**
 * Returns an error message if the endpoint URL is unusable, or `null` if it
 * looks OK. Mirrors the shape `AzureOpenAI` from `openai-node` expects: an
 * absolute https URL pointing at an Azure resource (e.g.
 * `https://my-resource.openai.azure.com`).
 */
function validateEndpoint(endpoint: string): string | null {
  if (!endpoint) return 'Azure endpoint URL is required.';
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return 'Azure endpoint must be a valid URL (e.g. https://my-resource.openai.azure.com).';
  }
  if (url.protocol !== 'https:') {
    return 'Azure endpoint must use https://.';
  }
  return null;
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}

