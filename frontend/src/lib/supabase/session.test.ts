import assert from "node:assert/strict";
import test from "node:test";
import {
  fetchWithFreshAuth,
  getValidAccessToken,
  isTokenExpiringSoon,
  type SupabaseAuthClientLike,
} from "./session";

test("isTokenExpiringSoon detects expired and near-expiry tokens accurately", () => {
  const nowMs = 1_700_000_000_000;
  const nowSec = Math.floor(nowMs / 1000);

  assert.equal(isTokenExpiringSoon(nowSec - 10, 60, nowMs), true);
  assert.equal(isTokenExpiringSoon(nowSec + 30, 60, nowMs), true);
  assert.equal(isTokenExpiringSoon(nowSec + 300, 60, nowMs), false);
  assert.equal(isTokenExpiringSoon(null, 60, nowMs), false);
});

test("getValidAccessToken refreshes expiring session once even under concurrent calls", async () => {
  let refreshCount = 0;
  const nowSec = Math.floor(Date.now() / 1000);

  const client: SupabaseAuthClientLike = {
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: "stale-token",
            expires_at: nowSec - 15,
          },
        },
      }),
      refreshSession: async () => {
        refreshCount += 1;
        await new Promise((resolve) => setTimeout(resolve, 10));
        return {
          data: {
            session: {
              access_token: "fresh-token",
              expires_at: nowSec + 3600,
            },
          },
        };
      },
    },
  };

  const [t1, t2] = await Promise.all([
    getValidAccessToken(client),
    getValidAccessToken(client),
  ]);

  assert.equal(t1, "fresh-token");
  assert.equal(t2, "fresh-token");
  assert.equal(refreshCount, 1);
});

test("fetchWithFreshAuth retries once with refreshed token after HTTP 401", async () => {
  const sentHeaders: string[] = [];
  const nowSec = Math.floor(Date.now() / 1000);

  const client: SupabaseAuthClientLike = {
    auth: {
      getSession: async () => ({
        data: {
          session: {
            access_token: "cached-token",
            expires_at: nowSec + 600,
          },
        },
      }),
      refreshSession: async () => ({
        data: {
          session: {
            access_token: "rotated-fresh-token",
            expires_at: nowSec + 3600,
          },
        },
      }),
    },
  };

  const fakeFetch: typeof fetch = async (_url, init) => {
    const auth = (init?.headers as Record<string, string>)?.Authorization || "";
    sentHeaders.push(auth);
    if (sentHeaders.length === 1) {
      return new Response(JSON.stringify({ detail: "Invalid or expired user session." }), {
        status: 401,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ room_id: "r1", invite_url: "https://app/join/abc" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };

  const result = await fetchWithFreshAuth(
    client,
    "https://api.example.com/api/video-rooms",
    (token) => ({
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ title: "Lecture" }),
    }),
    fakeFetch
  );

  assert.deepEqual(sentHeaders, [
    "Bearer cached-token",
    "Bearer rotated-fresh-token",
  ]);
  assert.equal(result.accessToken, "rotated-fresh-token");
  assert.equal(result.response?.status, 200);
});
