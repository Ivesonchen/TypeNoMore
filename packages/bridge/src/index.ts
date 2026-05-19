/**
 * Native bridge contract — see voice-dictation-plan.md §6.9 / §6.10.
 *
 * The web app imports these types and calls them through a thin adapter
 * (`apps/web/src/bridge/tauriBridge.ts`). The Tauri shell implements the
 * matching `#[tauri::command]` handlers. Both sides MUST stay in sync.
 */

// ---------------------------------------------------------------------------
// Auth (GitHub OAuth Device Flow + SAML SSO)
// ---------------------------------------------------------------------------

export type TokenAudience = 'github-api' | 'github-models';

export interface GitHubAccount {
  /** GitHub login, e.g. 'xiaoqianchen_microsoft'. */
  login: string;
  id: number;
  name?: string;
  avatarUrl?: string;
  /** Scopes granted on the current access token. */
  scopes: string[];
  /** Orgs the token is currently SSO-authorized for, e.g. ['microsoft']. */
  ssoOrgs: string[];
}

export interface AccessToken {
  token: string;
  /** Unix epoch milliseconds. */
  expiresAt: number;
  audience: TokenAudience;
}

/**
 * Surfaced while the Device Flow is pending so the web app can render the
 * user_code and a "Open GitHub" button.
 */
export interface DeviceFlowChallenge {
  userCode: string;
  verificationUri: string;
  /** Unix epoch milliseconds when the device_code expires. */
  expiresAt: number;
  /** Polling interval in seconds, as returned by GitHub. */
  intervalSeconds: number;
}

export interface SsoStatus {
  authorized: boolean;
  /** Present only when authorized === false. */
  ssoUrl?: string;
}

// ---------------------------------------------------------------------------
// Permissions / hotkey / target / secrets / app — see plan §6.9
// ---------------------------------------------------------------------------

export type PermissionStatus = 'granted' | 'denied' | 'unknown';

export interface HotkeyHandle {
  id: string;
}

export type HotkeyMode = 'hold' | 'toggle';

export interface HotkeyEvent {
  handle: HotkeyHandle;
  phase: 'down' | 'up' | 'toggle-on' | 'toggle-off';
  /** Monotonic ms since hotkey registration. */
  at: number;
}

export interface TargetSnapshot {
  /** Opaque handle the shell uses to reidentify the target during inject. */
  handle: string;
  appBundleOrExe?: string;
  windowTitle?: string;
  isPasswordField: boolean;
  supportsAccessibilityInsert: boolean;
}

export type InjectMode = 'accessibility' | 'keystrokes' | 'clipboard';

export interface InjectRequest {
  target: TargetSnapshot;
  text: string;
  preferredMode?: InjectMode;
  /** ms between synthetic keystrokes when in 'keystrokes' mode. */
  keystrokeDelayMs?: number;
}

export interface InjectResult {
  modeUsed: InjectMode;
  charsInserted: number;
}

export interface AudioDevice {
  id: string;
  label: string;
  isDefault: boolean;
}

export type HudState =
  | { kind: 'hidden' }
  | { kind: 'idle' }
  | { kind: 'listening'; level: number }
  | { kind: 'transcribing' }
  | { kind: 'error'; message: string };

export type Unsubscribe = () => void;

// ---------------------------------------------------------------------------
// Top-level NativeBridge
// ---------------------------------------------------------------------------

export interface NativeBridge {
  permissions: {
    ensureMic(): Promise<PermissionStatus>;
    ensureAccessibility(): Promise<PermissionStatus>;
    openPrivacySettings(kind: 'mic' | 'accessibility'): Promise<void>;
  };

  hotkey: {
    register(accelerator: string, mode: HotkeyMode): Promise<HotkeyHandle>;
    unregister(handle: HotkeyHandle): Promise<void>;
    onEvent(cb: (e: HotkeyEvent) => void): Unsubscribe;
    /**
     * Fires when the user presses the hardcoded "start dictation" global
     * shortcut (currently `Ctrl+D`). Works system-wide — the app window
     * doesn't need to be focused.
     */
    onStartDictation(cb: () => void): Unsubscribe;
    /**
     * Fires when the user presses the hardcoded "stop dictation" global
     * shortcut (currently `Alt+S`).
     */
    onStopDictation(cb: () => void): Unsubscribe;
  };

