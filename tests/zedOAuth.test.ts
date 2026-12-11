process.env.NODE_ENV = "test";

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import {
  zedOAuthHandler,
  parseZedCallbackPayload,
  decryptZedAccessToken,
  decodeZedPrivateKeyVerifier,
} from "../src/providers/runtime/zed/routes.js";

test("Zed OAuth Handler - authorize generates valid RSA keypair and native app url", async () => {
  const res = await zedOAuthHandler.authorize?.({
    provider: "zed",
    redirectUri: "http://localhost:20128/callback",
    appPort: "20128",
  });

  assert.ok(res);
  assert.ok(res.authUrl.includes("https://zed.dev/native_app_signin"));
  assert.ok(res.authUrl.includes("native_app_port=20128"));
  assert.ok(res.authUrl.includes("native_app_public_key="));
  assert.ok(res.codeVerifier);
  assert.ok(res.state);
});

test("Zed OAuth Handler - parseZedCallbackPayload parses root redirect URL", () => {
  const url = "http://127.0.0.1:20128/?user_id=usr_456&access_token=enc_tok_789";
  const parsed = parseZedCallbackPayload(url);
  assert.equal(parsed.userId, "usr_456");
  assert.equal(parsed.encryptedAccessToken, "enc_tok_789");
});

test("Zed OAuth Handler - RSA encryption and decryption round-trip", () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });

  const rawSecret = "zed_secret_token_abcdef123456";
  const encryptedBuf = crypto.publicEncrypt(
    { key: crypto.createPublicKey({ key: publicKey, format: "der", type: "pkcs1" }), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(rawSecret, "utf8")
  );
  const encryptedB64 = encryptedBuf.toString("base64url");

  const verifier = `zed-rsa-pkcs1:${Buffer.from(privateKey).toString("base64url")}`;
  const decrypted = decryptZedAccessToken(encryptedB64, verifier);
  assert.equal(decrypted, rawSecret);
});

