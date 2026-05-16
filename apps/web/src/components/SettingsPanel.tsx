/**
 * Settings panel — the second view of the app.
 *
 * Sections (top→bottom):
 *   - GitHub Connection: sign-in (Device Flow) + Copilot model selector.
 *   - Transcription Provider: STT provider + API key (saved to OS keychain).
 *   - Audio Input: device selector + live input-level meter.
 *   - Keyboard Shortcuts: read-only display until hotkey bridge lands.
 *   - Feature Toggles: localStorage-backed booleans.
 *
 * All side effects flow through the same hooks the old card layout used,
 * so wiring (Tauri commands, keychain, Copilot CLI) is unchanged.
 */

import { useEffect, useState } from 'react';
import {
  providerIsKeyless,
  type ApiKeyProviderId,
  type WhisperComputeInfo,
  type WhisperDownloadProgress,
  type WhisperModelInfo,
} from '@voice-dictation/bridge';
import {
  CheckCircleIcon,
  ChevronDownIcon,
  CloseIcon,
  GitHubIcon,
  PlayCircleIcon,
  SettingsIcon,
  StopCircleIcon,
} from './Icon';
import { useGitHubAuth } from '../auth/useGitHubAuth';
import { useApiKey } from '../auth/useApiKey';
import { useAudioInputDevices } from '../hooks/useAudioInputDevices';
import { useMicLevel } from '../hooks/useMicLevel';
import { bridge } from '../bridge/tauriBridge';

const COPILOT_MODELS = [
  'GPT-4o',
  'Claude 3.5 Sonnet',
  'GPT-4 Turbo',
] as const;
type CopilotModel = (typeof COPILOT_MODELS)[number];

const PROVIDER_LABELS: Record<ApiKeyProviderId, string> = {
  whisperLocal: 'Local Whisper (recommended)',
  openai: 'OpenAI Whisper',
  azure: 'Azure Speech',
  azureOpenAI: 'Azure OpenAI',
  deepgram: 'Deepgram',
};

const PROVIDER_HINTS: Record<ApiKeyProviderId, string> = {
  whisperLocal:
    'Runs the ggml-base.en model locally via the bundled whisper.cpp ' +
    'binary. No API key, no network, English-only. ~3 s latency per chunk.',
  openai: 'Starts with "sk-…". Get one at platform.openai.com/api-keys.',
  azure:
    'Azure AI Speech subscription key + region endpoint (Azure Portal → ' +
    'Speech resource → Keys and Endpoint).',
  azureOpenAI:
    'Azure OpenAI / Foundry deployment. Provide both the resource endpoint ' +
    'URL and the API key.',
  deepgram: 'API key from console.deepgram.com (not yet wired up).',
};

const COPILOT_MODEL_KEY = 'settings.copilotModel';
const AUDIO_DEVICE_KEY = 'settings.audioInputDeviceId';
const FEATURE_FLAGS_KEY = 'settings.featureFlags.v1';

interface FeatureFlags {
  autoPunctuation: boolean;
  smartCapitalization: boolean;
  voiceCommands: boolean;
}

const DEFAULT_FLAGS: FeatureFlags = {
  autoPunctuation: true,
  smartCapitalization: false,
  voiceCommands: false,
};

function readModel(): CopilotModel {
  try {
    const v = localStorage.getItem(COPILOT_MODEL_KEY);
    if (v && (COPILOT_MODELS as readonly string[]).includes(v))
      return v as CopilotModel;
  } catch {
    // ignore — non-persistent fallback is fine
  }
  return COPILOT_MODELS[0];
}

function readDeviceId(): string | undefined {
  try {
    return localStorage.getItem(AUDIO_DEVICE_KEY) ?? undefined;
  } catch {
    return undefined;
  }
}

function readFlags(): FeatureFlags {
  try {
    const raw = localStorage.getItem(FEATURE_FLAGS_KEY);
    if (!raw) return DEFAULT_FLAGS;
    const parsed = JSON.parse(raw) as Partial<FeatureFlags>;
    return { ...DEFAULT_FLAGS, ...parsed };
  } catch {
    return DEFAULT_FLAGS;
  }
}

