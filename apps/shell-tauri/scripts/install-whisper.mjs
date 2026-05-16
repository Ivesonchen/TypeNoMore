#!/usr/bin/env node
/**
 * Downloads the whisper.cpp binary release + `ggml-base.en` model into
 * `apps/shell-tauri/src-tauri/resources/whisper/` so the Tauri shell can
 * spawn `whisper-cli` for local speech-to-text.
 *
 * Why a dev-time script (not a runtime download):
 *   - Same pattern as `copy-copilot-cli.mjs`: bundle once at build time,
 *     ship the result inside `bundle.resources`.
 *   - Avoids a first-run UX where the user has to wait for a 142 MB
 *     download before they can dictate.
 *   - Keeps the Rust side ignorant of HTTP — it just spawns a local exe.
 *
 * Pinned versions live as constants below. Bump them deliberately when
 * upgrading; we treat the binary as untrusted input apart from the SHA-256
 * digests baked into the release manifest (we don't re-verify those here
 * because GitHub already serves over TLS; a checksum check is a follow-up).
 *
 * Layout after a successful run:
 *
 *   resources/whisper/
 *     ├── whisper-cli.exe          (Win)  or  whisper-cli  (mac/linux)
 *     ├── ...supporting DLLs / .so / .dylib (whatever the zip ships with)
 *     └── models/
 *         └── ggml-base.en.bin     (~142 MB)
 *
 * Idempotent: skips downloads whose destination already matches the
 * expected file size.
 */

import { execFileSync, spawnSync } from 'node:child_process';
import {
  createWriteStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { pipeline } from 'node:stream/promises';

// ---------------------------------------------------------------------------
// Pinned versions
// ---------------------------------------------------------------------------

const WHISPER_VERSION = 'v1.8.4';
const MODEL_NAME = 'ggml-base.en.bin';
/** Approx. expected size of the model file in bytes. ±5 % tolerance. */
const MODEL_EXPECTED_BYTES = 147_964_211;

const MODEL_URL =
  `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${MODEL_NAME}?download=true`;

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const __dirname = dirname(fileURLToPath(import.meta.url));
const resourcesDir = resolve(__dirname, '..', 'src-tauri', 'resources');
const whisperDir = join(resourcesDir, 'whisper');
const modelsDir = join(whisperDir, 'models');
const modelDest = join(modelsDir, MODEL_NAME);

// ---------------------------------------------------------------------------
// Platform → binary release asset
// ---------------------------------------------------------------------------

function platformAsset() {
  const { platform, arch } = process;
  if (platform === 'win32' && arch === 'x64') {
    return {
      asset: 'whisper-bin-x64.zip',
      // Marker file we look for after extraction to decide "already installed".
      marker: 'whisper-server.exe',
      // Everything in the extracted zip that isn't on this list gets deleted
      // to keep the bundled installer small (~120 MB of demo binaries we
      // don't ship).
      keep: new Set([
        'whisper-cli.exe', // kept for ad-hoc CLI testing / fallback
        'whisper-server.exe',
        'whisper.dll',
        'ggml.dll',
        'ggml-base.dll',
        'ggml-cpu.dll',
        'models', // directory — preserved recursively
      ]),
    };
  }
  if (platform === 'win32' && arch === 'arm64') {
    // No official arm64 build; users on Surface arm64 need the x64 build
    // (runs under emulation) until upstream publishes one.
    return {
      asset: 'whisper-bin-x64.zip',
      marker: 'whisper-server.exe',
      keep: new Set([
        'whisper-cli.exe',
        'whisper-server.exe',
        'whisper.dll',
        'ggml.dll',
        'ggml-base.dll',
        'ggml-cpu.dll',
        'models',
      ]),
    };
  }
  // macOS / Linux: upstream doesn't publish portable CLI binaries for these.
  // Users build from source for now. Skip without failing the install.
  return null;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function log(msg) {
  console.log(`[install-whisper] ${msg}`);
}

async function downloadFile(url, dest, label) {
  log(`downloading ${label} from ${url}`);
  const res = await fetch(url, {
    headers: { 'User-Agent': 'voice-dictation-install-script' },
    redirect: 'follow',
  });
  if (!res.ok || !res.body) {
    throw new Error(
      `Download failed for ${label}: HTTP ${res.status} ${res.statusText}`,
    );
  }
  mkdirSync(dirname(dest), { recursive: true });
  const tmp = `${dest}.part`;
  await pipeline(res.body, createWriteStream(tmp));
  renameSync(tmp, dest);
  const size = statSync(dest).size;
  log(`saved ${label} → ${dest} (${(size / 1024 / 1024).toFixed(1)} MB)`);
  return size;
}

function unzip(zipPath, destDir) {
  mkdirSync(destDir, { recursive: true });
  if (process.platform === 'win32') {
    // Use built-in PowerShell Expand-Archive. It exists on every Windows 10+
    // and avoids adding a Node dependency for ZIP handling.
    const ps = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${zipPath}' -DestinationPath '${destDir}' -Force`,
      ],
      { stdio: 'inherit' },
    );
    if (ps.status !== 0) {
      throw new Error(`Expand-Archive failed (exit ${ps.status})`);
    }
  } else {
    // macOS/Linux: rely on system `unzip`.
    const r = spawnSync('unzip', ['-o', zipPath, '-d', destDir], {
      stdio: 'inherit',
    });
    if (r.status !== 0) {
      throw new Error(`unzip failed (exit ${r.status})`);
    }
  }
}

