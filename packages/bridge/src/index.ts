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
  };

  target: {
    snapshot(): Promise<TargetSnapshot>;
    inject(req: InjectRequest): Promise<InjectResult>;
  };

  secrets: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
  };

  auth: {
    /**
     * Starts the GitHub OAuth Device Flow. Resolves once the user has
     * completed authentication in the browser and tokens are persisted.
     * The shell emits 'auth://device-flow' events with `DeviceFlowChallenge`
     * payloads while waiting.
     */
    signInWithGitHub(opts?: { scopes?: string[] }): Promise<GitHubAccount>;
    signOut(): Promise<void>;
    getAccount(): Promise<GitHubAccount | null>;
    getAccessToken(opts: { audience: TokenAudience }): Promise<AccessToken>;
    /**
     * Probes whether the current token is SSO-authorized for the given org
     * (e.g. 'microsoft'). When not, returns an `ssoUrl` the shell can open.
     */
    checkSsoAuthorization(org: string): Promise<SsoStatus>;
    onAccountChanged(cb: (a: GitHubAccount | null) => void): Unsubscribe;
    onDeviceFlowChallenge(cb: (c: DeviceFlowChallenge) => void): Unsubscribe;
  };

  audio?: {
    listInputDevices(): Promise<AudioDevice[]>;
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
  SecretsSet: 'secrets_set',
  SecretsGet: 'secrets_get',
  SecretsDelete: 'secrets_delete',
} as const;

export const TauriEvents = {
  DeviceFlowChallenge: 'auth://device-flow',
  AccountChanged: 'auth://account-changed',
} as const;

// ---------------------------------------------------------------------------
// Auth modes (BYO key vs. GitHub OAuth) — see plan §6.10.
// ---------------------------------------------------------------------------

export type AuthMode = 'apiKey' | 'github';

/**
 * Stable IDs for STT providers that accept a BYO API key.
 *
 * - `openai`        — OpenAI public API (api.openai.com).
 * - `azure`         — Azure Speech (Cognitive Services subscription key).
 * - `azureOpenAI`   — Azure OpenAI / Azure AI Foundry deployment. Requires
 *                     an additional `endpoint` URL (e.g.
 *                     `https://<resource>.openai.azure.com`) alongside the key.
 *                     See https://github.com/openai/openai-node `AzureOpenAI`.
 * - `deepgram`      — Deepgram.
 */
export type ApiKeyProviderId = 'openai' | 'azure' | 'azureOpenAI' | 'deepgram';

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