interface Props {
  provider: ApiKeyProviderId;
  onChangeProvider: (id: ApiKeyProviderId) => void;
  onClose: () => void;
}

export function SettingsPanel({ provider, onChangeProvider, onClose }: Props) {
  const auth = useGitHubAuth({ enabled: true });
  const { devices } = useAudioInputDevices();
  const [deviceId, setDeviceId] = useState<string | undefined>(readDeviceId);
  const [model, setModel] = useState<CopilotModel>(readModel);
  const [flags, setFlags] = useState<FeatureFlags>(readFlags);

  // Persist selections.
  useEffect(() => {
    try {
      localStorage.setItem(COPILOT_MODEL_KEY, model);
    } catch {
      // ignore
    }
  }, [model]);
  useEffect(() => {
    try {
      if (deviceId) localStorage.setItem(AUDIO_DEVICE_KEY, deviceId);
    } catch {
      // ignore
    }
  }, [deviceId]);
  useEffect(() => {
    try {
      localStorage.setItem(FEATURE_FLAGS_KEY, JSON.stringify(flags));
    } catch {
      // ignore
    }
  }, [flags]);

  // Live input-level for the meter — only sampled while this panel is open.
  const level = useMicLevel({ deviceId, enabled: true });
  const levelActive = level !== null && level > 0.02;

  const toggleFlag = (key: keyof FeatureFlags) =>
    setFlags((f) => ({ ...f, [key]: !f[key] }));

  const resetDefaults = () => {
    setModel(COPILOT_MODELS[0]);
    setFlags(DEFAULT_FLAGS);
  };

  return (
    <div className="settings-root">
      <div className="settings-panel">
        <header className="settings-header" data-tauri-drag-region>
          <div className="settings-header__title" data-tauri-drag-region>
            <SettingsIcon size={20} />
            Settings
          </div>
          <button
            type="button"
            className="icon-btn icon-btn--close"
            onClick={onClose}
            aria-label="Close settings"
            data-tauri-drag-region="false"
          >
            <CloseIcon size={20} />
          </button>
        </header>

        <div className="settings-body">
          <section>
            <h3 className="settings-section__label">GitHub Connection</h3>
            <div className="settings-card">
              {!auth.account && !auth.challenge && (
                <div className="settings-row">
                  <div className="settings-row__lead">
                    <div className="gh-square">
                      <GitHubIcon size={26} />
                    </div>
                    <div>
                      <div className="settings-row__title">
                        Connect your GitHub
                      </div>
                      <div className="settings-row__sub">
                        Sign in to use GitHub Copilot for transcription and
                        post-processing.
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-primary"
                    onClick={auth.signIn}
                    disabled={auth.busy}
                  >
                    {auth.busy ? 'Waiting…' : 'Connect Account'}
                  </button>
                </div>
              )}

              {auth.challenge && !auth.account && (
                <div>
                  <div className="settings-row__sub" style={{ marginBottom: 6 }}>
                    A browser tab should have opened.{' '}
                    <a
                      href={auth.challenge.verificationUri}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {auth.challenge.verificationUri}
                    </a>
                  </div>
                  <div className="device-code">{auth.challenge.userCode}</div>
                  <div className="settings-row__sub">
                    Code expires in ~
                    {Math.max(
                      0,
                      Math.round(
                        (auth.challenge.expiresAt - Date.now()) / 60_000,
                      ),
                    )}{' '}
                    min. Polling GitHub every {auth.challenge.intervalSeconds}s.
                  </div>
                </div>
              )}

              {auth.account && (
                <div className="settings-row">
                  <div className="settings-account">
                    {auth.account.avatarUrl && (
                      <img src={auth.account.avatarUrl} alt="" />
                    )}
                    <div>
                      <div className="settings-row__title">
                        {auth.account.name ?? auth.account.login}
                      </div>
                      <div className="settings-account__login">
                        @{auth.account.login} · Connected via Copilot CLI
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn-secondary"
                    onClick={auth.signOut}
                    disabled={auth.busy}
                  >
                    Sign out
                  </button>
                </div>
              )}

              {auth.error && <div className="banner">{auth.error}</div>}

              <div className="field" style={{ marginTop: 18 }}>
                <label className="field__label" htmlFor="copilot-model">
                  Copilot Model
                </label>
                <div className="select-wrap">
                  <select
                    id="copilot-model"
                    className="select"
                    value={model}
                    onChange={(e) => setModel(e.target.value as CopilotModel)}
                  >
                    {COPILOT_MODELS.map((m) => (
                      <option key={m} value={m}>
                        {m}
                      </option>
                    ))}
                  </select>
                  <ChevronDownIcon size={20} />
                </div>
              </div>
            </div>
          </section>

          <section>
            <h3 className="settings-section__label">Transcription Provider</h3>
            <div className="settings-card">
              <TranscriptionProviderCard
                provider={provider}
                onChangeProvider={onChangeProvider}
              />
            </div>
          </section>

          {provider === 'whisperLocal' && (
            <section>
              <h3 className="settings-section__label">Whisper Model</h3>
              <div className="settings-card">
                <WhisperModelCard />
              </div>
            </section>
          )}

          {provider === 'whisperLocal' && (
            <section>
              <h3 className="settings-section__label">Compute Acceleration</h3>
              <div className="settings-card">
                <WhisperComputeCard />
              </div>
            </section>
          )}

          <section>
            <h3 className="settings-section__label">Audio Input</h3>
            <div className="settings-card">
              <div className="field">
                <label className="field__label" htmlFor="audio-device">
                  Input Device
                </label>
                <div className="select-wrap">
                  <select
                    id="audio-device"
                    className="select"
                    value={deviceId ?? ''}
                    onChange={(e) => setDeviceId(e.target.value || undefined)}
                  >
                    <option value="">System default</option>
                    {devices.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {d.label}
                      </option>
                    ))}
                  </select>
                  <ChevronDownIcon size={20} />
                </div>
              </div>

              <div style={{ marginTop: 16 }}>
                <div
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    marginBottom: 6,
                  }}
                >
                  <span className="level__label">Input Level</span>
                  <span
                    className={`level__status${
                      levelActive ? '' : ' level__status--idle'
                    }`}
                  >
                    <span className="level__status-dot" />
                    {levelActive ? 'Active' : 'Idle'}
                  </span>
                </div>
                <LevelBars level={level ?? 0} />
              </div>
            </div>
          </section>

          <section>
            <h3 className="settings-section__label">Keyboard Shortcuts</h3>
            <div className="shortcuts-grid">
              <div className="shortcut-card">
                <div className="shortcut-card__row">
                  <PlayCircleIcon size={20} className="accent" />
                </div>
                <div>
                  <div className="shortcut-card__label">Start Dictation</div>
                  <div className="shortcut-card__keys">
                    <kbd>Ctrl</kbd>
                    <kbd>D</kbd>
                  </div>
                </div>
              </div>
              <div className="shortcut-card">
                <div className="shortcut-card__row">
                  <StopCircleIcon size={20} className="danger" />
                </div>
                <div>
                  <div className="shortcut-card__label">Stop Dictation</div>
                  <div className="shortcut-card__keys">
                    <kbd>Alt</kbd>
                    <kbd>S</kbd>
                  </div>
                </div>
              </div>
            </div>
          </section>

          <section>
            <div className="toggle-row">
              <ToggleChip
                label="Auto-Punctuation"
                on={flags.autoPunctuation}
                onClick={() => toggleFlag('autoPunctuation')}
              />
              <ToggleChip
                label="Smart Capitalization"
                on={flags.smartCapitalization}
                onClick={() => toggleFlag('smartCapitalization')}
              />
              <ToggleChip
                label="Voice Commands"
                on={flags.voiceCommands}
                onClick={() => toggleFlag('voiceCommands')}
              />
            </div>
          </section>
        </div>

        <footer className="settings-footer">
          <div className="settings-footer__user">
            {auth.account?.avatarUrl ? (
              <img src={auth.account.avatarUrl} alt="" />
            ) : (
              <div
                className="gh-square"
                style={{ width: 32, height: 32, borderRadius: 8 }}
              >
                <GitHubIcon size={18} />
              </div>
            )}
            <div style={{ display: 'flex', flexDirection: 'column' }}>
              <span className="settings-footer__name">
                {auth.account?.name ?? auth.account?.login ?? 'Not signed in'}
              </span>
              <span className="settings-footer__plan">
                {auth.account ? 'GitHub Copilot' : 'Free'}
              </span>
            </div>
          </div>
          <div className="settings-footer__actions">
            <button
              type="button"
              className="btn-secondary"
              onClick={resetDefaults}
            >
              Reset Defaults
            </button>
            <button type="button" className="btn-primary" onClick={onClose}>
              Done
            </button>
          </div>
        </footer>
      </div>
    </div>
  );
}

