import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type {
  OAuthProviderId,
  ProviderConnectionsStatus,
} from '../../shared/types.ts';

const CLIENT_SID_KEY = 'cortex_oauth_client_sid';

export interface ProviderSetupHint {
  provider: OAuthProviderId;
  message: string;
  callbackUrl: string;
  missingEnv: string[];
}

export function isTrustedOAuthOrigin(origin: string): boolean {
  return typeof window !== 'undefined' && origin === window.location.origin;
}

function readStoredClientSid(): string | null {
  try {
    return typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(CLIENT_SID_KEY) : null;
  } catch {
    return null;
  }
}

function writeStoredClientSid(sid: string | undefined): void {
  if (!sid) return;
  try {
    if (typeof sessionStorage !== 'undefined') {
      sessionStorage.setItem(CLIENT_SID_KEY, sid);
    }
  } catch {
    // Ignore storage restriction
  }
}

export function getProviderClientHeaders(): Record<string, string> {
  const sid = readStoredClientSid();
  return sid ? { 'X-Provider-Client-Id': sid } : {};
}

export function useProviderOAuth(authUser: User | null) {
  const [status, setStatus] = useState<ProviderConnectionsStatus | null>(null);
  const [loadingProvider, setLoadingProvider] = useState<OAuthProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setupHint, setSetupHint] = useState<ProviderSetupHint | null>(null);

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);
  const activeProviderRef = useRef<OAuthProviderId | null>(null);
  const authAttemptStartedAtRef = useRef<number>(0);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshStatus = useCallback(async (verify = false) => {
    try {
      const idToken = authUser ? await authUser.getIdToken() : null;
      const fbRefresh = authUser?.refreshToken || '';
      const url = verify ? '/api/oauth/providers/status?verify=1' : '/api/oauth/providers/status';
      const res = await fetch(url, {
        credentials: 'include',
        headers: {
          ...getProviderClientHeaders(),
          ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
          ...(fbRefresh ? { 'X-Firebase-Refresh-Token': fbRefresh } : {}),
        },
      });
      if (res.ok) {
        const data = (await res.json()) as ProviderConnectionsStatus;
        writeStoredClientSid(data.clientSessionId);
        setStatus(data);
        return data;
      }
    } catch {
      // Ignore transient status fetch issues
    }
    return null;
  }, [authUser]);

  useEffect(() => {
    void refreshStatus(true);
  }, [refreshStatus]);

  useEffect(() => {
    const onFocusOrVisible = () => {
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (activeProviderRef.current) {
        void refreshStatus();
      }
    };
    window.addEventListener('focus', onFocusOrVisible);
    document.addEventListener('visibilitychange', onFocusOrVisible);
    return () => {
      window.removeEventListener('focus', onFocusOrVisible);
      document.removeEventListener('visibilitychange', onFocusOrVisible);
    };
  }, [refreshStatus]);

  useEffect(() => {
    const handleAuthMessage = (data: {
      type?: string;
      provider?: OAuthProviderId;
      error?: string;
    } | null) => {
      if (!data?.type) return;
      if (data.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        activeProviderRef.current = null;
        setLoadingProvider(null);
        setError(null);
        setSetupHint(null);
        void refreshStatus();
      } else if (data.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        activeProviderRef.current = null;
        setLoadingProvider(null);
        setError(data.error || 'OAuth authorization failed.');
      }
    };

    const onWindowMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;
      handleAuthMessage(
        event.data as { type?: string; provider?: OAuthProviderId; error?: string } | null,
      );
    };

    let bc: BroadcastChannel | null = null;
    if (typeof BroadcastChannel !== 'undefined') {
      bc = new BroadcastChannel('cortex_oauth_channel');
      bc.onmessage = (event: MessageEvent) => {
        if (!activeProviderRef.current) return;
        const payload = event.data as {
          type?: string;
          provider?: OAuthProviderId;
          error?: string;
        } | null;
        if (payload?.provider === activeProviderRef.current) {
          handleAuthMessage(payload);
        }
      };
    }

    window.addEventListener('message', onWindowMessage);
    return () => {
      window.removeEventListener('message', onWindowMessage);
      bc?.close();
      stopPolling();
    };
  }, [refreshStatus, stopPolling]);

  const connectProvider = useCallback(
    async (provider: OAuthProviderId): Promise<boolean> => {
      setError(null);
      setSetupHint(null);
      setLoadingProvider(provider);
      activeProviderRef.current = provider;
      authAttemptStartedAtRef.current = Date.now();

      const popup = window.open(
        'about:blank',
        `cortex_${provider}_oauth`,
        'width=620,height=720,menubar=no,toolbar=no,status=no',
      );

      if (!popup) {
        activeProviderRef.current = null;
        setLoadingProvider(null);
        setError('Popups were blocked by your browser. Please allow popups and try again.');
        return false;
      }

      try {
        popup.document.title = `Connecting ${provider === 'github' ? 'GitHub' : 'Vercel'}...`;
        popup.document.body.innerHTML =
          '<div style="font-family:system-ui,sans-serif;display:flex;height:100vh;align-items:center;justify-content:center;background:#0b0f17;color:#e2e8f0;margin:0;font-size:14px;">Preparing OAuth 2.0 + PKCE authorization...</div>';
      } catch {
        // Ignore cross-origin edge cases
      }

      try {
        const idToken = authUser ? await authUser.getIdToken() : null;
        const fbRefresh = authUser?.refreshToken || '';
        const res = await fetch(`/api/oauth/providers/${provider}/url`, {
          credentials: 'include',
          headers: {
            ...getProviderClientHeaders(),
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            ...(fbRefresh ? { 'X-Firebase-Refresh-Token': fbRefresh } : {}),
          },
        });
        const data = (await res.json()) as {
          url?: string;
          error?: string;
          callbackUrl?: string;
          missingEnv?: string[];
          clientSessionId?: string;
        };

        writeStoredClientSid(data.clientSessionId);

        if (!res.ok || !data.url) {
          popup.close();
          activeProviderRef.current = null;
          setLoadingProvider(null);
          if (data.missingEnv?.length && data.callbackUrl) {
            setSetupHint({
              provider,
              message: data.error || `Configure ${provider.toUpperCase()} OAuth credentials.`,
              callbackUrl: data.callbackUrl,
              missingEnv: data.missingEnv,
            });
          } else {
            setError(data.error || `Unable to start ${provider} OAuth flow.`);
          }
          return false;
        }

        popup.location.replace(data.url);
        popupRef.current = popup;
        stopPolling();

        return await new Promise<boolean>((resolve) => {
          let settled = false;
          let pollCount = 0;

          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            stopPolling();
            window.removeEventListener('message', onPopupDone);
            bc?.close();
            activeProviderRef.current = null;
            popupRef.current = null;
            setLoadingProvider(null);
            resolve(ok);
          };

          const handleDonePayload = async (
            payload: { type?: string; provider?: OAuthProviderId; error?: string } | null,
          ) => {
            if (!payload?.type) return;
            if (payload.type === 'OAUTH_AUTH_SUCCESS') {
              await refreshStatus();
              finish(true);
            } else if (payload.type === 'OAUTH_AUTH_ERROR') {
              setError(payload.error || `${provider} OAuth authorization failed.`);
              finish(false);
            }
          };

          const onPopupDone = (ev: MessageEvent) => {
            if (!isTrustedOAuthOrigin(ev.origin)) return;
            if (ev.source !== popup) return;
            void handleDonePayload(
              ev.data as { type?: string; provider?: OAuthProviderId; error?: string } | null,
            );
          };

          let bc: BroadcastChannel | null = null;
          if (typeof BroadcastChannel !== 'undefined') {
            bc = new BroadcastChannel('cortex_oauth_channel');
            bc.onmessage = (ev: MessageEvent) => {
              const payload = ev.data as {
                type?: string;
                provider?: OAuthProviderId;
                error?: string;
              } | null;
              if (payload?.provider === provider) {
                void handleDonePayload(payload);
              }
            };
          }

          window.addEventListener('message', onPopupDone);

          pollTimerRef.current = window.setInterval(async () => {
            pollCount += 1;
            const shouldRefresh = popup.closed || pollCount % 2 === 0;
            if (!shouldRefresh) return;

            const updated = await refreshStatus();
            const isNowConnected = Boolean(
              provider === 'github' ? updated?.github.connected : updated?.vercel.connected,
            );
            if (isNowConnected) {
              finish(true);
              return;
            }

            if (
              updated?.lastError &&
              updated.lastError.provider === provider &&
              updated.lastError.at >= authAttemptStartedAtRef.current - 5000
            ) {
              setError(updated.lastError.message);
              finish(false);
              return;
            }

            if (popup.closed) {
              setError((prev) =>
                prev || `${provider === 'github' ? 'GitHub' : 'Vercel'} popup closed before completing authorization.`,
              );
              finish(false);
              return;
            }

            if (pollCount >= 240) {
              finish(false);
            }
          }, 700);
        });
      } catch (err) {
        try {
          popup.close();
        } catch {
          // Ignore close failures
        }
        activeProviderRef.current = null;
        setLoadingProvider(null);
        setError(err instanceof Error ? err.message : 'OAuth connection error.');
        return false;
      }
    },
    [authUser, refreshStatus, stopPolling],
  );

  const connectVercelToken = useCallback(
    async (vercelToken: string): Promise<boolean> => {
      setError(null);
      setSetupHint(null);
      setLoadingProvider('vercel');
      try {
        const idToken = authUser ? await authUser.getIdToken() : null;
        const fbRefresh = authUser?.refreshToken || '';
        const res = await fetch('/api/oauth/providers/vercel/token', {
          method: 'POST',
          credentials: 'include',
          headers: {
            'Content-Type': 'application/json',
            ...getProviderClientHeaders(),
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            ...(fbRefresh ? { 'X-Firebase-Refresh-Token': fbRefresh } : {}),
          },
          body: JSON.stringify({
            token: vercelToken.trim(),
            ...(fbRefresh ? { fbRefreshToken: fbRefresh } : {}),
          }),
        });
        const data = (await res.json().catch(() => ({}))) as ProviderConnectionsStatus & {
          error?: string;
        };
        if (data.clientSessionId) {
          writeStoredClientSid(data.clientSessionId);
        }
        if (!res.ok) {
          setError(data.error || 'Failed to verify Vercel token.');
          return false;
        }
        setStatus(data);
        return Boolean(data.vercel?.connected);
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to connect Vercel token.');
        return false;
      } finally {
        setLoadingProvider(null);
      }
    },
    [authUser],
  );

  const disconnect = useCallback(
    async (provider: OAuthProviderId) => {
      setError(null);
      try {
        const idToken = authUser ? await authUser.getIdToken() : null;
        const fbRefresh = authUser?.refreshToken || '';
        const res = await fetch(`/api/oauth/providers/${provider}/disconnect`, {
          method: 'POST',
          credentials: 'include',
          headers: {
            ...getProviderClientHeaders(),
            ...(idToken ? { Authorization: `Bearer ${idToken}` } : {}),
            ...(fbRefresh ? { 'X-Firebase-Refresh-Token': fbRefresh } : {}),
          },
        });
        if (res.ok) {
          const data = (await res.json()) as ProviderConnectionsStatus;
          writeStoredClientSid(data.clientSessionId);
          setStatus(data);
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Failed to disconnect provider.');
      }
    },
    [authUser],
  );

  return {
    status,
    loadingProvider,
    error,
    setupHint,
    clearMessages: () => {
      setError(null);
      setSetupHint(null);
    },
    refreshStatus,
    connectProvider,
    connectVercelToken,
    disconnect,
  };
}
