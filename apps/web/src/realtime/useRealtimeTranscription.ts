import { useCallback, useEffect, useRef, useState } from 'react';
import type { MutableRefObject } from 'react';
import {
  apiKeyEndpointSecretName,
  apiKeySecretName,
  providerIsKeyless,
  providerRequiresEndpoint,
  type ApiKeyProviderId,
} from '@voice-dictation/bridge';
import { bridge, isInTauri } from '../bridge/tauriBridge';
import { pcm16ToBase64, startPcmStream, type PcmStream } from '../audio/streamPcm';
import {
  startRealtimeTranscriber,
  type RealtimeTranscribeModel,
  type RealtimeTranscriber,
} from './openaiRealtime';
import {
  startAzureSpeechTranscriber,
  type AzureSpeechTranscriber,
} from './azureSpeech';
import {
  startWhisperLocalTranscriber,
  type WhisperLocalTranscriber,
} from './whisperLocal';

export type RealtimeStatus =
  | 'idle'
  | 'connecting'
  | 'listening'
  | 'speaking'
  | 'stopping'
  | 'error';

/** Providers that have a streaming-transcription backend wired up. */
const SUPPORTED_PROVIDERS: ReadonlySet<ApiKeyProviderId> = new Set([
  'whisperLocal',
  'openai',
  'azure',
]);

export interface UseRealtimeTranscriptionOptions {
  /** Which saved provider key to drive the live session with. */
  provider: ApiKeyProviderId;
  /** OpenAI realtime model. Ignored for Azure. */
  openaiModel?: RealtimeTranscribeModel;
  /**
   * Language hint.
   *  - OpenAI: ISO-639-1, e.g. `'en'`.
   *  - Azure:  BCP-47, e.g. `'en-US'` (defaults to en-US).
   */
  language?: string;
}

interface ActiveSession {
  kind: 'openai' | 'azure' | 'whisperLocal';
  openai?: { tx: RealtimeTranscriber; mic: PcmStream };
  azure?: AzureSpeechTranscriber;
  whisperLocal?: WhisperLocalTranscriber;
}

/**
 * Drives a live transcription session against whichever provider the user
 * has saved a key for. The API key (and endpoint, where applicable) is
 * fetched from the OS keychain via `bridge.secrets` only when the user
 * clicks **Start**, and is dropped from memory as soon as the underlying
 * client has consumed it.
 */
