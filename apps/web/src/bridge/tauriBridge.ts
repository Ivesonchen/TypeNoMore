/**
 * Browser-side adapter that fulfils the `NativeBridge` contract by forwarding
 * to Tauri commands / events. When the page is opened outside Tauri (plain
 * `vite dev` in a browser), it falls back to a stub that throws on shell-only
 * methods so the UI still renders.
 */

import type {
  AccessToken,
  CopilotCompleteRequest,
  CopilotCompleteResponse,
  CopilotStatus,
  DeviceFlowChallenge,
  GitHubAccount,
  NativeBridge,
  SsoStatus,
  TokenAudience,
  Unsubscribe,
  WhisperComputeInfo,
  WhisperDownloadProgress,
  WhisperModelInfo,
  WhisperStatus,
  WhisperTranscribeRequest,
  WhisperTranscribeResponse,
} from '@voice-dictation/bridge';
import { TauriCommands, TauriEvents } from '@voice-dictation/bridge';

type InvokeFn = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;
type ListenFn = <T>(
  event: string,
  cb: (e: { payload: T }) => void,
) => Promise<() => void>;

interface TauriRuntime {
  invoke: InvokeFn;
  listen: ListenFn;
}

let runtimePromise: Promise<TauriRuntime | null> | null = null;

function loadRuntime(): Promise<TauriRuntime | null> {
  if (runtimePromise) return runtimePromise;
  runtimePromise = (async () => {
    // `__TAURI_INTERNALS__` is injected by the Tauri webview at runtime.
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
      return null;
    }
    const [{ invoke }, { listen }] = await Promise.all([
      import('@tauri-apps/api/core'),
      import('@tauri-apps/api/event'),
    ]);
    return { invoke: invoke as InvokeFn, listen: listen as ListenFn };
  })();
  return runtimePromise;
}

export function isInTauri(): boolean {
  return (
    typeof window !== 'undefined' && '__TAURI_INTERNALS__' in (window as object)
  );
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const rt = await loadRuntime();
  if (!rt) {
    throw new Error(
      `Bridge command '${cmd}' is only available inside the Tauri shell. ` +
        `Run 'npm run tauri:dev' to use it.`,
    );
  }
  return rt.invoke<T>(cmd, args);
}

async function subscribe<T>(
  event: string,
  cb: (payload: T) => void,
): Promise<Unsubscribe> {
  const rt = await loadRuntime();
  if (!rt) return () => {};
  const unlisten = await rt.listen<T>(event, (e) => cb(e.payload));
  return () => unlisten();
}

/**
 * Synchronous wrapper around `subscribe()` that returns an `Unsubscribe`
 * immediately. The real Tauri listener registration happens asynchronously
 * inside; if the caller invokes the returned cleanup function **before**
 * the async registration finishes, we record the intent and run the real
 * unsubscribe as soon as it resolves.
 *
 * This matters under React.StrictMode (and any other "mount → unmount →
 * mount" sequence) where the first cleanup runs while the subscribe
 * promise is still pending. Without this dance the old-style
 * `let unsub = () => {}; subscribe(...).then(u => unsub = u); return () => unsub();`
 * pattern silently leaks listeners — the cleanup runs against the no-op
 * placeholder, then the real subscription resolves and stays alive
 * forever. Subsequent mounts pile on more listeners; each external event
 * then fires every callback registered across all mounts, producing
 * duplicated work (e.g. two transcription sessions sharing one mic).
 */
function subscribeWithCleanup<T>(
  event: string,
  cb: (payload: T) => void,
): Unsubscribe {
  let cancelled = false;
  let actualUnsub: Unsubscribe | null = null;
  subscribe<T>(event, cb).then((u) => {
    if (cancelled) {
      u();
    } else {
      actualUnsub = u;
    }
  });
  return () => {
    cancelled = true;
    if (actualUnsub) actualUnsub();
  };
}

/**
 * Returns a NativeBridge-shaped object. Methods we haven't implemented yet
 * throw a clear "not yet implemented" error so the UI fails loudly rather
 * than silently no-oping.
 */
