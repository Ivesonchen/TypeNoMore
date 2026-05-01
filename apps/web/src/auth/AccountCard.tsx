import type {
  DeviceFlowChallenge,
  GitHubAccount,
  SsoStatus,
} from '@voice-dictation/bridge';

interface Props {
  account: GitHubAccount | null;
  challenge: DeviceFlowChallenge | null;
  sso: SsoStatus | null;
  ssoOrg: string;
  busy: boolean;
  error: string | null;
  onSignIn: () => void;
  onSignOut: () => void;
  onRecheckSso: () => void;
}

export function AccountCard(props: Props) {
  const {
    account,
    challenge,
    sso,
    ssoOrg,
    busy,
    error,
    onSignIn,
    onSignOut,
    onRecheckSso,
  } = props;

  return (
    <section className="card" aria-label="GitHub account">
      <h2 style={{ marginTop: 0 }}>GitHub account</h2>

      {!account && !challenge && (
        <div className="row">
          <p className="muted" style={{ margin: 0, flex: 1 }}>
            Sign in with GitHub to use cloud transcription. The
            <code> {ssoOrg} </code> org account
            <code> xiaoqianchen_microsoft </code> has unlimited usage when SSO
            is authorized.
          </p>
          <button onClick={onSignIn} disabled={busy}>
            {busy ? 'Starting…' : 'Sign in with GitHub'}
          </button>
        </div>
      )}

      {challenge && !account && <DeviceFlowPanel challenge={challenge} />}

      {account && (
        <div>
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
              <div className="muted">
                Scopes: {account.scopes.join(', ') || '—'}
              </div>
            </div>
            <button className="secondary" onClick={onSignOut} disabled={busy}>
              Sign out
            </button>
          </div>

          {sso && !sso.authorized && (
            <div className="banner" style={{ marginTop: 12 }}>
              This token isn't authorized for SAML SSO on the <code>{ssoOrg}</code>{' '}
              org. Authorize it in your browser, then re-check.
              <div className="row" style={{ marginTop: 8 }}>
                {sso.ssoUrl && (
                  <a href={sso.ssoUrl} target="_blank" rel="noreferrer">
                    <button>Authorize SSO</button>
                  </a>
                )}
                <button className="secondary" onClick={onRecheckSso}>
                  Re-check
                </button>
              </div>
            </div>
          )}

          {sso?.authorized && (
            <p className="muted" style={{ marginTop: 12 }}>
              SSO authorized for <code>{ssoOrg}</code> ✓
            </p>
          )}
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
