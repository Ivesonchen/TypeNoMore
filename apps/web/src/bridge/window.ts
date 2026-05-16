/**
 * Tauri window-resize helpers.
 *
 * The renderer owns two layouts (pill / settings) that need different
 * window dimensions. Each layout calls `applyLayout()` on mount and the
 * window is resized + recentered to match.
 *
 * Falls back to a no-op when running outside the Tauri shell (plain
 * `vite dev`) so the same components work in a browser tab for design
 * iteration.
 */

import { isInTauri } from './tauriBridge';

export type AppLayout = 'pill' | 'settings';

/** Pixel sizes for each layout. Matches the mockups in the design brief. */
export const LAYOUT_SIZE: Record<AppLayout, { width: number; height: number }> =
  {
    pill: { width: 720, height: 96 },
    settings: { width: 820, height: 660 },
  };

type LogicalSizeCtor = new (w: number, h: number) => unknown;
interface WindowMod {
  getCurrentWindow: () => {
    setSize: (s: unknown) => Promise<void>;
    setMinSize: (s: unknown) => Promise<void>;
    center: () => Promise<void>;
  };
  LogicalSize: LogicalSizeCtor;
}

let windowModPromise: Promise<WindowMod | null> | null = null;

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
  const { width, height } = LAYOUT_SIZE[layout];
  const win = mod.getCurrentWindow();
  const size = new mod.LogicalSize(width, height);
  await win.setSize(size);
  // Re-center on layout change so the user doesn't lose the window off-screen
  // when growing from pill → settings near a screen edge.
  await win.center();
}