/**
 * Flattens the contents of a single top-level directory inside `srcDir` up
 * into `srcDir` itself. Some whisper.cpp zips extract into a nested folder
 * (e.g. `whisper-bin-x64/whisper-cli.exe`), some don't. We always want a
 * flat layout under `resources/whisper/`.
 */
function flattenSingleTopDir(srcDir) {
  const entries = readdirSync(srcDir, { withFileTypes: true });
  if (entries.length !== 1 || !entries[0].isDirectory()) return;
  const nested = join(srcDir, entries[0].name);
  for (const child of readdirSync(nested)) {
    const from = join(nested, child);
    const to = join(srcDir, child);
    if (existsSync(to)) rmSync(to, { recursive: true, force: true });
    renameSync(from, to);
  }
  rmSync(nested, { recursive: true, force: true });
}

/**
 * Deletes everything in `dir` whose name isn't in `keep`. Top-level only —
 * subdirectories on the keep list (e.g. `models/`) are preserved intact.
 */
function pruneExtractedDir(dir, keep) {
  let removed = 0;
  let removedBytes = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue;
    const target = join(dir, entry.name);
    try {
      const s = statSync(target);
      if (s.isFile()) removedBytes += s.size;
    } catch {
      /* ignore */
    }
    rmSync(target, { recursive: true, force: true });
    removed += 1;
  }
  if (removed > 0) {
    log(
      `pruned ${removed} unused file(s) from ${dir} ` +
        `(${(removedBytes / 1024 / 1024).toFixed(1)} MB freed)`,
    );
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function ensureBinaries() {
  const platSpec = platformAsset();
  if (!platSpec) {
    log(
      `no prebuilt whisper.cpp binary published for ${process.platform}-${process.arch}; ` +
        `skipping binary download. Build from source and place the binary at ${whisperDir}.`,
    );
    return;
  }

  const markerPath = join(whisperDir, platSpec.marker);
  if (existsSync(markerPath)) {
    log(`whisper binary already installed at ${markerPath}`);
    return;
  }

  const downloadUrl =
    `https://github.com/ggml-org/whisper.cpp/releases/download/${WHISPER_VERSION}/${platSpec.asset}`;

  const tmpZip = join(tmpdir(), `vd-${platSpec.asset}`);
  try {
    await downloadFile(downloadUrl, tmpZip, `whisper.cpp ${WHISPER_VERSION}`);

    // Extract into a fresh dir so we don't merge stale files with a new
    // release that ships different DLL names.
    mkdirSync(whisperDir, { recursive: true });
    unzip(tmpZip, whisperDir);
    flattenSingleTopDir(whisperDir);
    pruneExtractedDir(whisperDir, platSpec.keep);

    if (!existsSync(markerPath)) {
      throw new Error(
        `Expected ${platSpec.marker} after extracting ${platSpec.asset}, but ` +
          `it's not present under ${whisperDir}. Contents: ` +
          readdirSync(whisperDir).join(', '),
      );
    }
    log(`whisper binary ready at ${markerPath}`);
  } finally {
    if (existsSync(tmpZip)) {
      try {
        rmSync(tmpZip, { force: true });
      } catch {
        /* ignore — temp file */
      }
    }
  }
}

async function ensureModel() {
  if (existsSync(modelDest)) {
    const actual = statSync(modelDest).size;
    const tolerance = MODEL_EXPECTED_BYTES * 0.05;
    if (Math.abs(actual - MODEL_EXPECTED_BYTES) <= tolerance) {
      log(`model already installed at ${modelDest} (${(actual / 1024 / 1024).toFixed(1)} MB)`);
      return;
    }
    log(`model present but size mismatch (got ${actual}, expected ~${MODEL_EXPECTED_BYTES}); re-downloading`);
    rmSync(modelDest, { force: true });
  }
  await downloadFile(MODEL_URL, modelDest, `model ${MODEL_NAME}`);
}

async function main() {
  await ensureBinaries();
  await ensureModel();
  log('done.');
}

main().catch((err) => {
  console.error(`[install-whisper] FAILED: ${err.message}`);
  process.exit(1);
});

// Silence unused-import warnings from the bundler if this file ever gets
// type-checked. (`execFileSync` is intentionally available for future
// checksum verification.)
void execFileSync;