function LevelBars({ level }: { level: number }) {
  // 5 segments; each lights up when the level crosses its threshold.
  const segments = [0.1, 0.25, 0.4, 0.6, 0.8];
  return (
    <div className="level__bars" aria-hidden>
      {segments.map((threshold, i) => (
        <div
          key={i}
          className={`level__bar${level >= threshold ? ' active' : ''}`}
          style={{ flex: '1 1 0' }}
        />
      ))}
    </div>
  );
}

function ToggleChip({
  label,
  on,
  onClick,
}: {
  label: string;
  on: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`toggle-chip${on ? ' toggle-chip--on' : ''}`}
      onClick={onClick}
      aria-pressed={on}
    >
      {on ? <CheckCircleIcon size={16} /> : <span className="toggle-chip__dot" />}
      {label}
    </button>
  );
}

/**
 * Inline STT-provider card: selects which provider's key to use for live
 * transcription, shows whether one is saved, and lets the user paste a new
 * key. The key value is written straight to the OS keychain via
 * `bridge.secrets.set` (inside `useApiKey`) and never held in React state.
 */
function TranscriptionProviderCard({
  provider,
  onChangeProvider,
}: {
  provider: ApiKeyProviderId;
  onChangeProvider: (id: ApiKeyProviderId) => void;
}) {
  const keyless = providerIsKeyless(provider);
  // `useApiKey` is safe to call for keyless providers — it just reads a
  // non-existent keychain entry and returns `hasKey: false`. We just don't
  // render its UI in that case.
  const { hasKey, endpoint, needsEndpoint, busy, error, save, clear } =
    useApiKey(provider);
  const [draft, setDraft] = useState('');
  const [endpointDraft, setEndpointDraft] = useState('');
  const [reveal, setReveal] = useState(false);

  // Keep endpoint input in sync with saved value when the provider changes.
  useEffect(() => {
    setEndpointDraft(needsEndpoint ? endpoint ?? '' : '');
  }, [provider, needsEndpoint, endpoint]);

  const canSave =
    !busy && !!draft.trim() && (!needsEndpoint || !!endpointDraft.trim());

  const onSave = async () => {
    await save(draft, needsEndpoint ? endpointDraft : undefined);
    setDraft('');
  };

  return (
    <>
      <div className="field">
        <label className="field__label" htmlFor="stt-provider">
          Provider
        </label>
        <div className="select-wrap">
          <select
            id="stt-provider"
            className="select"
            value={provider}
            onChange={(e) =>
              onChangeProvider(e.target.value as ApiKeyProviderId)
            }
          >
            {(Object.keys(PROVIDER_LABELS) as ApiKeyProviderId[]).map((id) => (
              <option key={id} value={id}>
                {PROVIDER_LABELS[id]}
              </option>
            ))}
          </select>
          <ChevronDownIcon size={20} />
        </div>
        <div className="field__hint">{PROVIDER_HINTS[provider]}</div>
      </div>

      {keyless ? (
        <div
          className="field__hint"
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            marginTop: 12,
          }}
        >
          <CheckCircleIcon size={16} />
          No API key required — transcription runs entirely on this device.
        </div>
      ) : (
        <>
          {needsEndpoint && (
            <div className="field" style={{ marginTop: 12 }}>
              <label className="field__label" htmlFor="stt-endpoint">
                Endpoint URL
              </label>
              <input
                id="stt-endpoint"
                className="input"
                type="url"
                value={endpointDraft}
                onChange={(e) => setEndpointDraft(e.target.value)}
                placeholder={
                  provider === 'azure'
                ? 'https://eastus.api.cognitive.microsoft.com/'
                : 'https://my-resource.openai.azure.com'
            }
            autoComplete="off"
            spellCheck={false}
            inputMode="url"
          />
        </div>
      )}

      <div className="field" style={{ marginTop: 12 }}>
        <label className="field__label" htmlFor="stt-api-key">
          API Key
        </label>
        <div style={{ display: 'flex', gap: 8 }}>
          <input
            id="stt-api-key"
            className="input"
            style={{ flex: 1 }}
            type={reveal ? 'text' : 'password'}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            placeholder={
              hasKey
                ? 'Enter a new key to replace the saved one'
                : 'Paste your API key'
            }
            autoComplete="off"
            spellCheck={false}
          />
          <button
            type="button"
            className="btn-secondary"
            onClick={() => setReveal((r) => !r)}
          >
            {reveal ? 'Hide' : 'Show'}
          </button>
          <button
            type="button"
            className="btn-primary"
            onClick={onSave}
            disabled={!canSave}
          >
            {busy ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          marginTop: 12,
        }}
      >
        <span className="field__hint" style={{ margin: 0 }}>
          {hasKey === null && 'Loading…'}
          {hasKey === true && (
            <>
              Saved in keychain for <strong>{PROVIDER_LABELS[provider]}</strong>{' '}
              ✓
              {needsEndpoint && endpoint ? (
                <>
                  {' '}
                  <span style={{ wordBreak: 'break-all' }}>
                    (<code>{endpoint}</code>)
                  </span>
                </>
              ) : null}
            </>
          )}
          {hasKey === false && 'No key saved for this provider yet.'}
        </span>
        {hasKey && (
          <button
            type="button"
            className="btn-secondary"
            onClick={clear}
            disabled={busy}
          >
            Clear
          </button>
        )}
      </div>

      {error && (
        <div className="banner" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------
// Whisper Model picker
// ---------------------------------------------------------------------------

/**
 * Lists the supported Whisper models, lets the user pick one as the
 * active model, and triggers downloads for models that aren't installed
 * yet (with a live progress bar via the `whisper://download-progress`
 * Tauri event).
 *
 * Models that ship with the installer (currently just `base.en`) show
 * as already-installed and can be selected immediately. Larger models
 * (`small.en`, `medium.en`, `large-v3`) land in the app data directory
 * after a download.
 */
function WhisperModelCard() {
  const [models, setModels] = useState<WhisperModelInfo[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** Last progress frame per model id. */
  const [progress, setProgress] = useState<Record<string, WhisperDownloadProgress>>({});

  const refresh = async () => {
    try {
      const list = await bridge.whisper.listModels();
      setModels(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    void refresh();
    const unsub = bridge.whisper.onDownloadProgress((p) => {
      // Only react to model downloads here; the compute card listens
      // separately and filters on `p.kind === 'runtime'`.
      if (p.kind !== 'model') return;
      setProgress((prev) => ({ ...prev, [p.assetId]: p }));
      // Refresh the model list on terminal events so `installed` flips
      // to true (or `downloading` flips back to false on failure).
      if (p.phase === 'completed' || p.phase === 'failed') {
        void refresh();
      }
    });
    return () => unsub();
  }, []);

  const active = models?.find((m) => m.isActive);

  const onSelect = async (id: string) => {
    if (!models) return;
    const target = models.find((m) => m.id === id);
    if (!target) return;
    setError(null);

    if (!target.installed) {
      // Auto-download, then switch.
      setBusyId(id);
      try {
        await bridge.whisper.downloadModel(id);
        await bridge.whisper.setActiveModel(id);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId(null);
        void refresh();
      }
      return;
    }

    setBusyId(id);
    try {
      await bridge.whisper.setActiveModel(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
      void refresh();
    }
  };

  if (!models) {
    return <div className="field__hint">Loading models…</div>;
  }

  return (
    <>
      <div className="field">
        <label className="field__label" htmlFor="whisper-model">
          Active Model
        </label>
        <div className="select-wrap">
          <select
            id="whisper-model"
            className="select"
            value={active?.id ?? ''}
            onChange={(e) => void onSelect(e.target.value)}
            disabled={busyId !== null}
          >
            {models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
                {!m.installed && ` — Download ${formatBytes(m.sizeBytes)}`}
              </option>
            ))}
          </select>
          <ChevronDownIcon size={20} />
        </div>
        {active && (
          <div className="field__hint">{active.description}</div>
        )}
      </div>

      {/* One row per non-active model so the user can see install state
          and trigger downloads without first changing the active model. */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 16 }}>
        {models.map((m) => {
          const prog = progress[m.id];
          const isDownloading = m.downloading || prog?.phase === 'downloading';
          const pct =
            prog && prog.totalBytes > 0
              ? Math.min(100, Math.round((prog.bytesDownloaded / prog.totalBytes) * 100))
              : 0;
          return (
            <div
              key={m.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '8px 12px',
                borderRadius: 8,
                background: m.isActive
                  ? 'rgba(0, 95, 184, 0.08)'
                  : 'rgba(0, 0, 0, 0.025)',
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {m.installed && <CheckCircleIcon size={14} />}
                  <span style={{ fontWeight: 500 }}>{m.displayName}</span>
                  {m.isActive && (
                    <span
                      style={{
                        fontSize: 11,
                        padding: '2px 6px',
                        borderRadius: 4,
                        background: 'rgba(0, 95, 184, 0.15)',
                        color: 'rgba(0, 72, 141, 1)',
                      }}
                    >
                      active
                    </span>
                  )}
                </div>
                <div className="field__hint" style={{ marginTop: 2 }}>
                  {m.description}
                </div>
                {isDownloading && prog && (
                  <div style={{ marginTop: 6 }}>
                    <div
                      style={{
                        height: 4,
                        borderRadius: 2,
                        background: 'rgba(0, 0, 0, 0.1)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          height: '100%',
                          width: `${pct}%`,
                          background: 'rgb(0, 95, 184)',
                          transition: 'width 200ms linear',
                        }}
                      />
                    </div>
                    <div className="field__hint" style={{ marginTop: 4 }}>
                      Downloading… {formatBytes(prog.bytesDownloaded)} /{' '}
                      {formatBytes(prog.totalBytes)} ({pct}%)
                    </div>
                  </div>
                )}
              </div>
              {!m.installed && !isDownloading && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void onSelect(m.id)}
                  disabled={busyId !== null}
                >
                  Download
                </button>
              )}
              {m.installed && !m.isActive && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void onSelect(m.id)}
                  disabled={busyId !== null}
                >
                  Use this
                </button>
              )}
            </div>
          );
        })}
      </div>

      {error && (
        <div className="banner" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </>
  );
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(0)} MB`;
  return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

// ---------------------------------------------------------------------------
// Compute Acceleration picker
// ---------------------------------------------------------------------------

/**
 * Lets the user choose between the bundled CPU runtime and the downloadable
 * CUDA build. The download is large (~457 MB) but unlocks 5–10× speedups
 * for `medium.en` / `large-v3` on NVIDIA hardware.
 *
 * UI mirrors `WhisperModelCard` so the two cards feel of-a-piece. The
 * shared download event stream is filtered on `kind === 'runtime'`.
 */
function WhisperComputeCard() {
  const [modes, setModes] = useState<WhisperComputeInfo[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<Record<string, WhisperDownloadProgress>>({});

  const refresh = async () => {
    try {
      const list = await bridge.whisper.listComputeModes();
      setModes(list);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  useEffect(() => {
    void refresh();
    const unsub = bridge.whisper.onDownloadProgress((p) => {
      if (p.kind !== 'runtime') return;
      setProgress((prev) => ({ ...prev, [p.assetId]: p }));
      if (p.phase === 'completed' || p.phase === 'failed') {
        void refresh();
      }
    });
    return () => unsub();
  }, []);

  const active = modes?.find((m) => m.isActive);

  const onSelect = async (id: string) => {
    if (!modes) return;
    const target = modes.find((m) => m.id === id);
    if (!target) return;
    setError(null);

    if (!target.installed) {
      setBusyId(id);
      try {
        await bridge.whisper.downloadComputeRuntime(id);
        await bridge.whisper.setActiveCompute(id);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyId(null);
        void refresh();
      }
      return;
    }

    setBusyId(id);
    try {
      await bridge.whisper.setActiveCompute(id);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyId(null);
      void refresh();
    }
  };

  if (!modes) {
    return <div className="field__hint">Loading compute modes…</div>;
  }

  return (
    <>
      <div className="field">
        <label className="field__label" htmlFor="whisper-compute">
          Active Runtime
        </label>
        <div className="select-wrap">
          <select
            id="whisper-compute"
            className="select"
            value={active?.id ?? ''}
            onChange={(e) => void onSelect(e.target.value)}
            disabled={busyId !== null}
          >
            {modes.map((m) => (
              <option key={m.id} value={m.id}>
                {m.displayName}
                {!m.installed && m.sizeBytes > 0
                  ? ` — Download ${formatBytes(m.sizeBytes)}`
                  : ''}
              </option>
            ))}
          </select>
          <ChevronDownIcon size={20} />
        </div>
        {active && <div className="field__hint">{active.description}</div>}
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: 10, marginTop: 16 }}>
        {modes.map((m) => {
          const prog = progress[m.id];
          const isDownloading = m.downloading || prog?.phase === 'downloading';
          const pct =
            prog && prog.totalBytes > 0
              ? Math.min(100, Math.round((prog.bytesDownloaded / prog.totalBytes) * 100))
              : 0;
          return (
            <div
              key={m.id}
              style={{
                display: 'flex',
                alignItems: 'center',
                gap: 12,
                padding: '8px 12px',
                borderRadius: 8,
                background: m.isActive
                  ? 'rgba(0, 95, 184, 0.08)'
                  : 'rgba(0, 0, 0, 0.025)',
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  {m.installed && <CheckCircleIcon size={14} />}
                  <span style={{ fontWeight: 500 }}>{m.displayName}</span>
                  {m.isActive && (
                    <span
                      style={{
                        fontSize: 11,
                        padding: '2px 6px',
                        borderRadius: 4,
                        background: 'rgba(0, 95, 184, 0.15)',
                        color: 'rgba(0, 72, 141, 1)',
                      }}
                    >
                      active
                    </span>
                  )}
                </div>
                <div className="field__hint" style={{ marginTop: 2 }}>
                  {m.description}
                </div>
                {isDownloading && prog && (
                  <div style={{ marginTop: 6 }}>
                    <div
                      style={{
                        height: 4,
                        borderRadius: 2,
                        background: 'rgba(0, 0, 0, 0.1)',
                        overflow: 'hidden',
                      }}
                    >
                      <div
                        style={{
                          height: '100%',
                          width: `${pct}%`,
                          background: 'rgb(0, 95, 184)',
                          transition: 'width 200ms linear',
                        }}
                      />
                    </div>
                    <div className="field__hint" style={{ marginTop: 4 }}>
                      Downloading… {formatBytes(prog.bytesDownloaded)} /{' '}
                      {formatBytes(prog.totalBytes)} ({pct}%)
                    </div>
                  </div>
                )}
              </div>
              {!m.installed && !isDownloading && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void onSelect(m.id)}
                  disabled={busyId !== null}
                >
                  Download
                </button>
              )}
              {m.installed && !m.isActive && (
                <button
                  type="button"
                  className="btn-secondary"
                  onClick={() => void onSelect(m.id)}
                  disabled={busyId !== null}
                >
                  Use this
                </button>
              )}
            </div>
          );
        })}
      </div>

      {error && (
        <div className="banner" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </>
  );
}
