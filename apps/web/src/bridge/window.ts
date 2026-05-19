/**
 * Tauri window-resize helpers.
 *
 * The renderer owns three layouts (pill / pill-expanded / settings) that need
 * different window dimensions. Each layout calls `applyLayout()` on mount and
 * the window is resized to match.
 *
 * The window keeps its top-left corner pinned (Tauri's setSize anchors
 * top-left by default) so the mic button doesn't jump when expanding
 * downward. Only the initial mount (`pill`) centres the window.
 *
 * Falls back to a no-op when running outside the Tauri shell (plain
 * `vite dev`) so the same components work in a browser tab for design
 * iteration.
 */

import { isInTauri } from './tauriBridge';

export type AppLayout = 'pill' | 'pill-expanded' | 'settings';

/** Pixel sizes for each layout. Matches the mockups in the design brief. */
export const LAYOUT_SIZE: Record<AppLayout, { width: number; height: number }> =
  {
    pill: { width: 504, height: 68 },
    'pill-expanded': { width: 720, height: 380 },
    settings: { width: 820, height: 660 },
  };

type LogicalSizeCtor = new (w: number, h: number) => unknown;

interface TauriWindow {
  setSize: (s: unknown) => Promise<void>;
  setMinSize: (s: unknown) => Promise<void>;
  center: () => Promise<void>;
}

interface WindowMod {
  getCurrentWindow: () => TauriWindow;
  LogicalSize: LogicalSizeCtor;
}

let windowModPromise: Promise<WindowMod | null> | null = null;
let hasBeenCentered = false;

async function loadWindowMod(): Promise<WindowMod | null> {
  if (!isInTauri()) return null;
  if (windowModPromise) return windowModPromise;
  windowModPromise = import('@tauri-apps/api/window').then(
    (m) => m as unknown as WindowMod,
  );
  return windowModPromise;
}

export async function applyLayout(layout: AppLayout): Promise<void> {
  const mod = await loadWindowMod();
  if (!mod) return;

  const win = mod.getCurrentWindow();
  const { width, height } = LAYOUT_SIZE[layout];
  const size = new mod.LogicalSize(width, height);
  await win.setSize(size);

  if (!hasBeenCentered) {
    // First mount only — centre on screen so the pill isn't at (0,0).
    await win.center();
    hasBeenCentered = true;
  }
  // Otherwise rely on Tauri's setSize keeping the top-left corner pinned.
  // We deliberately don't call setPosition() here — even feeding back the
  // same coordinates introduces a visible second frame / flicker.
}
