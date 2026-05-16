import { useCallback, useEffect, useState } from 'react';
import type {
  DeviceFlowChallenge,
  GitHubAccount,
} from '@voice-dictation/bridge';
import { bridge, isInTauri } from '../bridge/tauriBridge';

/**
 * GitHub sign-in is delegated to the bundled Copilot CLI (mirrors Cat Claw's
 * `electron/backend/copilot/provider.ts`). The CLI runs the OAuth Device Flow,
 * persists the token to `~/.copilot/config.json` + the OS credential store,
 * and is later spawned again to actually call Copilot. The renderer never
 * sees the GitHub token.
 *
 * SAML SSO authorization is enforced by the CLI on the request path, so the
 * old in-app SSO probe was removed when the auth path switched to the CLI.
 * Track follow-up in voice-dictation-plan.md §6.10.
 */
export interface AuthState {
  account: GitHubAccount | null;
  challenge: DeviceFlowChallenge | null;
  busy: boolean;
  error: string | null;
}

export function useGitHubAuth(opts: { enabled?: boolean } = {}) {
  const enabled = opts.enabled ?? true;
  const [state, setState] = useState<AuthState>({
    account: null,
    challenge: null,
    busy: false,
    error: null,
  });

  // Hydrate current account on mount + subscribe to changes.
  useEffect(() => {
    if (!isInTauri() || !enabled) return;

    let cancelled = false;

    bridge.auth
      .getAccount()
      .then((account) => {
        if (cancelled) return;
        setState((s) => ({ ...s, account }));
      })
      .catch((e: unknown) =>
        setState((s) => ({ ...s, error: errMsg(e) })),
      );

    const offAccount = bridge.auth.onAccountChanged((account) => {
      setState((s) => ({ ...s, account, challenge: null }));
    });
    const offChallenge = bridge.auth.onDeviceFlowChallenge((challenge) => {
      setState((s) => ({ ...s, challenge }));
    });

    return () => {
      cancelled = true;
      offAccount();
      offChallenge();
    };
  }, [enabled]);

  const signIn = useCallback(async () => {
    setState((s) => ({ ...s, busy: true, error: null, challenge: null }));
    try {
      // Scopes are picked by the bundled Copilot CLI; we omit the option.
      const account = await bridge.auth.signInWithGitHub();
      setState((s) => ({
        ...s,
        account,
        challenge: null,
        busy: false,
      }));
    } catch (e: unknown) {
      setState((s) => ({ ...s, busy: false, error: errMsg(e) }));
    }
  }, []);

  const signOut = useCallback(async () => {
    setState((s) => ({ ...s, busy: true, error: null }));
    try {
      await bridge.auth.signOut();
      setState({
        account: null,
        challenge: null,
        busy: false,
        error: null,
      });
    } catch (e: unknown) {
      setState((s) => ({ ...s, busy: false, error: errMsg(e) }));
    }
  }, []);

  return { ...state, signIn, signOut };
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  // Tauri command errors are serialized as `{ kind, message }` (see
  // `apps/shell-tauri/src-tauri/src/auth/types.rs`).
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
