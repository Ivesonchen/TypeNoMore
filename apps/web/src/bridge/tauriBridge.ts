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
      onStartDictation: (cb) => {
        let unsub: Unsubscribe = () => {};
        subscribe<unknown>(TauriEvents.HotkeyStartDictation, () => cb()).then(
          (u) => {
            unsub = u;
          },
        );
        return () => unsub();
      },
      onStopDictation: (cb) => {
        let unsub: Unsubscribe = () => {};
        subscribe<unknown>(TauriEvents.HotkeyStopDictation, () => cb()).then(
          (u) => {
            unsub = u;
          },
        );
        return () => unsub();
      },
    },
    target: {
      snapshot: todo('target.snapshot'),
      inject: todo('target.inject'),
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
      onAccountChanged: (cb) => {
        let unsub: Unsubscribe = () => {};
        subscribe<GitHubAccount | null>(TauriEvents.AccountChanged, cb).then(
          (u) => {
            unsub = u;
          },
        );
        return () => unsub();
      },
      onDeviceFlowChallenge: (cb) => {
        let unsub: Unsubscribe = () => {};
        subscribe<DeviceFlowChallenge>(TauriEvents.DeviceFlowChallenge, cb).then(
          (u) => {
            unsub = u;
          },
        );
        return () => unsub();
      },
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
      onDownloadProgress: (cb) => {
        let unsub: Unsubscribe = () => {};
        subscribe<WhisperDownloadProgress>(
          TauriEvents.WhisperDownloadProgress,
          cb,
        ).then((u) => {
          unsub = u;
        });
        return () => unsub();
      },
    },
    app: {
      setAutoLaunch: todo('app.setAutoLaunch'),
      showHud: todo('app.showHud'),
      quit: todo('app.quit'),
    },
  };
}

export const bridge: NativeBridge = createTauriBridge();
