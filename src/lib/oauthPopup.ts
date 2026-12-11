import { useCallback, useEffect, useRef, useState } from 'react';
import type { User } from 'firebase/auth';
import type {
  OAuthProviderId,
  ProviderConnectionsStatus,
} from '../../shared/types.ts';

export interface ProviderSetupHint {
  provider: OAuthProviderId;
  message: string;
  callbackUrl: string;
  missingEnv: string[];
}

export function isTrustedOAuthOrigin(origin: string): boolean {
  return typeof window !== 'undefined' && origin === window.location.origin;
}

export function useProviderOAuth(authUser: User | null) {
  const [status, setStatus] = useState<ProviderConnectionsStatus | null>(null);
  const [loadingProvider, setLoadingProvider] = useState<OAuthProviderId | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [setupHint, setSetupHint] = useState<ProviderSetupHint | null>(null);

  const popupRef = useRef<Window | null>(null);
  const pollTimerRef = useRef<number | null>(null);

  const stopPolling = useCallback(() => {
    if (pollTimerRef.current !== null) {
      window.clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  const refreshStatus = useCallback(async () => {
    try {
      const idToken = authUser ? await authUser.getIdToken() : null;
      const res = await fetch('/api/oauth/providers/status', {
        credentials: 'include',
        headers: idToken ? { Authorization: `Bearer ${idToken}` } : {},
      });
      if (res.ok) {
        const data = (await res.json()) as ProviderConnectionsStatus;
        setStatus(data);
        return data;
      }
    } catch {
      // Ignore transient status fetch issues
    }
    return null;
  }, [authUser]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  useEffect(() => {
    const handleMessage = (event: MessageEvent) => {
      if (!isTrustedOAuthOrigin(event.origin)) return;
      if (!popupRef.current || event.source !== popupRef.current) return;

      const data = event.data as {
        type?: string;
        provider?: OAuthProviderId;
        error?: string;
      } | null;

      if (data?.type === 'OAUTH_AUTH_SUCCESS') {
        stopPolling();
        popupRef.current = null;
        setLoadingProvider(null);
        setError(null);
        setSetupHint(null);
        void refreshStatus();
      } else if (data?.type === 'OAUTH_AUTH_ERROR') {
        stopPolling();
        popupRef.current = null;
        setLoadingProvider(null);
        setError(data.error || 'OAuth authorization failed.');
      }
    };

    window.addEventListener('message', handleMessage);
    return () => {
      window.removeEventListener('message', handleMessage);
      stopPolling();
    };
  }, [refreshStatus, stopPolling]);

  const connectProvider = useCallback(
    async (provider: OAuthProviderId): Promise<boolean> => {
      setError(null);
      setSetupHint(null);
      setLoadingProvider(provider);

      const popup = window.open(
        'about:blank',
        `cortex_${provider}_oauth`,
        'width=620,height=720,menubar=no,toolbar=no,status=no',
      );

      if (!popup) {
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
        const res = await fetch(`/api/oauth/providers/${provider}/url`, {
          credentials: 'include',
          headers: idToken ? { Authorization: `Bearer ${idToken}` } : {},
        });
        const data = (await res.json()) as {
          url?: string;
          error?: string;
          callbackUrl?: string;
          missingEnv?: string[];
        };

        if (!res.ok || !data.url) {
          popup.close();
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

          const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            window.removeEventListener('message', onPopupDone);
            resolve(ok);
          };

          const onPopupDone = (ev: MessageEvent) => {
            if (!isTrustedOAuthOrigin(ev.origin)) return;
            if (ev.source !== popup) return;
            const payload = ev.data as { type?: string } | null;
            if (payload?.type === 'OAUTH_AUTH_SUCCESS') {
              finish(true);
            } else if (payload?.type === 'OAUTH_AUTH_ERROR') {
              finish(false);
            }
          };

          window.addEventListener('message', onPopupDone);

          pollTimerRef.current = window.setInterval(async () => {
            if (!popup.closed) return;
            stopPolling();
            popupRef.current = null;
            setLoadingProvider(null);
            const updated = await refreshStatus();
            const isNowConnected = Boolean(
              provider === 'github' ? updated?.github.connected : updated?.vercel.connected,
            );
            finish(isNowConnected);
          }, 500);
        });
      } catch (err) {
        try {
          popup.close();
        } catch {
          // Ignore close failures
        }
        setLoadingProvider(null);
        setError(err instanceof Error ? err.message : 'OAuth connection error.');
        return false;
      }
    },
    [authUser, refreshStatus, stopPolling],
  );

  const disconnect = useCallback(
    async (provider: OAuthProviderId) => {
      setError(null);
      try {
        const idToken = authUser ? await authUser.getIdToken() : null;
        const res = await fetch(`/api/oauth/providers/${provider}/disconnect`, {
          method: 'POST',
          credentials: 'include',
          headers: idToken ? { Authorization: `Bearer ${idToken}` } : {},
        });
        if (res.ok) {
          const data = (await res.json()) as ProviderConnectionsStatus;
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
    disconnect,
  };
}
