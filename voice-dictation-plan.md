# Voice-to-Text Dictation Tool — Plan (Web-App-in-Shell, Multi-Platform)

> Status: **DRAFT — fill in TBDs**
> Owner: _TBD_
> Last updated: 2026-05-01

---

## 1. Goal

Build a cross-platform desktop dictation utility that:

1. Requests microphone permission.
2. Captures audio on demand (push-to-talk hotkey, toggle, or VAD).
3. Sends audio to an AI speech-to-text (STT) model.
4. Inserts the recognized text into the UI control currently under the mouse pointer (or focused control).

**Architecture choice:** a single **web app (UI + STT logic)** embedded inside a thin **native shell** per platform. The shell exposes a small bridge for OS-specific capabilities the browser sandbox can't do.

> _Add product context: target users, success criteria, must-have vs. nice-to-have._

---

## 2. Why "Web App in a Native Shell"

Pros:

- One UI/UX codebase (React/Svelte/Vue) for Windows, macOS, Linux — and reusable in a real browser as a "lite" mode.
- Audio capture via `getUserMedia` is portable and battle-tested.
- Settings UI, transcription history, onboarding — all in HTML/CSS/JS.
- Easy to ship updates (web bundle hot-reloads inside the shell).

Cons / things the shell still has to do natively:

- **Global hotkeys** outside the app window.
- **Text injection at the system cursor / focused control.**
- **System tray / menu bar icon.**
- **Always-on-top HUD overlay** with click-through behavior.
- **Auto-launch on login**, deep links to OS privacy settings.
- **Secure secret storage** (OS keychain).

So the design is: **web app does everything it can; native shell exposes a typed IPC for the rest.**

---

## 3. Open Decisions (fill these in)

| Decision | Options | Choice | Notes |
|---|---|---|---|
| Shell framework | **Tauri 2** (Rust), **Electron** (Node), **Wails** (Go), **.NET MAUI Blazor Hybrid** | _TBD_ | Tauri = smallest binary + native webview; Electron = largest ecosystem; Wails = good Go story; MAUI = .NET shop. |
| Web stack | React + Vite + TS, Svelte + Vite, Solid | _TBD_ | Pick what the team knows. |
| STT backend | OpenAI Whisper API, Azure AI Speech, Deepgram, Google STT, **local** `whisper.cpp` / `faster-whisper` | _TBD_ | Latency / accuracy / privacy / cost trade-offs. |
| Trigger model | Push-to-talk hotkey, toggle hotkey, always-on VAD | _TBD_ | Push-to-talk is safest. |
| Text injection | Accessibility APIs, simulated keystrokes, clipboard paste | _TBD_ (likely all three, with fallback chain) | Pick primary + fallbacks per OS. |
| Distribution | MSIX/MSI (Win), DMG + notarized (mac), AppImage/deb/rpm (Linux) | _TBD_ | |
| Local vs. cloud STT default | _TBD_ | _TBD_ | Drives privacy story. |
| Target platforms (v1) | Win, macOS, Linux | _TBD_ | Mobile via Capacitor later? |
| Authentication | API keys, GitHub OAuth, MSAL/Entra ID | **Both: GitHub OAuth (Device Flow) and BYO API key**, user-selectable in Settings | OAuth uses corp account `xiaoqianchen_microsoft` (unlimited token usage when SAML SSO is authorized for `microsoft`); API-key mode requires no sign-in and is the default. |
| Cloud STT auth source | Per-provider API keys, **GitHub-issued token** (GitHub Models / Copilot inference) | **Either GitHub-issued token OR BYO API key**, depending on selected mode | STT clients receive a credential via a unified `getCredential()` shim regardless of mode. |

---

## 4. High-Level Architecture

