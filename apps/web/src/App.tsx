/**
 * Top-level shell.
 *
 * The window hosts exactly one of two views:
 *   - `FloatingPill`   — small horizontal capsule (the home screen).
 *   - `SettingsPanel`  — full-size config surface, opened from the pill's
 *                        gear icon.
 *
 * Switching between views also calls `applyLayout()` so the Tauri window
 * resizes to fit the new content (pill 720×96 ↔ settings 820×660). The
 * resize is a no-op outside the Tauri shell, so this same component renders
 * in plain `vite dev` too.
 */

import { useEffect, useState } from 'react';
import { FloatingPill } from './components/FloatingPill';
import { SettingsPanel } from './components/SettingsPanel';
import { applyLayout, type AppLayout } from './bridge/window';
import { useAuthSettings } from './auth/useAuthSettings';

export function App() {
  const [view, setView] = useState<AppLayout>('pill');
  const { apiKeyProvider, setApiKeyProvider } = useAuthSettings();

  useEffect(() => {
    void applyLayout(view);
  }, [view]);

  return view === 'pill' ? (
    <FloatingPill
      provider={apiKeyProvider}
      onOpenSettings={() => setView('settings')}
    />
  ) : (
    <SettingsPanel
      provider={apiKeyProvider}
      onChangeProvider={setApiKeyProvider}
      onClose={() => setView('pill')}
    />
  );
}

