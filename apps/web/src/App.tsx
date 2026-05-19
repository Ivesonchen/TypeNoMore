/**
 * Top-level shell.
 *
 * The window hosts one of three layouts:
 *   - `pill`           — small horizontal capsule (the home screen).
 *   - `pill-expanded`  — pill with a tall transcript area.
 *   - `settings`       — full-size config surface, opened from the gear icon.
 *
 * Switching between layouts also calls `applyLayout()` so the Tauri window
 * resizes to fit the new content. To avoid flicker, when the next layout is
 * larger than the current one we resize the window FIRST, then commit the
 * React state — so the renderer never paints the bigger DOM into a still-
 * small viewport. When shrinking we do the opposite (render first, then
 * shrink) for the same reason.
 *
 * The resize is a no-op outside the Tauri shell, so this same component
 * renders in plain `vite dev` too.
 */

import { useEffect, useRef, useState } from 'react';
import { FloatingPill } from './components/FloatingPill';
import { SettingsPanel } from './components/SettingsPanel';
import { applyLayout, LAYOUT_SIZE, type AppLayout } from './bridge/window';
import { useAuthSettings } from './auth/useAuthSettings';

export function App() {
  const [view, setView] = useState<AppLayout>('pill');
  const { apiKeyProvider, setApiKeyProvider } = useAuthSettings();

  // Run an initial resize on mount so the pill window matches the layout.
  const didMount = useRef(false);
  useEffect(() => {
    if (didMount.current) return;
    didMount.current = true;
    void applyLayout(view);
  }, [view]);

  const transitionTo = (next: AppLayout) => {
    if (next === view) return;
    const cur = LAYOUT_SIZE[view];
    const nxt = LAYOUT_SIZE[next];
    const isGrowing = nxt.width > cur.width || nxt.height > cur.height;

    if (isGrowing) {
      // Resize the OS window first so the new (larger) DOM has room to paint
      // on its first frame — no clipped/reflowed flash.
      void applyLayout(next).then(() => setView(next));
    } else {
      // Shrink: let React render the smaller DOM first, then shrink the
      // window so we don't briefly clip the still-large content.
      setView(next);
      void applyLayout(next);
    }
  };

  if (view === 'settings') {
    return (
      <SettingsPanel
        provider={apiKeyProvider}
        onChangeProvider={setApiKeyProvider}
        onClose={() => transitionTo('pill')}
      />
    );
  }

  return (
    <FloatingPill
      provider={apiKeyProvider}
      expanded={view === 'pill-expanded'}
      onToggleExpand={() =>
        transitionTo(view === 'pill-expanded' ? 'pill' : 'pill-expanded')
      }
      onOpenSettings={() => transitionTo('settings')}
    />
  );
}

