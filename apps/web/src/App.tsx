import { useState } from 'react';
import { AccountCard } from './auth/AccountCard';
import { ApiKeyCard } from './auth/ApiKeyCard';
import { AuthModeToggle } from './auth/AuthModeToggle';
import { useAuthSettings } from './auth/useAuthSettings';
import { useGitHubAuth } from './auth/useGitHubAuth';
import { recordWav } from './audio/recordWav';
import { CopilotPromptCard } from './copilot/CopilotPromptCard';
import { LiveTranscribeCard } from './realtime/LiveTranscribeCard';
import { isInTauri } from './bridge/tauriBridge';

export function App() {
  const { mode, setMode, apiKeyProvider, setApiKeyProvider } = useAuthSettings();
  const githubAuth = useGitHubAuth({ enabled: mode === 'github' });
  const [recordState, setRecordState] = useState<
    'idle' | 'recording' | 'done' | 'error'
  >('idle');
  const [wavSize, setWavSize] = useState<number | null>(null);
  const [recordError, setRecordError] = useState<string | null>(null);

  const recordTest = async () => {
    setRecordState('recording');
    setRecordError(null);
    setWavSize(null);
    try {
      const blob = await recordWav(3_000);
      setWavSize(blob.size);
      setRecordState('done');
    } catch (e) {
      setRecordError(e instanceof Error ? e.message : String(e));
      setRecordState('error');
    }
  };

  return (
    <div className="app-shell">
      <header>
        <h1>Voice Dictation</h1>
        <p className="muted">
          {isInTauri()
            ? 'Running inside the Tauri shell.'
            : 'Running in a plain browser. Shell-only features (auth, hotkeys, injection) are disabled.'}
        </p>
      </header>

      <AuthModeToggle mode={mode} onChange={setMode} />

      {mode === 'apiKey' ? (
        <ApiKeyCard
          providerId={apiKeyProvider}
          onChangeProvider={setApiKeyProvider}
        />
      ) : (
        <AccountCard
          account={githubAuth.account}
          challenge={githubAuth.challenge}
          busy={githubAuth.busy}
          error={githubAuth.error}
          onSignIn={githubAuth.signIn}
          onSignOut={githubAuth.signOut}
        />
      )}

      <LiveTranscribeCard provider={apiKeyProvider} />

      {mode === 'github' && githubAuth.account && <CopilotPromptCard />}

      <section className="card" aria-label="M0 audio capture spike">
        <h2 style={{ marginTop: 0 }}>M0 — Audio capture spike</h2>
        <p className="muted">
          Records 3 seconds of mono audio via <code>getUserMedia</code> and
          encodes a WAV. STT wiring lands in M1.
        </p>
        <div className="row">
          <button onClick={recordTest} disabled={recordState === 'recording'}>
            {recordState === 'recording' ? 'Recording…' : 'Record 3s'}
          </button>
          {wavSize !== null && (
            <span className="muted">
              Captured {(wavSize / 1024).toFixed(1)} KB WAV ✓
            </span>
          )}
        </div>
        {recordError && (
          <div className="banner error" style={{ marginTop: 12 }}>
            {recordError}
          </div>
        )}
      </section>
    </div>
  );
}