  target: {
    snapshot(): Promise<TargetSnapshot>;
    inject(req: InjectRequest): Promise<InjectResult>;
  };

  injection: {
    /**
     * Synthesises keystrokes that type `text` into whichever window
     * currently has keyboard focus on the user's desktop. Used by the
     * dictation flow to land transcribed text directly in the focused
     * input field (e.g. Notepad, a browser textbox, Word).
     *
     * Only inject **final** transcript segments; partials would require
     * backspacing to correct as the recogniser refines them.
     */
    typeText(text: string): Promise<void>;
  };

  secrets: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
  };

  auth: {
    /**
     * Starts GitHub sign-in by spawning the bundled `copilot` CLI's
     * Device Flow. Resolves once the user has completed authentication in
     * the browser and the CLI has persisted the token to
     * `~/.copilot/config.json`. The shell emits 'auth://device-flow' events
     * with `DeviceFlowChallenge` payloads while waiting.
     *
     * The renderer never sees the GitHub token — it lives inside the CLI's
     * config + the OS credential store. Mirrors Cat Claw's approach (see
     * `electron/backend/copilot/provider.ts::login`).
     *
     * NOTE: `opts.scopes` is ignored — the bundled Copilot CLI picks the
     * scopes it needs. Kept in the signature for backward compatibility.
     */
    signInWithGitHub(opts?: { scopes?: string[] }): Promise<GitHubAccount>;
    signOut(): Promise<void>;
    getAccount(): Promise<GitHubAccount | null>;
    /**
     * @deprecated In CLI-backed mode the renderer cannot read the GitHub
     * token. Calls now reject with an `Unsupported` error. To use Copilot
     * models, invoke them through the (forthcoming) `bridge.copilot`
     * surface, which proxies through the CLI subprocess.
     */
    getAccessToken(opts: { audience: TokenAudience }): Promise<AccessToken>;
    /**
     * @deprecated SAML SSO is enforced by the Copilot CLI on the request
     * path; an in-app probe is no longer meaningful. Returns
     * `{ authorized: true }` so existing callers don't break.
     */
    checkSsoAuthorization(org: string): Promise<SsoStatus>;
    onAccountChanged(cb: (a: GitHubAccount | null) => void): Unsubscribe;
    onDeviceFlowChallenge(cb: (c: DeviceFlowChallenge) => void): Unsubscribe;
  };

  audio?: {
    listInputDevices(): Promise<AudioDevice[]>;
  };

  copilot: {
    /**
     * Reports whether the user is signed in to the bundled Copilot CLI and
     * whether we can locate the binary. Cheap; safe to call on every render.
     */
    status(): Promise<CopilotStatus>;
    /**
     * Runs `copilot -p <prompt> --silent --no-color --allow-all-tools
     * --deny-tool=*` and returns the model's reply. Tools are denied so the
     * call is pure text-in / text-out, suitable for dictation post-processing
     * and other untrusted-input scenarios.
     *
     * Throws `CopilotError` (`{ kind, message }`) on failure — most commonly
     * `NotSignedIn` when the user hasn't completed sign-in yet.
     */
    complete(req: CopilotCompleteRequest): Promise<CopilotCompleteResponse>;
  };

  whisper: {
    /**
     * Reports whether the local whisper.cpp sidecar (binary + active
     * model) is reachable on disk. Cheap; safe to call on every render
     * of the settings panel.
     */
    status(): Promise<WhisperStatus>;
    /**
     * Transcribes a short PCM16 chunk locally via the bundled
     * `whisper-server` HTTP sidecar. The chunk should be no longer than
     * ~30s; the renderer drives streaming by submitting overlapping or
     * sequential chunks every few seconds.
     *
     * Throws `WhisperError` (`{ kind, message }`) on failure.
     */
    transcribe(req: WhisperTranscribeRequest): Promise<WhisperTranscribeResponse>;
    /** Lists all known models with their installed/active state. */
    listModels(): Promise<WhisperModelInfo[]>;
    /**
     * Sets the model the next transcribe call will use. Fails if the
     * model isn't installed (call `downloadModel` first).
     */
    setActiveModel(id: string): Promise<void>;
    /**
     * Downloads a model into the app-data directory. Emits
     * `WhisperDownloadProgress` events while the download runs; the
     * Promise resolves once the file is fully written and validated.
     */
    downloadModel(id: string): Promise<void>;
    /** Lists the available compute runtimes (CPU + downloadable accelerators). */
    listComputeModes(): Promise<WhisperComputeInfo[]>;
    /**
     * Sets which compute runtime the next transcribe call will use.
     * Fails if the runtime isn't installed (call `downloadComputeRuntime`).
     */
    setActiveCompute(id: string): Promise<void>;
    /**
     * Downloads + extracts a compute runtime (e.g. the CUDA build) into
     * the app-data directory. Same event channel as model downloads, but
     * the `kind` field is `'runtime'`.
     */
    downloadComputeRuntime(id: string): Promise<void>;
    /**
     * Subscribes to download-progress events for any active download
     * (model **or** runtime). Inspect the `kind` field to distinguish.
     */
    onDownloadProgress(cb: (e: WhisperDownloadProgress) => void): Unsubscribe;
  };

  app: {
    setAutoLaunch(enabled: boolean): Promise<void>;
    showHud(state: HudState): Promise<void>;
    quit(): Promise<void>;
  };
}

