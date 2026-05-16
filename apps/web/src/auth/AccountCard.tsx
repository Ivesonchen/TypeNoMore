import type {
  DeviceFlowChallenge,
  GitHubAccount,
} from '@voice-dictation/bridge';

interface Props {
  account: GitHubAccount | null;
  challenge: DeviceFlowChallenge | null;
  busy: boolean;
  error: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
}

export function AccountCard(props: Props) {
  const { account, challenge, busy, error, onSignIn, onSignOut } = props;

  return (
    <section className="card" aria-label="GitHub account">
      <h2 style={{ marginTop: 0 }}>GitHub account</h2>

      {!account && !challenge && (
        <div className="row">
          <p className="muted" style={{ margin: 0, flex: 1 }}>
            Sign in with GitHub to use Copilot models for transcription and
            text post-processing. Sign-in is handled by the bundled Copilot
            CLI; SAML SSO (if your org requires it) is enforced automatically
            on each request.
          </p>
          <button onClick={onSignIn} disabled={busy}>
            {busy ? 'Waiting for browser…' : 'Sign in with GitHub'}
          </button>
        </div>
      )}

      {challenge && !account && <DeviceFlowPanel challenge={challenge} />}

      {account && (
        <div className="row">
          {account.avatarUrl && (
            <img
              src={account.avatarUrl}
              alt=""
              width={40}
              height={40}
              style={{ borderRadius: '50%' }}
            />
          )}
          <div style={{ flex: 1 }}>
            <div>
              <strong>{account.name ?? account.login}</strong>{' '}
              <span className="muted">@{account.login}</span>
            </div>
            <div className="muted">Signed in via GitHub Copilot CLI</div>
          </div>
          <button className="secondary" onClick={onSignOut} disabled={busy}>
            Sign out
          </button>
        </div>
      )}

      {error && (
        <div className="banner error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </section>
  );
}

function DeviceFlowPanel({ challenge }: { challenge: DeviceFlowChallenge }) {
  const minutes = Math.max(
    0,
    Math.round((challenge.expiresAt - Date.now()) / 60_000),
  );
  return (
    <div>
      <p style={{ marginTop: 0 }}>
        A browser tab should have opened.{' '}
        <a href={challenge.verificationUri} target="_blank" rel="noreferrer">
          {challenge.verificationUri}
        </a>
      </p>
      <p>Enter this code:</p>
      <code className="user-code">{challenge.userCode}</code>
      <p className="muted" style={{ marginTop: 12 }}>
        Code expires in ~{minutes} min. Polling GitHub every{' '}
        {challenge.intervalSeconds}s…
      </p>
    </div>
  );
}
