import { useCallback, useEffect, useState } from 'react';
import type {
  DeviceFlowChallenge,
  GitHubAccount,
  SsoStatus,
} from '@voice-dictation/bridge';
import { bridge, isInTauri } from '../bridge/tauriBridge';

/** Org we care about for SAML SSO. See plan §6.10. */
const SSO_ORG = 'microsoft';

export interface AuthState {
  account: GitHubAccount | null;
  challenge: DeviceFlowChallenge | null;
  sso: SsoStatus | null;
  busy: boolean;
  error: string | null;
}

export function useGitHubAuth(opts: { enabled?: boolean } = {}) {
  const enabled = opts.enabled ?? true;
  const [state, setState] = useState<AuthState>({
    account: null,
    challenge: null,
    sso: null,
    busy: false,
    error: null,
  });

  // Hydrate current account on mount + subscribe to changes.
  useEffect(() => {
    if (!isInTauri() || !enabled) return;

    let cancelled = false;

    bridge.auth
      .getAccount()
      .then(async (account) => {
        if (cancelled) return;
        setState((s) => ({ ...s, account }));
        if (account) {
          const sso = await bridge.auth.checkSsoAuthorization(SSO_ORG);
          if (!cancelled) setState((s) => ({ ...s, sso }));
        }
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
      const account = await bridge.auth.signInWithGitHub({
        scopes: ['read:user', 'models:read'],
      });
      const sso = await bridge.auth.checkSsoAuthorization(SSO_ORG);
      setState((s) => ({
        ...s,
        account,
        sso,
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
        sso: null,
        busy: false,
        error: null,
      });
    } catch (e: unknown) {
      setState((s) => ({ ...s, busy: false, error: errMsg(e) }));
    }
  }, []);

  const recheckSso = useCallback(async () => {
    try {
      const sso = await bridge.auth.checkSsoAuthorization(SSO_ORG);
      setState((s) => ({ ...s, sso }));
    } catch (e: unknown) {
      setState((s) => ({ ...s, error: errMsg(e) }));
    }
  }, []);

  return { ...state, ssoOrg: SSO_ORG, signIn, signOut, recheckSso };
}

function errMsg(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