export function useRealtimeTranscription(
  opts: UseRealtimeTranscriptionOptions,
) {
  const { provider } = opts;
  const isSupported = SUPPORTED_PROVIDERS.has(provider);

  const [status, setStatus] = useState<RealtimeStatus>('idle');
  const [error, setError] = useState<string | null>(null);
  const [finalText, setFinalText] = useState('');
  const [partialText, setPartialText] = useState('');

  const sessionRef = useRef<ActiveSession | null>(null);
  /**
   * Synchronous re-entry guard. `sessionRef.current` is only set **after**
   * the per-backend async startup completes, so two near-simultaneous
   * `start()` calls (e.g. a duplicated hotkey listener, or a user
   * double-tapping the mic) can both see `sessionRef.current === null`
   * and race past the early-return. The result on the Whisper path is
   * two parallel mics submitting the same audio to whisper-server,
   * which manifests as duplicated segments in the transcript.
   *
   * Flipping this ref synchronously inside `start()` and clearing it at
   * the end of the call closes that window. We keep `sessionRef` as the
   * source of truth for "is there a live session" elsewhere (cleanup,
   * stop, the provider-change effect).
   */
  const startingRef = useRef(false);

  const cleanup = useCallback(async () => {
    const sess = sessionRef.current;
    sessionRef.current = null;
    if (!sess) return;
    if (sess.kind === 'openai' && sess.openai) {
      const { tx, mic } = sess.openai;
      try {
        await mic.stop();
      } catch {
        // ignore
      }
      try {
        tx.commit();
      } catch {
        // ignore
      }
      tx.close();
    } else if (sess.kind === 'azure' && sess.azure) {
      try {
        await sess.azure.close();
      } catch {
        // ignore
      }
    } else if (sess.kind === 'whisperLocal' && sess.whisperLocal) {
      try {
        await sess.whisperLocal.close();
      } catch {
        // ignore
      }
    }
  }, []);

  const stop = useCallback(async () => {
    setStatus((s) => (s === 'idle' ? s : 'stopping'));
    await cleanup();
    setStatus('idle');
    setPartialText('');
  }, [cleanup]);

  const start = useCallback(async () => {
    if (sessionRef.current || startingRef.current) return;
    // Flip the guard synchronously *before* any await so a second
    // start() call landing in the same event-loop tick early-returns.
    startingRef.current = true;
    try {
      setError(null);
      setFinalText('');
      setPartialText('');

      if (!isSupported) {
        setError(
          `Live transcription isn't wired up for "${provider}" yet. ` +
            `Switch to OpenAI or Azure Speech in the API key card above.`,
        );
        setStatus('error');
        return;
      }

      setStatus('connecting');

      if (!isInTauri()) {
        setError(
          'Realtime transcription needs the Tauri shell (to read the saved ' +
            'API key from the keychain). Run `npm run tauri:dev`.',
        );
        setStatus('error');
        return;
      }

      // Keyless providers (currently just whisperLocal) skip the keychain
      // lookup entirely — there's nothing saved to read.
      if (providerIsKeyless(provider)) {
        if (provider === 'whisperLocal') {
          await startWhisperLocal({
            language: opts.language,
            sessionRef,
            setStatus,
            setError,
            setFinalText,
            setPartialText,
          });
        }
        return;
      }

      let apiKey: string | null;
      let endpoint: string | null = null;
      try {
        const keyName = apiKeySecretName(provider);
        const endpointName = apiKeyEndpointSecretName(provider);
        console.log(
          `[realtime] reading credentials: provider=${provider} ` +
            `keyName=${JSON.stringify(keyName)}${providerRequiresEndpoint(provider) ? ` endpointName=${JSON.stringify(endpointName)}` : ''}`,
        );
        apiKey = await bridge.secrets.get(keyName);
        if (providerRequiresEndpoint(provider)) {
          endpoint = await bridge.secrets.get(endpointName);
        }
        console.log(
          `[realtime] keychain → apiKey=${apiKey ? `<${apiKey.length} chars>` : 'null'} ` +
            `endpoint=${endpoint ? JSON.stringify(endpoint) : 'null'}`,
        );
      } catch (e) {
        console.error('[realtime] keychain read failed:', e);
        setError(`Could not read credentials from keychain: ${errMsg(e)}`);
        setStatus('error');
        return;
      }
      if (!apiKey) {
        setError(
          `No API key saved for ${provider}. Save one in the API key card ` +
            `above first.`,
        );
        setStatus('error');
        return;
      }
      if (providerRequiresEndpoint(provider) && !endpoint) {
        setError(
          `No endpoint saved for ${provider}. Save the endpoint URL in the ` +
            `API key card above first.`,
        );
        setStatus('error');
        return;
      }

      if (provider === 'openai') {
        await startOpenAi({
          apiKey,
          model: opts.openaiModel,
          language: opts.language,
          sessionRef,
          setStatus,
          setError,
          setFinalText,
          setPartialText,
        });
      } else if (provider === 'azure') {
        await startAzure({
          apiKey,
          endpoint: endpoint!,
          language: opts.language,
          sessionRef,
          setStatus,
          setError,
          setFinalText,
          setPartialText,
        });
      }
      apiKey = null;
    } finally {
      startingRef.current = false;
    }
  }, [provider, opts.openaiModel, opts.language, isSupported]);

  // If the selected provider changes mid-session, tear down the old one
  // and reset error/status so any stale banner from a previous attempt
  // doesn't carry over to the new provider.
  useEffect(() => {
    const reset = () => {
      setStatus('idle');
      setError(null);
      setPartialText('');
      setFinalText('');
    };
    if (sessionRef.current) {
      void cleanup().then(reset);
    } else {
      reset();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider]);

  // Release everything on unmount.
  useEffect(() => {
    return () => {
      void cleanup();
    };
  }, [cleanup]);

  return {
    status,
    error,
    finalText,
    partialText,
    start,
    stop,
    isRunning: status !== 'idle' && status !== 'error',
    isSupported,
  };
}

// ---------------------------------------------------------------------------
// Per-provider startup helpers
// ---------------------------------------------------------------------------

interface StartArgs {
  apiKey: string;
  language: string | undefined;
  sessionRef: MutableRefObject<ActiveSession | null>;
  setStatus: (s: RealtimeStatus) => void;
  setError: (e: string | null) => void;
  setFinalText: (updater: (prev: string) => string) => void;
  setPartialText: (text: string) => void;
}

interface StartOpenAiArgs extends StartArgs {
  model: RealtimeTranscribeModel | undefined;
}

async function startOpenAi(args: StartOpenAiArgs) {
  const {
    apiKey,
    model,
    language,
    sessionRef,
    setStatus,
    setError,
    setFinalText,
    setPartialText,
  } = args;

  let tx: RealtimeTranscriber;
  try {
    tx = startRealtimeTranscriber({
      apiKey,
      ...(model ? { model } : {}),
      ...(language ? { language } : {}),
      onOpen: () => setStatus('listening'),
      onSpeechStarted: () => setStatus('speaking'),
      onSpeechStopped: () => setStatus('listening'),
      onPartial: (text) => setPartialText(text),
      onCompleted: (text) => {
        setFinalText((prev) => (prev ? `${prev} ${text}`.trim() : text));
        setPartialText('');
      },
      onError: (msg) => {
        setError(msg);
        setStatus('error');
      },
      onClose: ({ code, reason }) => {
        if (code !== 1000 && code !== 1005) {
          setError(
            `Realtime connection closed (code ${code}${reason ? `: ${reason}` : ''}).`,
          );
          setStatus('error');
        }
      },
    });
  } catch (e) {
    setError(`Could not open realtime connection: ${errMsg(e)}`);
    setStatus('error');
    return;
  }

  try {
    const mic = await startPcmStream({
      onFrame: (pcm) => tx.appendAudioBase64(pcm16ToBase64(pcm)),
    });
    sessionRef.current = { kind: 'openai', openai: { tx, mic } };
  } catch (e) {
    setError(`Could not access microphone: ${errMsg(e)}`);
    setStatus('error');
    tx.close();
  }
}

interface StartAzureArgs extends StartArgs {
  endpoint: string;
}

async function startAzure(args: StartAzureArgs) {
  const {
    apiKey,
    endpoint,
    language,
    sessionRef,
    setStatus,
    setError,
    setFinalText,
    setPartialText,
  } = args;

  try {
    const azure = await startAzureSpeechTranscriber({
      apiKey,
      endpoint,
      ...(language ? { language } : {}),
      onOpen: () => setStatus('listening'),
      onPartial: (text) => {
        if (text) setStatus('speaking');
        setPartialText(text);
      },
      onCompleted: (text) => {
        setFinalText((prev) => (prev ? `${prev} ${text}`.trim() : text));
        setPartialText('');
        setStatus('listening');
      },
      onError: (msg) => {
        setError(msg);
        setStatus('error');
      },
      onClose: () => {
        // Session ended. If we're still in a non-terminal state, flip to
        // idle so the UI re-enables the Start button.
      },
    });
    sessionRef.current = { kind: 'azure', azure };
  } catch (e) {
    setError(`Could not start Azure Speech recognition: ${errMsg(e)}`);
    setStatus('error');
  }
}

interface StartWhisperLocalArgs {
  language: string | undefined;
  sessionRef: MutableRefObject<ActiveSession | null>;
  setStatus: (s: RealtimeStatus) => void;
  setError: (e: string | null) => void;
  setFinalText: (updater: (prev: string) => string) => void;
  setPartialText: (text: string) => void;
}

async function startWhisperLocal(args: StartWhisperLocalArgs) {
  const { language, sessionRef, setStatus, setError, setFinalText, setPartialText } =
    args;

  try {
    const whisperLocal = await startWhisperLocalTranscriber({
      ...(language ? { language } : {}),
      onOpen: () => setStatus('listening'),
      onCompleted: (text) => {
        if (!text) return;
        setStatus('listening');
        setFinalText((prev) => (prev ? `${prev} ${text}`.trim() : text));
        setPartialText('');
      },
      onError: (msg) => {
        setError(msg);
        setStatus('error');
      },
      onClose: () => {
        // Session ended; the caller's stop() will flip status to 'idle'.
      },
    });
    sessionRef.current = { kind: 'whisperLocal', whisperLocal };
  } catch (e) {
    setError(`Could not start local Whisper transcription: ${errMsg(e)}`);
    setStatus('error');
  }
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
