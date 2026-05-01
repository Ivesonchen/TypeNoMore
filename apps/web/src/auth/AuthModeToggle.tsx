import type { AuthMode } from '@voice-dictation/bridge';

interface Props {
  mode: AuthMode;
  onChange: (m: AuthMode) => void;
}

const OPTIONS: { value: AuthMode; label: string; sub: string }[] = [
  {
    value: 'apiKey',
    label: 'API key',
    sub: 'Paste a key from your STT provider. No sign-in.',
  },
  {
    value: 'github',
    label: 'GitHub OAuth',
    sub: 'Sign in with GitHub. Uses your org\'s inference quota.',
  },
];

export function AuthModeToggle({ mode, onChange }: Props) {
  return (
    <section className="card" aria-label="Authentication mode">
      <h2 style={{ marginTop: 0 }}>How do you want to authenticate?</h2>
      <div role="radiogroup" aria-label="Authentication mode">
        {OPTIONS.map((opt) => {
          const active = opt.value === mode;
          return (
            <label
              key={opt.value}
              style={{
                display: 'flex',
                gap: 10,
                alignItems: 'flex-start',
                padding: '10px 12px',
                marginTop: 8,
                border: `1px solid ${active ? '#2563eb' : '#3a3d44'}`,
                borderRadius: 8,
                cursor: 'pointer',
                background: active ? 'rgba(37, 99, 235, 0.08)' : 'transparent',
              }}
            >
              <input
                type="radio"
                name="auth-mode"
                value={opt.value}
                checked={active}
                onChange={() => onChange(opt.value)}
                style={{ marginTop: 3 }}
              />
              <div>
                <div>
                  <strong>{opt.label}</strong>
                </div>
                <div className="muted">{opt.sub}</div>
              </div>
            </label>
          );
        })}
      </div>
    </section>
  );
}