test("Zed OAuth Handler - exchange decrypts and adds account", async () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "pkcs1", format: "der" },
    privateKeyEncoding: { type: "pkcs1", format: "pem" },
  });

  const rawSecret = "zed_live_access_token_123";
  const encryptedBuf = crypto.publicEncrypt(
    { key: crypto.createPublicKey({ key: publicKey, format: "der", type: "pkcs1" }), padding: crypto.constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" },
    Buffer.from(rawSecret, "utf8")
  );
  const encryptedB64 = encryptedBuf.toString("base64url");
  const verifier = `zed-rsa-pkcs1:${Buffer.from(privateKey).toString("base64url")}`;

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        return new Response(
          JSON.stringify({
            name: "Zed Tester",
            email: "tester@zed.dev",
            organizations: [{ id: "org_1", is_personal: true }],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const callbackUrl = `http://127.0.0.1:20128/?user_id=12345&access_token=${encryptedB64}`;
    const result = await zedOAuthHandler.exchange?.({
      provider: "zed",
      code: callbackUrl,
      codeVerifier: verifier,
      redirectUri: "http://localhost:20128/callback",
    });

    assert.ok(result);
    assert.equal(result.success, true);
    assert.ok(result.account?.id);
    assert.equal(result.account?.name, "Zed Tester");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("ZedProvider - probeModels verifies credentials via /client/users/me", async () => {
  const { ZedProvider } = await import("../src/providers/runtime/zed/provider.js");
  const provider = new ZedProvider();

  // 1. Missing token
  const noToken = await provider.probeModels({} as any);
  assert.equal(noToken?.success, false);
  assert.ok(noToken?.error?.includes("required"));

  // 2. Valid token mock
  const origFetch = globalThis.fetch;
  let sentAuthHeader = "";
  try {
    globalThis.fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        sentAuthHeader = init?.headers?.Authorization || "";
        return new Response(
          JSON.stringify({ name: "Active Zed User", email: "user@zed.dev" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await provider.probeModels({
      apiKey: "decrypted_token_xyz",
      providerSpecificData: {
        userId: "user_789",
        systemId: "sys_123",
      },
    } as any);

    assert.equal(res?.success, true);
    assert.equal(sentAuthHeader, "user_789 decrypted_token_xyz");
    assert.ok((res?.count || 0) > 0);
    assert.ok(res?.models?.some((m) => m.id === "gpt-6-luna"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("ZedProvider - probeModels filters models by plan (Pro Trial -> gpt-6-luna only)", async () => {
  const { ZedProvider } = await import("../src/providers/runtime/zed/provider.js");
  const provider = new ZedProvider();

  const origFetch = globalThis.fetch;
  let sentAuthHeader = "";
  try {
    globalThis.fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        sentAuthHeader = init?.headers?.Authorization || "";
        return new Response(
          JSON.stringify({
            name: "Active Zed User",
            email: "user@zed.dev",
            plan: { plan_v3: "zed_pro_trial" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await provider.probeModels({
      apiKey: "decrypted_token_xyz",
      providerSpecificData: {
        userId: "user_789",
        systemId: "sys_123",
      },
    } as any);

    assert.equal(res?.success, true);
    assert.equal(sentAuthHeader, "user_789 decrypted_token_xyz");
    assert.equal(res?.count, 1);
    assert.equal(res?.models?.[0]?.id, "gpt-6-luna");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("ZedProvider - probeModels fetches dynamic models from /models via LLM token", async () => {
  const { ZedProvider } = await import("../src/providers/runtime/zed/provider.js");
  const provider = new ZedProvider();

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        return new Response(
          JSON.stringify({
            name: "Active Zed User",
            email: "user@zed.dev",
            plan: { plan_v3: "zed_pro" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/client/llm_tokens")) {
        return new Response(
          JSON.stringify({ token: "dynamic_jwt_token_123" }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.endsWith("/models")) {
        return new Response(
          JSON.stringify({
            models: [
              {
                id: "gpt-6-luna",
                display_name: "GPT-6 Luna",
                provider: "open_ai",
                max_token_count: 400000,
              },
              {
                id: "claude-sonnet-5.5",
                display_name: "Claude Sonnet 5.5",
                provider: "anthropic",
                max_token_count: 1000000,
              },
            ],
            default_model: "gpt-6-luna",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await provider.probeModels({
      apiKey: "decrypted_token_xyz",
      providerSpecificData: {
        userId: "user_789",
        systemId: "sys_123",
      },
    } as any);

    assert.equal(res?.success, true);
    assert.equal(res?.count, 2);
    assert.equal(res?.models?.[0]?.id, "gpt-6-luna");
    assert.equal(res?.models?.[0]?.name, "GPT-6 Luna");
    assert.equal(res?.models?.[0]?.contextLength, 400000);
    assert.equal(res?.models?.[1]?.id, "claude-sonnet-5.5");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("Zed quota - getZedUsage resolves organization-specific plan and quotas", async () => {
  const { getZedUsage } = await import("../src/providers/runtime/zed/quota.js");

  const origFetch = globalThis.fetch;
  try {
    globalThis.fetch = async (input: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        return new Response(
          JSON.stringify({
            organizations: [
              { id: "org_personal", name: "Personal Org", is_personal: true },
              { id: "org_work", name: "Acme Corp", is_personal: false },
            ],
            plans_by_organization: {
              org_personal: "zed_pro_trial",
              org_work: "zed_business",
            },
            plan: {
              plan_v3: "zed_pro_trial",
              subscription_period: { ended_at: "2026-11-28T11:14:57.000Z" },
            },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/billing/usage")) {
        return new Response(
          JSON.stringify({
            token_spend: {
              spend_in_cents: 150,
              limit_in_cents: 500,
            },
            edit_predictions: { used: 12, limit: "unlimited" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    // Test 1: resolving personal org with Token Spend
    const usagePersonal = await getZedUsage("test_token", {
      userId: "123",
      organizationId: "org_personal",
    });
    assert.equal(usagePersonal.plan, "Zed Pro Trial (Personal Org)");
    assert.equal(usagePersonal.quotas?.["Token Spend"]?.used, 1.5);
    assert.equal(usagePersonal.quotas?.["Token Spend"]?.total, 5);
    assert.equal(usagePersonal.quotas?.["Token Spend"]?.unit, "USD");
    assert.equal(usagePersonal.quotas?.["Edit Predictions"], undefined);

    // Test 2: resolving work org (different plan: business)
    const usageWork = await getZedUsage("test_token", {
      userId: "123",
      organizationId: "org_work",
    });
    assert.equal(usageWork.plan, "Zed Business (Acme Corp)");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("ZedProvider - probeModels returns clear subscription error for zed_free / HTTP 402", async () => {
  const { ZedProvider } = await import("../src/providers/runtime/zed/provider.js");
  const provider = new ZedProvider();

  const origFetch = globalThis.fetch;
  let sentOrgId = "";
  try {
    globalThis.fetch = async (input: any, init?: any) => {
      const url = String(input);
      if (url.includes("/client/users/me")) {
        return new Response(
          JSON.stringify({
            user: { id: 123, name: "Free User" },
            organizations: [{ id: "org_free", name: "Personal", is_personal: true }],
            default_organization_id: "org_free",
            plans_by_organization: { org_free: "zed_free" },
            plan: { plan_v3: "zed_free" },
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }
      if (url.includes("/client/llm_tokens")) {
        const body = JSON.parse(String(init?.body || "{}"));
        sentOrgId = body.organization_id || "";
        return new Response(
          JSON.stringify({ message: "User does not have an active subscription." }),
          { status: 402, headers: { "Content-Type": "application/json" } }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const res = await provider.probeModels({
      apiKey: '{"version":2,"id":"client_token_1","token":"secret"}',
      providerSpecificData: {
        userId: "123",
      },
    } as any);

    assert.equal(sentOrgId, "org_free");
    assert.equal(res?.success, false);
    assert.equal(res?.authError, undefined);
    assert.ok(res?.error?.includes("Zed Free"));
    assert.ok(res?.error?.includes("User does not have an active subscription."));
  } finally {
    globalThis.fetch = origFetch;
  }
});




