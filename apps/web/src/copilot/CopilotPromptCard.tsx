import { useState } from 'react';
import { bridge, isInTauri } from '../bridge/tauriBridge';

/**
 * Smoke-test card for `bridge.copilot.complete`. Sends one prompt, shows the
 * reply. Useful while wiring up dictation post-processing — once that lands,
 * this card can stay for diagnostics or be deleted.
 */
export function CopilotPromptCard() {
  const [prompt, setPrompt] = useState(
    'Punctuate and capitalize the following dictated text without changing the words: hey can you grab some milk on the way home thanks',
  );
  const [response, setResponse] = useState<string | null>(null);
  const [diagnostics, setDiagnostics] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (!isInTauri()) return null;

  const run = async () => {
    setBusy(true);
    setError(null);
    setResponse(null);
    setDiagnostics(null);
    try {
      const { text, diagnostics: diag } = await bridge.copilot.complete({
        prompt,
      });
      setResponse(text);
      if (diag) setDiagnostics(diag);
    } catch (e: unknown) {
      setError(errMsg(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="card" aria-label="Copilot inference smoke test">
      <h2 style={{ marginTop: 0 }}>Copilot inference</h2>
      <p className="muted" style={{ marginTop: 0 }}>
        Spawns the bundled <code>copilot -p</code> CLI in tools-denied mode.
        Requires that you've signed in above.
      </p>
      <textarea
        value={prompt}
        onChange={(e) => setPrompt(e.target.value)}
        rows={3}
        style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'inherit' }}
      />
      <div className="row" style={{ marginTop: 8 }}>
        <button onClick={run} disabled={busy || !prompt.trim()}>
          {busy ? 'Asking Copilot…' : 'Send to Copilot'}
        </button>
      </div>
      {response !== null && (
        <pre
          style={{
            marginTop: 12,
            padding: 12,
            background: 'var(--surface, #f5f5f5)',
            borderRadius: 6,
            whiteSpace: 'pre-wrap',
            wordBreak: 'break-word',
          }}
        >
          {response || '(empty response)'}
        </pre>
      )}
      {diagnostics && (
        <details style={{ marginTop: 8 }}>
          <summary className="muted">CLI stderr</summary>
          <pre style={{ whiteSpace: 'pre-wrap' }}>{diagnostics}</pre>
        </details>
      )}
      {error && (
        <div className="banner error" style={{ marginTop: 12 }}>
          {error}
        </div>
      )}
    </section>
  );
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  if (e && typeof e === 'object' && 'message' in e) {
    const m = (e as { message: unknown }).message;
    if (typeof m === 'string') return m;
  }
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
