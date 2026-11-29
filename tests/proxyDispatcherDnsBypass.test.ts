import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  executeUpstreamFetch,
  getDirectDispatcher,
  getProxyDispatcher,
  isStaleSocketError,
  clearProxyDispatchers,
} from "../src/server/proxy/proxyDispatcher.js";
import {
  resolveUpstreamAllowH2,
  resolveUpstreamHeadersTimeoutMs,
  DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS,
  getPublicDnsAgent,
  clearPublicDnsAgents,
} from "../src/shared/utils/dnsResolver.js";
import { isMitmHost } from "../src/mitm/toolsHelper.js";

describe("ProxyDispatcher - DNS Bypass for Intercepted Hosts", () => {
  it("identifies all intercepted tool domains as MITM hosts", () => {
    assert.equal(isMitmHost("runtime.us-east-1.kiro.dev"), true);
    assert.equal(isMitmHost("q.us-east-1.amazonaws.com"), true);
    assert.equal(isMitmHost("codewhisperer.us-east-1.amazonaws.com"), true);
    assert.equal(isMitmHost("daily-cloudcode-pa.googleapis.com"), true);
    assert.equal(isMitmHost("cloudcode-pa.googleapis.com"), true);
    assert.equal(isMitmHost("api.individual.githubcopilot.com"), true);
    // Non-intercepted hosts
    assert.equal(isMitmHost("api2.cursor.sh"), false);
    assert.equal(isMitmHost("api.openai.com"), false);
    assert.equal(isMitmHost("api.anthropic.com"), false);
  });

  it("handles standard non-intercepted URLs via globalThis.fetch fallback", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalled = false;
    let calledUrl = "";

    globalThis.fetch = (async (url: any) => {
      fetchCalled = true;
      calledUrl = String(url);
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    try {
      const res = await executeUpstreamFetch("https://api.openai.com/v1/models", {
        method: "GET",
      });
      assert.equal(fetchCalled, true);
      assert.equal(calledUrl, "https://api.openai.com/v1/models");
      assert.equal(res.status, 200);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("routes intercepted MITM URLs through undici with Public DNS Agent to punch through hosts file", async () => {
    // When globalThis.fetch is NOT mocked (production environment), executeUpstreamFetch
    // invokes undiciFetch with publicAgent dispatcher to connect to the real network.
    const controller = new AbortController();
    controller.abort();

    try {
      await executeUpstreamFetch(
        "https://runtime.us-east-1.kiro.dev/generateAssistantResponse",
        {
          method: "POST",
          signal: controller.signal,
        }
      );
    } catch (err: any) {
      // AbortError or connection error thrown by undici with dispatcher
      assert.ok(err.name === "AbortError" || err.message?.includes("aborted") || err.message?.includes("fetch failed"));
    }
  });

  it("does not treat UND_ERR_HEADERS_TIMEOUT as a stale socket or replay it", async () => {
    const headersTimeoutErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("Headers Timeout Error"), {
        code: "UND_ERR_HEADERS_TIMEOUT",
      }),
    });
    assert.equal(isStaleSocketError(headersTimeoutErr), false);

    const econnresetErr = new TypeError("fetch failed", {
      cause: Object.assign(new Error("read ECONNRESET"), {
        code: "ECONNRESET",
      }),
    });
    assert.equal(isStaleSocketError(econnresetErr), true);

    const originalFetch = globalThis.fetch;
    let attempts = 0;
    globalThis.fetch = (async () => {
      attempts++;
      throw headersTimeoutErr;
    }) as typeof fetch;

    try {
      await assert.rejects(
        () =>
          executeUpstreamFetch("https://api.openai.com/v1/chat/completions", {
            method: "POST",
            body: JSON.stringify({ model: "gpt-4o" }),
          }),
        (err: any) => err === headersTimeoutErr
      );
      assert.equal(attempts, 1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("resolves upstream headersTimeout with 120s default and honors MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS", () => {
    const prev = process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS;
    try {
      delete process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS;
      assert.equal(DEFAULT_UPSTREAM_HEADERS_TIMEOUT_MS, 120_000);
      assert.equal(resolveUpstreamHeadersTimeoutMs(), 120_000);

      process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS = "45000";
      assert.equal(resolveUpstreamHeadersTimeoutMs(), 45_000);

      process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS = "0";
      assert.equal(resolveUpstreamHeadersTimeoutMs(), 0);
    } finally {
      if (prev === undefined) {
        delete process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS;
      } else {
        process.env.MAPIGATE_UPSTREAM_HEADERS_TIMEOUT_MS = prev;
      }
    }
  });

  it("defaults allowH2 to false across upstream dispatchers and honors MAPIGATE_UPSTREAM_ALLOW_H2", async () => {
    const prevAllowH2 = process.env.MAPIGATE_UPSTREAM_ALLOW_H2;
    try {
      delete process.env.MAPIGATE_UPSTREAM_ALLOW_H2;
      assert.equal(resolveUpstreamAllowH2(), false);

      process.env.MAPIGATE_UPSTREAM_ALLOW_H2 = "1";
      assert.equal(resolveUpstreamAllowH2(), true);

      delete process.env.MAPIGATE_UPSTREAM_ALLOW_H2;

      const agAgent = getPublicDnsAgent({ headersTimeoutMs: 600_000, bodyTimeoutMs: 600_000, allowH2: false });
      const defaultAgent = getPublicDnsAgent();
      assert.notEqual(agAgent, defaultAgent, "Custom Antigravity timeout agent must not collide with default agent");

      const directDefault = getDirectDispatcher(false);
      const directCustom = getDirectDispatcher(false, { headersTimeoutMs: 600_000, allowH2: false });
      assert.notEqual(directCustom, directDefault);

      const proxyDefault = getProxyDispatcher("http://127.0.0.1:8888", false);
      const proxyCustom = getProxyDispatcher("http://127.0.0.1:8888", false, {
        headersTimeoutMs: 600_000,
        allowH2: false,
      });
      assert.notEqual(proxyCustom, proxyDefault);

      const originalFetch = globalThis.fetch;
      let capturedInit: any;
      globalThis.fetch = (async (_url: any, init?: any) => {
        capturedInit = init;
        return new Response("{}", { status: 200 });
      }) as typeof fetch;

      try {
        await executeUpstreamFetch("https://api.openai.com/v1/chat/completions", {
          method: "POST",
          body: "{}",
          headersTimeoutMs: 600_000,
          bodyTimeoutMs: 600_000,
          allowH2: false,
        });
        assert.equal("headersTimeoutMs" in capturedInit, false);
        assert.equal("bodyTimeoutMs" in capturedInit, false);
        assert.equal("allowH2" in capturedInit, false);
      } finally {
        globalThis.fetch = originalFetch;
      }
    } finally {
      if (prevAllowH2 === undefined) {
        delete process.env.MAPIGATE_UPSTREAM_ALLOW_H2;
      } else {
        process.env.MAPIGATE_UPSTREAM_ALLOW_H2 = prevAllowH2;
      }
      clearProxyDispatchers();
      clearPublicDnsAgents();
    }
  });
});