```
+--------------------------------------------------------+
|                      Native Shell                      |
|  (Tauri / Electron / Wails / MAUI)                     |
|                                                        |
|  - Window + tray + global hotkey                       |
|  - Native bridge (IPC):                                |
|      registerHotkey, captureAudio?, getTargetControl,  |
|      injectText, openPrivacySettings, secretStore      |
|  - Native modules per OS:                              |
|      Win: WinAPI / UIA / WASAPI                        |
|      mac: AppKit / Accessibility / CoreAudio           |
|      Linux: AT-SPI2 / xdotool|wtype / PipeWire         |
+----------------------+---------------------------------+
                       |  IPC (typed messages)
+----------------------v---------------------------------+
|                       Web App                          |
|  (React + Vite + TS, runs in OS webview)               |
|                                                        |
|  - Settings UI, history, onboarding                    |
|  - Audio capture (getUserMedia) + VAD                  |
|  - STT provider plugins (cloud / local-via-bridge)     |
|  - Transcript post-processing (punct, commands)        |
|  - State (Zustand/Redux) + persistence (IndexedDB)     |
+--------------------------------------------------------+
```

> _Add a sequence diagram for the push-to-talk happy path here._

---

## 5. Native Shell Selection (recommended deep-dive)

Recommended default: **Tauri 2**.

- ~3–10 MB installer vs. ~80–150 MB Electron.
- Uses OS-native webview (WebView2 on Win, WKWebView on mac, WebKitGTK on Linux) — lower memory.
- Rust gives easy access to OS APIs and good cross-compilation.
- Tauri 2 has a stable plugin model (`tauri-plugin-global-shortcut`, `tauri-plugin-clipboard-manager`, `tauri-plugin-autostart`, `tauri-plugin-store`, `tauri-plugin-os`, `tauri-plugin-stronghold`).

Pick **Electron** if:

- The team is JS-only and Rust adoption is a blocker.
- You need Node-only npm packages (e.g., specific STT SDKs) inside the shell.

Pick **Wails** if Go is the org's lingua franca.

Pick **MAUI Blazor Hybrid** if this lives inside a Microsoft .NET shop and may share code with other .NET apps.

> _Decision: ___________________________________________________________

---

## 6. Component Design

### 6.1 Microphone Permission

| Platform | Mechanism |
|---|---|
| Windows | OS privacy setting + `getUserMedia` prompt inside webview. Deep link: `ms-settings:privacy-microphone`. MSIX must declare `microphone` capability. |
| macOS | Info.plist `NSMicrophoneUsageDescription`; first-use TCC prompt; deep link `x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone`. |
| Linux | PipeWire / PulseAudio policy (often allow-by-default); handle device-not-found gracefully. |

The shell exposes `permissions.ensureMic()` that triggers / detects the prompt and returns a normalized status.

### 6.2 Audio Capture

- Done in the **web app** via `navigator.mediaDevices.getUserMedia({ audio: { sampleRate: 16000, channelCount: 1, echoCancellation: true, noiseSuppression: true } })`.
- Use `AudioWorklet` to downsample/encode to 16 kHz mono PCM or Opus.
- Optional client-side VAD: `silero-vad-web` or `webrtcvad-wasm`.
- Configurable max utterance length (e.g., 30 s).

### 6.3 Trigger / Activation

