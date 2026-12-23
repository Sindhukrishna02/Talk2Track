export type SupabaseSessionLike = {
  access_token?: string | null;
  expires_at?: number | null;
};

export type SupabaseAuthClientLike = {
  auth: {
    getSession: () => Promise<{
      data: { session: SupabaseSessionLike | null };
      error?: unknown;
    }>;
    refreshSession: () => Promise<{
      data: { session: SupabaseSessionLike | null };
      error?: unknown;
    }>;
  };
};

const refreshLocks = new WeakMap<object, Promise<SupabaseSessionLike | null>>();

export function isTokenExpiringSoon(
  expiresAtSeconds?: number | null,
  minValiditySeconds = 60,
  nowMs = Date.now()
): boolean {
  if (typeof expiresAtSeconds !== "number" || !Number.isFinite(expiresAtSeconds) || expiresAtSeconds <= 0) {
    return false;
  }
  return expiresAtSeconds * 1000 <= nowMs + minValiditySeconds * 1000;
}

async function runLockedRefresh(
  client: SupabaseAuthClientLike
): Promise<SupabaseSessionLike | null> {
  const existing = refreshLocks.get(client);
  if (existing) {
    return existing;
  }

  const refreshPromise = (async () => {
    try {
      const { data, error } = await client.auth.refreshSession();
      if (error || !data?.session?.access_token) {
        return null;
      }
      return data.session;
    } catch {
      return null;
    } finally {
      refreshLocks.delete(client);
    }
  })();

  refreshLocks.set(client, refreshPromise);
  return refreshPromise;
}

export async function getValidAccessToken(
  client: SupabaseAuthClientLike,
  options?: {
    forceRefresh?: boolean;
    minValiditySeconds?: number;
    nowMs?: number;
  }
): Promise<string | null> {
  const forceRefresh = Boolean(options?.forceRefresh);
  const minValiditySeconds = options?.minValiditySeconds ?? 60;
  const nowMs = options?.nowMs ?? Date.now();

  if (forceRefresh) {
    const refreshed = await runLockedRefresh(client);
    return refreshed?.access_token || null;
  }

  let currentSession: SupabaseSessionLike | null = null;
  try {
    const { data, error } = await client.auth.getSession();
    if (!error) {
      currentSession = data?.session ?? null;
    }
  } catch {
    currentSession = null;
  }

  const token = currentSession?.access_token || null;
  if (token && !isTokenExpiringSoon(currentSession?.expires_at, minValiditySeconds, nowMs)) {
    return token;
  }

  const refreshed = await runLockedRefresh(client);
  if (refreshed?.access_token) {
    return refreshed.access_token;
  }

  // If still strictly before actual expiry and refresh failed transiently, allow existing token.
  if (
    token &&
    typeof currentSession?.expires_at === "number" &&
    currentSession.expires_at * 1000 > nowMs
  ) {
    return token;
  }

  return null;
}

export async function fetchWithFreshAuth(
  client: SupabaseAuthClientLike,
  url: string,
  initFactory: (accessToken: string) => RequestInit,
  fetchFn: typeof fetch = fetch
): Promise<{ response: Response | null; accessToken: string | null }> {
  const initialToken = await getValidAccessToken(client);
  if (!initialToken) {
    return { response: null, accessToken: null };
  }

  const firstResp = await fetchFn(url, initFactory(initialToken));
  if (firstResp.status !== 401) {
    return { response: firstResp, accessToken: initialToken };
  }

  const refreshedToken = await getValidAccessToken(client, { forceRefresh: true });
  if (!refreshedToken) {
    return { response: firstResp, accessToken: initialToken };
  }

  const retryResp = await fetchFn(url, initFactory(refreshedToken));
  return { response: retryResp, accessToken: refreshedToken };
}