// ---------------------------------------------------------------------------
// Tauri command names — single source of truth shared by web + Rust.
// Keep these in sync with `apps/shell-tauri/src/commands.rs`.
// ---------------------------------------------------------------------------

export const TauriCommands = {
  AuthSignInWithGitHub: 'auth_sign_in_with_github',
  AuthSignOut: 'auth_sign_out',
  AuthGetAccount: 'auth_get_account',
  AuthGetAccessToken: 'auth_get_access_token',
  AuthCheckSso: 'auth_check_sso',
  CopilotComplete: 'copilot_complete',
  CopilotStatus: 'copilot_status',
  SecretsSet: 'secrets_set',
  SecretsGet: 'secrets_get',
  SecretsDelete: 'secrets_delete',
  WhisperTranscribe: 'whisper_transcribe',
  WhisperStatus: 'whisper_status',
  WhisperListModels: 'whisper_list_models',
  WhisperSetActiveModel: 'whisper_set_active_model',
  WhisperDownloadModel: 'whisper_download_model',
  WhisperListComputeModes: 'whisper_list_compute_modes',
  WhisperSetActiveCompute: 'whisper_set_active_compute',
  WhisperDownloadComputeRuntime: 'whisper_download_compute_runtime',
  InjectText: 'inject_text',
} as const;

export const TauriEvents = {
  DeviceFlowChallenge: 'auth://device-flow',
  AccountChanged: 'auth://account-changed',
  WhisperDownloadProgress: 'whisper://download-progress',
  HotkeyStartDictation: 'hotkey://start-dictation',
  HotkeyStopDictation: 'hotkey://stop-dictation',
} as const;

// ---------------------------------------------------------------------------
// Auth modes (BYO key vs. GitHub OAuth) — see plan §6.10.
// ---------------------------------------------------------------------------

export type AuthMode = 'apiKey' | 'github';

// ---------------------------------------------------------------------------
// Copilot inference (bundled `copilot` CLI, non-interactive `-p` mode)
// ---------------------------------------------------------------------------

export interface CopilotCompleteRequest {
  prompt: string;
  /** Optional model name; forwarded as `--model`. */
  model?: string;
}

export interface CopilotCompleteResponse {
  /** Trimmed stdout from the CLI (the model's reply). */
  text: string;
  /** Tail of stderr; useful for surfacing CLI warnings during dev. */
  diagnostics?: string;
}

export interface CopilotStatus {
  authenticated: boolean;
  cliAvailable: boolean;
  login?: string;
  cliPath?: string;
}

/**
 * Stable IDs for STT providers.
 *
 * - `whisperLocal` — Local whisper.cpp (`ggml-base.en`) shipped inside the
 *                    desktop app. No API key, no network. Default for users
 *                    who only have a GitHub Copilot subscription (the
 *                    Copilot API itself does not expose any speech endpoint).
 * - `openai`       — OpenAI public API (api.openai.com).
 * - `azure`        — Azure Speech (Cognitive Services subscription key).
 * - `azureOpenAI`  — Azure OpenAI / Azure AI Foundry deployment. Requires
 *                    an additional `endpoint` URL (e.g.
 *                    `https://<resource>.openai.azure.com`) alongside the key.
 *                    See https://github.com/openai/openai-node `AzureOpenAI`.
 * - `deepgram`     — Deepgram.
 */
export type ApiKeyProviderId =
  | 'whisperLocal'
  | 'openai'
  | 'azure'
  | 'azureOpenAI'
  | 'deepgram';