- **Global hotkey** registered through the shell (browser can't do this).
  - Tauri: `tauri-plugin-global-shortcut`.
  - Electron: `globalShortcut.register`.
  - Default: `Ctrl+Alt+Space` (Win/Linux), `Cmd+Opt+Space` (mac). Configurable.
- Modes: **hold-to-talk** vs. **tap-to-toggle**.
- Tray icon with status: idle / listening / transcribing / error.
- Optional tiny always-on-top **HUD overlay window** showing waveform + status.

### 6.4 STT Integration (pluggable)

Define a TypeScript interface used by the web app:

```ts
export interface ISpeechToText {
  transcribe(input: {
    pcm: Float32Array | Blob;
    sampleRate: number;
    language?: string;
    signal?: AbortSignal;
  }): Promise<TranscriptionResult>;
  // Optional streaming
  transcribeStream?(input: ...): AsyncIterable<TranscriptionDelta>;
}
```

Implementations:

- `GitHubModelsWhisperClient` *(OAuth mode)* — calls a Whisper-capable model via GitHub-authenticated inference. Pulls a short-lived bearer from `bridge.auth.getAccessToken({ audience })`. Honors org-level rate limits; corp account `xiaoqianchen_microsoft` has effectively unlimited usage when SAML SSO is authorized.
- `OpenAIWhisperClient` *(API-key mode default)* — `POST /v1/audio/transcriptions` (multipart). Reads the BYO key from `bridge.secrets.get('stt.openai.apiKey')`.
- `AzureSpeechClient` — Azure Speech SDK (continuous recognition for streaming). API-key mode.
- `DeepgramClient` — websocket streaming. API-key mode.
- `LocalWhisperBridgeClient` — calls the **shell** which runs `whisper.cpp` / `faster-whisper` locally. No credential needed.

Auth: every cloud client receives a credential via a single `getCredential(providerId)` helper. In OAuth mode it returns `bridge.auth.getAccessToken({ audience })`; in API-key mode it returns the value of `bridge.secrets.get('stt.<providerId>.apiKey')`. The web app never sees long-lived OAuth tokens (see §6.10).

Streaming vs. batch:

- Batch: simpler; user waits until end-of-utterance.
- Streaming: lower perceived latency; partial results into HUD.

### 6.5 Target-Control Resolution (native shell only)

Goal: identify the UI element to receive the text. Implemented in native code, called from the web app over IPC: `bridge.target.snapshot()`.

| Platform | API | Notes |
|---|---|---|
| Windows | UI Automation (`AutomationElement.FromPoint`, `ValuePattern`, `TextPattern`); `WindowFromPoint` for HWND fallback | Detect `IsPassword` and refuse |
| macOS | Accessibility API (`AXUIElementCopyElementAtPosition`, `AXValue`, `AXFocusedUIElement`) | Requires Accessibility permission (Settings → Privacy & Security → Accessibility) |
| Linux | AT-SPI2 (`Atspi.get_desktop`, `accessible_at_point`), with `xdotool`/`ydotool`/`wtype` fallback | Wayland complicates injection — confirm compositor support |

Snapshot at trigger time (not at completion) so cursor movement during recording doesn't change the target.

### 6.6 Text Injection (native shell only)

Layered strategy, per platform, exposed as `bridge.target.inject({text, mode})`:

1. **Primary — Accessibility set-value:**
   - Win: `ValuePattern.SetValue` / `TextPattern` insertion.
   - mac: `AXUIElementSetAttributeValue(elem, kAXValueAttribute, ...)`.
   - Linux: AT-SPI `EditableText.insertText`.
2. **Fallback A — Synthetic keystrokes (Unicode):**
   - Win: `SendInput` with `KEYEVENTF_UNICODE`.
   - mac: `CGEventCreateKeyboardEvent` + `CGEventKeyboardSetUnicodeString`.
   - Linux: `xdotool type` (X11) / `wtype` or `ydotool` (Wayland).
3. **Fallback B — Clipboard paste (opt-in):** save → set → `Ctrl/Cmd+V` → restore. Side-effect-y; only when user opts in.

Add a small typing-delay knob for apps that drop fast input.

### 6.7 Configuration & Persistence

- Web-app state: IndexedDB / `localStorage` for non-sensitive settings.
- **Secrets** stored via shell using OS keychain (never in IndexedDB / localStorage):
  - GitHub OAuth **refresh token** and cached **access token** (primary auth — see §6.10).
  - Optional BYO provider keys (OpenAI / Azure / Deepgram) for users not on a corp GitHub plan.
  - Tauri: `tauri-plugin-stronghold` or `keyring` crate.
  - Electron: `keytar` (or `safeStorage`).
  - mac: Keychain. Win: DPAPI / Credential Manager. Linux: libsecret.
- Settings UI (web app): GitHub sign-in status + account, hotkey, STT provider, language, input device, injection mode, auto-punctuation, profanity filter, auto-launch.

### 6.8 UI Surface

- **Main window** (web app): settings + transcript history + onboarding.
- **Tray icon** with menu: Listen, Settings, Open Logs, About, Quit.
- **HUD overlay window** (small, always-on-top, click-through) showing live status / waveform.
- **Toast notifications** via OS notification API.

### 6.9 Native Bridge — Proposed IPC Contract

```ts
// packages/bridge/src/contract.ts
export interface NativeBridge {
  permissions: {
    ensureMic(): Promise<'granted' | 'denied' | 'unknown'>;
    ensureAccessibility(): Promise<'granted' | 'denied' | 'unknown'>;
    openPrivacySettings(kind: 'mic' | 'accessibility'): Promise<void>;
  };
  hotkey: {
    register(accelerator: string, mode: 'hold' | 'toggle'): Promise<HotkeyHandle>;
    unregister(handle: HotkeyHandle): Promise<void>;
    onEvent(cb: (e: HotkeyEvent) => void): Unsubscribe;
  };
  target: {
    snapshot(): Promise<TargetSnapshot>;        // Captures element under cursor
    inject(req: InjectRequest): Promise<InjectResult>;
  };
  secrets: {
    set(key: string, value: string): Promise<void>;
    get(key: string): Promise<string | null>;
    delete(key: string): Promise<void>;
  };
  auth: {
    /** Starts GitHub OAuth Device Flow; opens the verification URL in the user's browser. */
    signInWithGitHub(opts?: { scopes?: string[] }): Promise<GitHubAccount>;
    signOut(): Promise<void>;
    getAccount(): Promise<GitHubAccount | null>;
    /** Returns a short-lived bearer for a given audience (e.g. 'github-models'). Refreshes silently. */
    getAccessToken(opts: { audience: 'github-models' | 'github-api' }): Promise<{ token: string; expiresAt: number }>;
    /** True if the user's token is authorized for SAML SSO on the given org (e.g. 'microsoft'). */
    checkSsoAuthorization(org: string): Promise<{ authorized: boolean; ssoUrl?: string }>;
    onAccountChanged(cb: (a: GitHubAccount | null) => void): Unsubscribe;
  };
  audio?: {
    listInputDevices(): Promise<AudioDevice[]>;  // optional, complements getUserMedia
  };
  stt?: {
    runLocalWhisper(req: LocalSttRequest): Promise<TranscriptionResult>;
  };
  app: {
    setAutoLaunch(enabled: boolean): Promise<void>;
    showHud(state: HudState): Promise<void>;
    quit(): Promise<void>;
  };
}

export interface GitHubAccount {
  login: string;          // e.g. 'xiaoqianchen_microsoft'
  id: number;
  name?: string;
  avatarUrl?: string;
  scopes: string[];
  ssoOrgs: string[];      // orgs the token is SSO-authorized for, e.g. ['microsoft']
}
```

Implement once per shell (Tauri commands / Electron `ipcMain`), expose to renderer with the **same** TS types.

### 6.10 Authentication (two modes — user picks in Settings)

The app supports two credential sources, switchable at runtime via a Settings toggle. The choice persists in `localStorage` under `auth.mode`; secrets in either mode are stored via the shell in the OS keychain.

```ts
type AuthMode = 'github' | 'apiKey';
```

**Default:** `apiKey` (works with no setup beyond pasting a key). `github` is the corp-friendly path with unlimited quota.

#### Mode A — BYO API key (no sign-in)

- Settings shows an **API key** card per supported provider (OpenAI, Azure, Deepgram, …).
- Web app calls `bridge.secrets.set('stt.<providerId>.apiKey', value)`. Key is stored in the OS keychain under service `voice-dictation`, account `secret:stt.<providerId>.apiKey`.
- STT clients fetch the key on each request: `await bridge.secrets.get('stt.<providerId>.apiKey')`.
- No network calls are made to GitHub; `bridge.auth.*` is never invoked.
- Clearing the key (Sign-out equivalent) calls `bridge.secrets.delete(...)` and the UI returns to the empty state.
- Threats: same surface as any keychain-backed secret. Redact `sk-`, `gho_`, `ghs_`, `ghu_` patterns and `Authorization` headers in logs.

#### Mode B — GitHub OAuth Device Flow (RFC 8628)

*Identity provider:* GitHub. Corp account: `xiaoqianchen_microsoft` (Microsoft, unlimited inference quota for GitHub-routed STT).

*Why offer this:*

- Single sign-in unlocks GitHub-routed AI inference (Whisper et al.) without per-provider keys.
- Users on the corp plan inherit the org's quota; no key rotation chores.
- Familiar consent UX — the same flow as `gh` CLI.

*Flow — OAuth 2.0 Device Authorization Grant:*

1. User clicks **Sign in with GitHub** in the web app.
2. Web app calls `bridge.auth.signInWithGitHub()`.
3. Shell `POST`s to `https://github.com/login/device/code` with the registered OAuth App client id and requested scopes.
4. Shell receives `device_code`, `user_code`, `verification_uri`, `interval`, `expires_in`.
5. Shell opens `verification_uri` in the user's default browser and shows the `user_code` in an in-app dialog.
6. User authenticates in the browser (incl. corporate IdP / 2FA) and enters the code.
7. Shell polls `https://github.com/login/oauth/access_token` at `interval` until success.
8. Shell stores `refresh_token` + access token in the OS keychain; emits `onAccountChanged`.

Device flow keeps the OAuth client secret out of the desktop binary (public client) and avoids embedding a webview-based login.

*SAML SSO handling (Microsoft corp account):*

The `microsoft` org enforces SAML SSO. A freshly issued token will return `403` with `X-GitHub-SSO: required; url=...` when calling org-protected resources. The shell handles this:

- On any `403` with that header, surface an actionable banner: **"Authorize this app for Microsoft SSO"** with a button that opens the `sso?authorization_request=…` URL.
- After the user completes SSO in the browser, the next API call succeeds. Cache `ssoOrgs: ['microsoft']` on the account.
- `bridge.auth.checkSsoAuthorization('microsoft')` runs a cheap probe (e.g. `GET /orgs/microsoft`) on app start and after sign-in, so the UI can preempt failures before the first transcription.
- Token revocation / org removal → 401/403 → drop into re-auth flow.

*Scopes (minimum viable):*

- `read:user` — populate the account card.
- `models:read` *(or whatever the GitHub Models inference endpoint requires at GA)* — call the Whisper-capable model.
- No `repo`, no `write:*` scopes.

*Token lifecycle:*

- Access token is short-lived; refresh token is long-lived but rotating.
- Shell refreshes silently ≥ 60 s before expiry; serializes concurrent refreshes.
- On refresh failure (revoked, expired, SSO lapsed), shell emits `onAccountChanged(null)` and the web app drops to the signed-out state.
- `signOut()` deletes both tokens from the keychain and calls GitHub's token revocation endpoint best-effort.

*OAuth App registration (one-time, ops):*

- Register a GitHub OAuth App owned by the project (not a personal account). Enable **Device Flow**. No callback URL needed for device flow.
- Record the client id in shell config; **no client secret** ships in the binary.
- For the corp account to have full quota, ensure the OAuth App is approved for the `microsoft` org (org owner action) so SSO authorization is allowed.

*Threats considered:*

- *Token exfiltration from disk* → OS keychain only; never written to logs / IndexedDB; redacted in crash reports.
- *Phishing the device code* → display the exact `verification_uri` (not a shortener) and the expected GitHub hostname.
- *Token replay across machines* → tokens are bound to the OAuth App + user; revocation works.

#### Switching modes

The Settings toggle changes `auth.mode` in `localStorage` and re-renders the appropriate card. Switching does **not** delete the other mode's stored secret — a user can pre-populate both and flip between them. STT calls always read from the active mode only.

---

## 7. Privacy, Security, Compliance

- **Mic indicator:** OS shows one; in-app HUD reinforces it.
- **No silent recording:** capture only while hotkey held or user-toggled.
- **Local-only mode:** route to local Whisper via shell for sensitive contexts.
- **No telemetry of audio content** by default; opt-in error reporting (text-only, redacted).
- **Password fields:** detect via accessibility API and refuse injection.
- **Auth secret storage:** GitHub OAuth refresh tokens and any BYO API keys live in the OS keychain via the shell; never plaintext, never in IndexedDB / `localStorage`, never logged.
- **Token scoping:** request the minimum GitHub scopes (`read:user`, `models:read`); no `repo` / write scopes. Document in onboarding.
- **SSO enforcement:** for the `microsoft` org, fail closed if SAML SSO is not authorized — show the SSO authorization prompt instead of silently retrying.
- **Logs:** rotate, redact transcriptions unless user opts in. Redact `Authorization` headers and any `gho_` / `ghs_` / `ghu_` token-shaped strings.
- **Network:** TLS only; verify provider hostnames; CSP locked down in webview.
- **Webview hardening:**
  - Disable Node integration (Electron) / use `contextBridge` only.
  - Tauri allowlist limited to declared commands.
  - CSP: no inline scripts, no remote origins beyond STT endpoints.
- **Code signing & notarization:** Authenticode (Win), Developer ID + notarization (mac).

> _Add data-flow diagram and STRIDE threat model here._

---

## 8. Error Handling & Edge Cases

- Mic permission denied → deep-link to OS settings.
- Accessibility permission missing (mac/Linux) → guided onboarding.
- No microphone present.
- STT API failure / quota exceeded → fall back / retry with backoff.
- Network offline → fallback to local STT or queue.
- Target control read-only or password → abort + notify.
- Mouse moves between trigger and inject → snapshot target on trigger, not on completion.
- Multiple monitors / DPI scaling for cursor coordinates.
- IME / non-Latin input — verify with CJK keyboards.
- Wayland: text injection support varies by compositor (GNOME/KDE/Sway).
- Elevated/admin apps (Win): UIAccess manifest may be needed.
- Webview audio quirks (Safari/WKWebView vs. Chromium).

---

## 9. Performance Targets

| Metric | Target |
|---|---|
| Hotkey → recording start | < 50 ms |
| End-of-utterance → text inserted (cloud STT, 5 s clip) | < 1.5 s p50 |
| End-of-utterance → text inserted (local Whisper small) | < 2.5 s p50 on RTX 30-series / M-series |
| CPU idle (listening off) | < 1% |
| RAM idle | < 150 MB (cloud) / < 1.5 GB (local model loaded) |
| Installer size (Tauri target) | < 15 MB |

---

## 10. Repo Layout (proposed)

```
voice-dictation/
├── apps/
│   ├── web/                 # React + Vite app (the UI + STT logic)
│   └── shell-tauri/         # Tauri 2 shell (Rust) — primary
│   └── shell-electron/      # (optional) Electron shell
├── packages/
│   ├── bridge/              # TS types for the native bridge contract
│   ├── stt/                 # provider plugins (Whisper / Azure / Deepgram)
│   ├── audio/               # capture + VAD + encoders (web)
│   └── ui/                  # shared React components
├── native/
│   ├── win/                 # UIA / SendInput helpers (Rust crate or C++)
│   ├── mac/                 # AX helpers (Rust + objc / Swift bindings)
│   └── linux/               # AT-SPI / wtype / xdotool wrappers
├── docs/
└── e2e/                     # Playwright + native-driven smoke tests
```

---

## 11. Tech Stack (proposed — confirm)

- **Shell:** Tauri 2 (Rust) — primary; Electron as optional alt.
- **UI:** React + Vite + TypeScript + Tailwind (or Fluent UI / Radix).
- **State:** Zustand or Redux Toolkit; React Query for STT calls.
- **Audio:** `getUserMedia` + AudioWorklet; `silero-vad-web`.
- **STT default:** GitHub-authenticated Whisper inference (cloud) via the corp account; `whisper.cpp` (local) as fallback. OpenAI Whisper direct API as BYO-key alternative.
- **Auth:** GitHub OAuth 2.0 Device Authorization Grant (RFC 8628), implemented in the shell. SAML SSO authorization handled for the `microsoft` org. No client secret in the binary.
- **Tests:** Vitest (web), Rust `cargo test` (shell), Playwright (E2E), targeted manual matrix per OS.
- **CI:** GitHub Actions matrix (windows-latest, macos-latest, ubuntu-latest).

---

## 12. Milestones

1. **M0 — Spike:** Tauri + React shell loading; `getUserMedia` records and saves a WAV inside the app; cloud Whisper transcribes; printed to console.
2. **M0.5 — Auth modes:** Settings toggle for `apiKey` vs `github`. API-key flow (paste + keychain store) ships first; GitHub Device Flow + SAML SSO authorization for `microsoft` org ships in the same milestone, verified end-to-end with `xiaoqianchen_microsoft`.
3. **M1 — Hotkey + tray:** push-to-talk via shell, status states, single STT provider.
3. **M2 — Inject under cursor (Win):** UIA target resolution + ValuePattern/SendInput.
4. **M3 — Settings & secrets:** config UI, OS-keychain-stored API keys, device picker.
5. **M4 — macOS shell parity:** AX target resolution + injection; signing + notarization.
6. **M5 — Linux shell parity:** AT-SPI + wtype/xdotool; Wayland matrix.
7. **M6 — Pluggable providers:** add local Whisper bridge + one more cloud provider.
8. **M7 — Polish:** HUD overlay, error toasts, structured logging, packaging/installers.
9. **M8 — Hardening:** password-field guard, multi-DPI, IME, accessibility audit, perf budget.

> _Add owners and target dates as you scope each milestone._

---

## 13. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Wayland text injection inconsistent | High (Linux) | Document supported compositors; ship X11 + Wayland paths |
| macOS Accessibility prompt friction | Med | Strong onboarding flow; deep links; clear copy |
| STT latency hurts UX | High | Streaming STT, partial results, local fallback |
| Webview API drift across OSes (WKWebView vs. WebView2 vs. WebKitGTK) | Med | Feature-detect; CI smoke tests on each |
| Some apps reject simulated input | Med | Multi-tier injection; per-app overrides |
| Mic privacy concerns | High | Clear HUD, hotkey-only by default, local mode |
| API costs scale with usage | Med | Corp GitHub account (`xiaoqianchen_microsoft`) for unlimited internal use; local Whisper fallback; per-user usage caps for BYO-key path |
| GitHub OAuth App not approved for `microsoft` org | High | File org OAuth App approval request early in M0.5; until approved, devs use personal GitHub accounts with BYO keys |
| SAML SSO authorization expires / is revoked | Med | Detect `X-GitHub-SSO` header on every 403, prompt re-authorization; clear UI state on revocation |
| GitHub token leak via logs / crash reports | High | Keychain-only storage; redact `gh[oups]_` patterns and `Authorization` headers in logs and Sentry scrubber |
| Code-signing / notarization overhead | Med | Automate in CI; secrets in vault |

---

## 14. Open Questions

- Continuous dictation across multiple controls in one session?
- Punctuation: rely on STT model, or post-process with a small LLM pass?
- "Command mode" (e.g., "new line", "delete that")?
- Multilingual: auto-detect or user-selected?
- Mobile (iOS/Android) story via Capacitor / Tauri Mobile? Likely no system-wide injection — only in-app dictation.
- Enterprise: org-managed config, allow-list of STT providers, audit logging?

---

## 15. Definition of Done (v1)

- [ ] Push-to-talk hotkey works on Win/mac/Linux.
- [ ] Settings toggle switches between `apiKey` and `github` auth modes; both flows transcribe successfully.
- [ ] API-key mode: paste-and-save works with no sign-in; key persists in OS keychain across restarts.
- [ ] GitHub mode: Device Flow sign-in works; `xiaoqianchen_microsoft` can transcribe end-to-end with SAML SSO authorized for `microsoft`.
- [ ] Cloud STT transcribes and inserts text into focused app under cursor.
- [ ] Settings UI persists; GitHub refresh token and any BYO API keys stored in OS keychain (never plaintext).
- [ ] Tray icon + minimal HUD overlay.
- [ ] Signed/notarized installers for all three OSes.
- [ ] Privacy doc + opt-in telemetry + crash reporting.
- [ ] CI green on all three OS runners.

---

## 16. References (to fill in)

- Tauri 2 docs (commands, plugins, security)
- Electron contextBridge / `globalShortcut` docs
- Windows UI Automation `ValuePattern` / `TextPattern`
- macOS Accessibility API + TCC
- Linux AT-SPI2; `wtype`, `ydotool`, `xdotool`
- Chosen STT provider API docs
- GitHub: "Authorizing OAuth apps" — Device Flow (RFC 8628)
- GitHub: "Authenticating with SAML single sign-on" (`X-GitHub-SSO` header, org authorization)
- GitHub: OAuth App / org approval flow for the `microsoft` org
- GitHub Models inference API auth + rate limits
