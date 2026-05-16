# Voice Dictation

Cross-platform voice-to-text dictation utility — a React/Vite web app inside a Tauri 2 native shell. See [voice-dictation-plan.md](voice-dictation-plan.md) for the full design.

## Status

| Milestone | What's in this commit |
|---|---|
| **M0 — Spike** | React + Vite + TS web app with `getUserMedia` → WAV capture button, loaded by a Tauri 2 shell. |
| **M0.5 — Auth modes** | Settings toggle for two auth modes: **API key** (paste-and-save, no sign-in, default) and **GitHub OAuth** (Device Flow + SAML SSO probe for `microsoft`). Both store secrets in the OS keychain via `bridge.secrets`. |

Everything past M0.5 (hotkeys, target snapshot, text injection, STT calls, HUD, tray) is still scaffolded only.

## Layout

```
apps/
  web/              React + Vite + TS — UI + audio capture
  shell-tauri/      Tauri 2 native shell (Rust) — auth, IPC commands
packages/
  bridge/           Shared TS types for the renderer ↔ shell contract
voice-dictation-plan.md
```

## Prerequisites

- **Node.js ≥ 20** and **npm ≥ 10**
- **Rust** stable toolchain (https://rustup.rs/)
- **Tauri 2 system deps** for your OS: https://v2.tauri.app/start/prerequisites/
  - Windows: WebView2 (preinstalled on Win10+) and the MSVC build tools
  - macOS: Xcode Command Line Tools
  - Linux: `webkit2gtk-4.1`, `libssl-dev`, etc.

## One-time: register the GitHub OAuth App (only if using GitHub mode)

> Skip this section entirely if you'll use **API key** mode (the default). The app works without any GitHub setup.

The shell uses GitHub's Device Authorization Grant (RFC 8628) — no client secret in the binary.

1. Go to **GitHub → Settings → Developer settings → OAuth Apps → New OAuth App**.
   - Application name: `Voice Dictation` (or your fork's name)
   - Homepage URL: `https://example.invalid` (unused — device flow doesn't redirect)
   - Authorization callback URL: `https://example.invalid/callback` (also unused)
2. After creation, click **"Enable Device Flow"**.
3. Copy the **Client ID** (looks like `Iv1.abc123…`).
4. Submit the app for **`microsoft` org approval** (org owner action) so SSO authorization is allowed for `xiaoqianchen_microsoft`. This is required for the corp account to work end-to-end. Until approved, dev with a personal GitHub account.
5. Set the env var **before** building the shell:

   PowerShell (current session):
   ```powershell
   $env:GITHUB_OAUTH_CLIENT_ID = "Iv1.your_client_id"
   ```

   Bash:
   ```bash
   export GITHUB_OAUTH_CLIENT_ID="Iv1.your_client_id"
   ```

   The Rust crate reads this at compile time via `option_env!`. If unset, `auth_sign_in_with_github` returns `Misconfigured` so the failure is loud.

## Install + run (dev)

```bash
npm install
npm run tauri:dev
```

`npm run tauri:dev` will:
1. Start Vite at http://127.0.0.1:1420 (via the Tauri `beforeDevCommand`)
2. Build the Rust shell
3. Open the desktop window pointing at the dev server

To run **just the web app** in a normal browser (auth + shell features will be disabled):

```bash
npm run dev
```

## Sign-in flow (manual test)

The app starts in **API key** mode. Use the **How do you want to authenticate?** card at the top to switch.

### API key mode (default — no sign-in)

1. Pick a provider in the dropdown (OpenAI / Azure Speech / Azure OpenAI · Foundry / Deepgram).
2. Paste the key into the input and click **Save**.
   - For **Azure Speech** and **Azure OpenAI / Foundry**, also enter the
     resource **Endpoint** URL (e.g.
     `https://eastus.api.cognitive.microsoft.com/` or
     `https://my-resource.openai.azure.com`) — both fields are required.
     Azure OpenAI matches the [`AzureOpenAI`](https://github.com/openai/openai-node)
     client shape (`endpoint` + `apiKey`); Azure Speech uses the same shape via
     the official
     [`microsoft-cognitiveservices-speech-sdk`](https://learn.microsoft.com/en-us/azure/ai-services/speech-service/speech-to-text).
3. The shell stores it via `secrets_set` in the OS keychain (Service: `voice-dictation`, User: `secret:stt.<providerId>.apiKey`, plus `secret:stt.<providerId>.endpoint` for Azure providers).
4. The card shows **"A key for X is saved in the keychain ✓"** (and the saved endpoint, if any). The **Live transcription** card below uses these credentials directly.
5. Click **Clear** to delete the key (and endpoint).

### Live transcription

The **Live transcription** card streams the microphone in real time:

- **OpenAI** — opens a WebSocket to `wss://api.openai.com/v1/realtime?intent=transcription`,
  streams 24 kHz PCM16 frames, and renders `…transcription.delta` /
  `…completed` events as they arrive.
- **Azure Speech** — uses the official Speech SDK's `SpeechRecognizer` in
  continuous-recognition mode against the endpoint you saved. Partial
  results come from `recognizing`, finals from `recognized`.

## Running every project in this workspace

This repo is an npm-workspaces monorepo with three packages. Every command below assumes you've run `npm install` once at the repo root (`c:\Users\repo\keyless`) — that single install hydrates every workspace.

| Workspace | Path | What it is | How to start it |
|---|---|---|---|
| `@voice-dictation/web` | `apps/web` | React 18 + Vite + TS renderer (UI, audio capture, STT clients) | `npm run dev` (root) → Vite on http://127.0.0.1:1420 |
| `@voice-dictation/shell-tauri` | `apps/shell-tauri` | Tauri 2 native shell (Rust) — auth, keychain, IPC commands | `npm run tauri:dev` (root) → boots Vite **and** the desktop window |
| `@voice-dictation/bridge` | `packages/bridge` | Shared TS types (no runtime; consumed by `web`) | No dev server — `npm --workspace packages/bridge run typecheck` |

### From the repo root (recommended)

```powershell
# one-time
npm install

# full app (desktop shell + dev server)  ← default workflow
npm run tauri:dev

# just the web app, in a normal browser tab  (auth + shell features disabled)
npm run dev

# production builds
npm run build           # web only → apps/web/dist/
npm run tauri:build     # full desktop installer → apps/shell-tauri/src-tauri/target/release/bundle/

# type-check every workspace (web + bridge; shell is a no-op)
npm run typecheck
```

> `npm run tauri:dev` is the only command you normally need. Tauri's `beforeDevCommand` (in [`apps/shell-tauri/src-tauri/tauri.conf.json`](apps/shell-tauri/src-tauri/tauri.conf.json)) starts Vite for you, then `cargo` builds the Rust shell and opens the desktop window pointing at http://127.0.0.1:1420.

### Per-workspace commands

If you'd rather invoke a workspace directly (e.g. running two terminals side-by-side, or VS Code's task picker):

```powershell
# apps/web — Vite dev server only
npm --workspace apps/web run dev
npm --workspace apps/web run build
npm --workspace apps/web run preview      # serves the built dist on :1420
npm --workspace apps/web run typecheck

# apps/shell-tauri — Tauri 2 shell (Rust)
npm --workspace apps/shell-tauri run prepare-copilot-cli   # copies @github/copilot-* binary into resources/
npm --workspace apps/shell-tauri run tauri:dev             # runs prepare-copilot-cli + tauri dev
npm --workspace apps/shell-tauri run tauri:build           # runs prepare-copilot-cli + tauri build

# packages/bridge — shared types
npm --workspace packages/bridge run typecheck
```

### Using the VS Code tasks

The multi-root workspace ([`voice-dictation.code-workspace`](voice-dictation.code-workspace)) ships these tasks (**Terminal → Run Task…**):

- **Web: dev (Vite)** — background task, runs Vite from `apps/web`.
- **Tauri: dev (Rust + Web)** — background task, runs `npm run tauri:dev` from `apps/shell-tauri` (Tauri starts Vite itself via `beforeDevCommand`). Auto-launches on folder open via `runOptions.runOn`.
- **Tauri: dev (Rust only, expects Vite already running)** — background task that runs `tauri dev` with `beforeDevCommand` neutered via `src-tauri/tauri.dev-no-before.conf.json`. Used as the Rust half of the parallel compound task; assumes Vite is already serving :1420 in another terminal.
- **Dev: Web + Rust (parallel)** — compound task: runs **Web: dev (Vite)** + **Tauri: dev (Rust only…)** side-by-side so you see Vite and Rust logs in separate terminals.
- **Web: build**, **Tauri: build** — production builds.
- **Typecheck (all workspaces)** — root `npm run typecheck`.

> All tasks use `"type": "shell"` with an explicit `options.cwd` rooted on `${workspaceFolder:🏠 Voice Dictation (root)}`. The earlier `"type": "npm"` + `"path": "apps/web"` form does not resolve in a multi-root `.code-workspace` (the npm provider can't disambiguate `apps/web` when it's also a registered workspace folder) and produced "didn't contribute a task" errors.

### First-run checklist

1. Install [Node.js ≥ 20](https://nodejs.org/) and the stable [Rust toolchain](https://rustup.rs/).
2. Install Tauri 2 system deps for your OS — https://v2.tauri.app/start/prerequisites/.
3. **Windows only:** make sure WebView2 + MSVC build tools are present (both come with recent VS / VS Build Tools installs).
4. *(Optional — only for GitHub OAuth sign-in)* set `GITHUB_OAUTH_CLIENT_ID` **before** the first `tauri:dev`/`tauri:build`; the Rust crate reads it via `option_env!` at compile time. See the [GitHub OAuth App](#one-time-register-the-github-oauth-app-only-if-using-github-mode) section above.
5. `npm install` at the repo root.
6. `npm run tauri:dev`.

### Note on the `🐱 Cat Claw (reference)` workspace folder

`c:\Users\repo\cat_claw` is included in the multi-root workspace as **read-only reference material** for the Electron-based sibling app. It is a separate project with its own toolchain (`pnpm`, Electron, Playwright) and is **not** built or started as part of Voice Dictation. See its own [`CLAUDE.md`](../cat_claw/CLAUDE.md) for that project's commands.

Pick the provider in the API key card; the live card follows your selection.

### GitHub OAuth mode

1. Switch the toggle to **GitHub OAuth**.
2. Click **Sign in with GitHub** in the account card.
3. The shell calls `POST /login/device/code`, opens https://github.com/login/device in your default browser, and shows a `user_code` in the in-app dialog.
4. Sign in (with your corp IdP / 2FA), enter the code, click **Authorize**.
5. The shell polls `/login/oauth/access_token` and on success stores the tokens in the OS keychain (Service: `voice-dictation`, User: `github-oauth`).
6. The account card populates with name + login. If the token isn't authorized for SAML SSO on `microsoft`, an amber banner appears with an **Authorize SSO** button → opens the URL from the `X-GitHub-SSO` response header.
7. After SSO authorization, click **Re-check** to confirm.

Switching modes does **not** delete the other mode's stored secret — you can pre-populate both and flip between them.

## Production build

```bash
npm run tauri:build
```

Outputs platform installers under `apps/shell-tauri/src-tauri/target/release/bundle/`. For shipping, also configure code signing / notarization (plan §7).

## Security notes

- API keys and GitHub OAuth tokens both live **only** in the OS keychain — never in `localStorage`, IndexedDB, or logs.
- `localStorage` only holds non-sensitive UI settings (selected auth mode, selected provider id).
- Default GitHub scopes requested: `read:user`, `models:read`. No `repo` / write scopes.
- CSP in `tauri.conf.json` restricts `connect-src` to the dev server, GitHub APIs, and the bridge IPC.
- Renderer never sees long-lived OAuth tokens directly — STT clients call `bridge.auth.getAccessToken({ audience })` for short-lived bearers (plan §6.10).

## Troubleshooting

| Symptom | Likely cause |
|---|---|
| `Misconfigured: GITHUB_OAUTH_CLIENT_ID is not set` on sign-in | Rebuild the shell with the env var set (see above). |
| 403 on every API call after sign-in | OAuth App is not approved for the `microsoft` org. Ask org owner. |
| Amber SSO banner won't go away after authorizing | SSO authorization is per-token; revoking the token (sign out + sign in) and re-authorizing fixes stuck state. |
| Tauri dev window opens but is blank | Vite isn't on `127.0.0.1:1420`. Check the `beforeDevCommand` log. |
