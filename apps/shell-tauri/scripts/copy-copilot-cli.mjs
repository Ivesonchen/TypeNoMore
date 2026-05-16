#!/usr/bin/env node
/**
 * Copies the platform-specific GitHub Copilot CLI binary from
 * `node_modules/@github/copilot-<plat>-<arch>/` into
 * `apps/shell-tauri/src-tauri/resources/` so Tauri's bundler picks it up
 * via `bundle.resources` in `tauri.conf.json`.
 *
 * Run automatically by `npm run prebuild` and from `tauri.conf.json`'s
 * `beforeBuildCommand`. Idempotent — skips the copy when the destination
 * is already up to date.
 *
 * Why a separate script (not Tauri's `externalBin`):
 *   - `externalBin` requires the binary to be renamed per target triple
 *     (`copilot-x86_64-pc-windows-msvc.exe`) and adds a Tauri `shell:execute`
 *     capability requirement. We spawn the CLI directly from Rust with
 *     `tokio::process::Command`, so the simpler "ship as resource" path
 *     keeps the security surface smaller.
 */

import { copyFileSync, existsSync, mkdirSync, statSync, utimesSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..', '..', '..');
const destDir = resolve(__dirname, '..', 'src-tauri', 'resources');

function platformPackage() {
  const { platform, arch } = process;
  if (platform === 'darwin' && arch === 'arm64') return '@github/copilot-darwin-arm64';
  if (platform === 'darwin' && arch === 'x64') return '@github/copilot-darwin-x64';
  if (platform === 'win32' && arch === 'x64') return '@github/copilot-win32-x64';
  if (platform === 'win32' && arch === 'arm64') return '@github/copilot-win32-arm64';
  if (platform === 'linux' && arch === 'x64') return '@github/copilot-linux-x64';
  if (platform === 'linux' && arch === 'arm64') return '@github/copilot-linux-arm64';
  throw new Error(`Unsupported host platform: ${platform}-${arch}`);
}

function findSource(pkg) {
  const binName = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
  // npm with workspaces hoists to the repo root by default, but the CLI may
  // also land inside the shell-tauri package's own node_modules.
  const candidates = [
    join(repoRoot, 'node_modules', pkg, binName),
    join(repoRoot, 'apps', 'shell-tauri', 'node_modules', pkg, binName),
    // macOS .app wrapper variant (Cat Claw afterPack convention)
    join(repoRoot, 'node_modules', pkg, 'copilot.app', 'Contents', 'MacOS', binName),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `Could not find ${binName} for ${pkg}. Searched:\n  - ${candidates.join('\n  - ')}\n` +
      `Run \`npm install\` from the repo root so the optional dependency is fetched.`,
  );
}

function main() {
  const pkg = platformPackage();
  const src = findSource(pkg);
  const binName = process.platform === 'win32' ? 'copilot.exe' : 'copilot';
  const dest = join(destDir, binName);

  // Skip if destination already matches source size + mtime (cheap heuristic).
  if (existsSync(dest)) {
    const a = statSync(src);
    const b = statSync(dest);
    if (a.size === b.size && Math.abs(a.mtimeMs - b.mtimeMs) < 1000) {
      console.log(`[copy-copilot-cli] up to date: ${dest}`);
      return;
    }
  }

  mkdirSync(destDir, { recursive: true });
  copyFileSync(src, dest);
  // Preserve mtime so the "up to date" heuristic above stays accurate.
  const stat = statSync(src);
  utimesSync(dest, stat.atime, stat.mtime);

  console.log(`[copy-copilot-cli] copied ${src} → ${dest} (${(stat.size / 1024 / 1024).toFixed(1)} MB)`);
}

await main();