export function createTauriBridge(): NativeBridge {
  const todo = (name: string) => () => {
    throw new Error(`bridge.${name} is not yet implemented (see plan §6).`);
  };

  return {
    permissions: {
      ensureMic: todo('permissions.ensureMic'),
      ensureAccessibility: todo('permissions.ensureAccessibility'),
      openPrivacySettings: todo('permissions.openPrivacySettings'),
    },
    hotkey: {
      register: todo('hotkey.register'),
      unregister: todo('hotkey.unregister'),
      onEvent: () => () => {},
      onStartDictation: (cb) =>
        subscribeWithCleanup<unknown>(TauriEvents.HotkeyStartDictation, () =>
          cb(),
        ),
      onStopDictation: (cb) =>
        subscribeWithCleanup<unknown>(TauriEvents.HotkeyStopDictation, () =>
          cb(),
        ),
    },
    target: {
      snapshot: todo('target.snapshot'),
      inject: todo('target.inject'),
    },
    injection: {
      typeText: (text: string) =>
        invoke<void>(TauriCommands.InjectText, { text }),
    },
    secrets: {
      set: (key, value) =>
        invoke<void>(TauriCommands.SecretsSet, { key, value }),
      get: (key) => invoke<string | null>(TauriCommands.SecretsGet, { key }),
      delete: (key) => invoke<void>(TauriCommands.SecretsDelete, { key }),
    },
    auth: {
      signInWithGitHub: (opts) =>
        invoke<GitHubAccount>(TauriCommands.AuthSignInWithGitHub, {
          scopes: opts?.scopes ?? null,
        }),
      signOut: () => invoke<void>(TauriCommands.AuthSignOut),
      getAccount: () =>
        invoke<GitHubAccount | null>(TauriCommands.AuthGetAccount),
      getAccessToken: (opts: { audience: TokenAudience }) =>
        invoke<AccessToken>(TauriCommands.AuthGetAccessToken, {
          audience: opts.audience,
        }),
      checkSsoAuthorization: (org: string) =>
        invoke<SsoStatus>(TauriCommands.AuthCheckSso, { org }),
      onAccountChanged: (cb) =>
        subscribeWithCleanup<GitHubAccount | null>(
          TauriEvents.AccountChanged,
          cb,
        ),
      onDeviceFlowChallenge: (cb) =>
        subscribeWithCleanup<DeviceFlowChallenge>(
          TauriEvents.DeviceFlowChallenge,
          cb,
        ),
    },
    copilot: {
      status: () => invoke<CopilotStatus>(TauriCommands.CopilotStatus),
      complete: (req: CopilotCompleteRequest) =>
        invoke<CopilotCompleteResponse>(TauriCommands.CopilotComplete, {
          request: req,
        }),
    },
    whisper: {
      status: () => invoke<WhisperStatus>(TauriCommands.WhisperStatus),
      transcribe: (req: WhisperTranscribeRequest) =>
        invoke<WhisperTranscribeResponse>(TauriCommands.WhisperTranscribe, {
          request: req,
        }),
      listModels: () =>
        invoke<WhisperModelInfo[]>(TauriCommands.WhisperListModels),
      setActiveModel: (id: string) =>
        invoke<void>(TauriCommands.WhisperSetActiveModel, { id }),
      downloadModel: (id: string) =>
        invoke<void>(TauriCommands.WhisperDownloadModel, { id }),
      listComputeModes: () =>
        invoke<WhisperComputeInfo[]>(TauriCommands.WhisperListComputeModes),
      setActiveCompute: (id: string) =>
        invoke<void>(TauriCommands.WhisperSetActiveCompute, { id }),
      downloadComputeRuntime: (id: string) =>
        invoke<void>(TauriCommands.WhisperDownloadComputeRuntime, { id }),
      onDownloadProgress: (cb) =>
        subscribeWithCleanup<WhisperDownloadProgress>(
          TauriEvents.WhisperDownloadProgress,
          cb,
        ),
    },
    app: {
      setAutoLaunch: todo('app.setAutoLaunch'),
      showHud: todo('app.showHud'),
      quit: todo('app.quit'),
    },
  };
}

export const bridge: NativeBridge = createTauriBridge();