/** Providers that don't require a saved API key (free / built-in). */
export const KEYLESS_PROVIDERS: readonly ApiKeyProviderId[] = ['whisperLocal'];

/** True if the provider has no API key (and thus no keychain entry). */
export function providerIsKeyless(id: ApiKeyProviderId): boolean {
  return KEYLESS_PROVIDERS.includes(id);
}

/** Builds the keychain key used by `bridge.secrets` for a given provider. */
export function apiKeySecretName(providerId: ApiKeyProviderId): string {
  return `stt.${providerId}.apiKey`;
}

/**
 * Builds the keychain key used to store the endpoint URL for providers that
 * need one (currently just `azureOpenAI`). The endpoint isn't strictly
 * secret, but storing it next to the key keeps both pieces of credential
 * configuration in the same place and removes a class of cross-origin /
 * tenant-mixup bugs.
 */
export function apiKeyEndpointSecretName(providerId: ApiKeyProviderId): string {
  return `stt.${providerId}.endpoint`;
}

/** Provider IDs that require an endpoint URL in addition to the API key. */
export const PROVIDERS_REQUIRING_ENDPOINT: readonly ApiKeyProviderId[] = [
  'azure',
  'azureOpenAI',
];

/** True if the given provider needs a user-supplied endpoint URL. */
export function providerRequiresEndpoint(id: ApiKeyProviderId): boolean {
  return PROVIDERS_REQUIRING_ENDPOINT.includes(id);
}

// ---------------------------------------------------------------------------
// Local Whisper (whisper.cpp `ggml-base.en` shipped as a sidecar)
// ---------------------------------------------------------------------------

export interface WhisperTranscribeRequest {
  /** Base64-encoded little-endian PCM16 mono samples. */
  pcmBase64: string;
  /** Sample rate of the input PCM, in Hz. Whisper expects 16000. */
  sampleRate: number;
  /** Optional language hint (e.g. `'en'`). Defaults to `'en'`. */
  language?: string;
}

export interface WhisperTranscribeResponse {
  /** Recognised text, trimmed. */
  text: string;
}

export interface WhisperStatus {
  /** True once both binary and the **active** model are reachable on disk. */
  available: boolean;
  binaryPath?: string;
  /** Path to the currently-active model file, if installed. */
  activeModelPath?: string;
  /** Stable id of the active model (e.g. `'base.en'`). */
  activeModelId: string;
  /** Stable id of the active compute runtime (`'cpu'` | `'cuda'`). */
  activeCompute: string;
  /** True if the persistent whisper-server is up and ready for the active model/runtime. */
  serverReady: boolean;
  /** Set when either probe failed; surfaces the cause to the UI. */
  error?: string;
}

export interface WhisperModelInfo {
  /** Stable id used in bridge calls. */
  id: string;
  displayName: string;
  description: string;
  /** Expected on-disk size in bytes. */
  sizeBytes: number;
  /** True if this model ships with the installer. */
  bundled: boolean;
  /** True if the model file is currently on disk (bundled or downloaded). */
  installed: boolean;
  /** True if a download is currently in flight for this model. */
  downloading: boolean;
  /** True if this is the model the next transcribe call will use. */
  isActive: boolean;
  /** Resolved path to the installed file (bundled or app-data). */
  installedPath?: string;
}

export interface WhisperComputeInfo {
  /** Stable id (`'cpu'` | `'cuda'`). */
  id: string;
  displayName: string;
  description: string;
  /** True if no download is required (`cpu` ships with the installer). */
  bundled: boolean;
  /** True if the runtime binaries are reachable on disk. */
  installed: boolean;
  /** True if a runtime download is currently in flight. */
  downloading: boolean;
  /** True if this is the runtime the next transcribe call will use. */
  isActive: boolean;
  /** Size of the download zip in bytes; `0` for bundled runtimes. */
  sizeBytes: number;
}

export interface WhisperDownloadProgress {
  /** `'model'` for weights downloads, `'runtime'` for compute-runtime zips. */
  kind: 'model' | 'runtime' | string;
  /** Model id (e.g. `'medium.en'`) or runtime id (e.g. `'cuda'`). */
  assetId: string;
  bytesDownloaded: number;
  totalBytes: number;
  /** `'downloading'` | `'completed'` | `'failed'`. */
  phase: string;
  error?: string;
}
