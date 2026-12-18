import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import express from "express";
import { ProviderRepository } from "../src/storage/repositories/providerRepo.js";
import { providerRouter } from "../src/server/routes/apiProviders.js";
import { scanProviderModels } from "../src/core/scanner/modelScanner.js";
import { getAntigravityUserAgent } from "../src/providers/runtime/antigravity/clientBuild.js";
import { executeAntigravity } from "../src/providers/runtime/antigravity/executor.js";
import { AntigravityProvider } from "../src/providers/runtime/antigravity/provider.js";

const profileEnvKeys = [
  "MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE",
  "MAPIGATE_ANTIGRAVITY_CLIENT_VERSION",
  "MAPIGATE_ANTIGRAVITY_CLIENT_CL",
] as const;

describe("Antigravity provider profile headers", () => {
  let server: http.Server;
  let apiUrl: string;
  let originalProvider: ReturnType<typeof ProviderRepository.getProviderById>;
  const originalEnv = new Map<string, string | undefined>();

  before(async () => {
    for (const key of profileEnvKeys) {
      originalEnv.set(key, process.env[key]);
      delete process.env[key];
    }
    originalProvider = ProviderRepository.getProviderById("antigravity");
    ProviderRepository.ensureProviderExists("antigravity");
    const app = express();
    app.use(express.json());
    app.use("/api/providers", providerRouter);
    server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address === "object");
    apiUrl = `http://127.0.0.1:${address.port}/api/providers/antigravity`;
  });

  after(async () => {
    if (server) await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
    if (originalProvider) ProviderRepository.saveProvider(originalProvider);
    else ProviderRepository.deleteProvider("antigravity");
    for (const key of profileEnvKeys) {
      const value = originalEnv.get(key);
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  function saveProfile(profile: string, customHeaders: Record<string, string> = {}) {
    const provider = ProviderRepository.getProviderById("antigravity");
    assert.ok(provider);
    ProviderRepository.saveProvider({ ...provider, clientProfile: profile, customHeaders });
  }

  it("resolves saved default headers and previews another profile without saving", async () => {
    saveProfile("desktop-hub");
    const desktop = getAntigravityUserAgent("desktop-hub");
    const ide = getAntigravityUserAgent("antigravity-ide");
    assert.notEqual(ide, desktop);

    let response = await fetch(apiUrl);
    let body = await response.json() as { clientProfile: string; defaultHeaders: Record<string, string> };
    assert.equal(body.clientProfile, "desktop-hub");
    assert.equal(body.defaultHeaders["User-Agent"], desktop);

    const profiles = (body as typeof body & { clientProfiles: Array<{ value: string; defaultHeaders: Record<string, string> }> }).clientProfiles;
    assert.equal(profiles.find((profile) => profile.value === "antigravity-ide")?.defaultHeaders["User-Agent"], ide);
    assert.equal(ProviderRepository.getProviderById("antigravity")?.clientProfile, "desktop-hub");

    saveProfile("antigravity-ide");
    response = await fetch(apiUrl);
    body = await response.json() as typeof body;
    assert.equal(body.clientProfile, "antigravity-ide");
    assert.equal(body.defaultHeaders["User-Agent"], ide);
    assert.equal(ProviderRepository.getProviderWithDefaults("antigravity")?.customHeaders?.["User-Agent"], ide);
  });

  it("honors the profile environment override for default headers and previews", async () => {
    saveProfile("antigravity-ide");
    process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE = "desktop-hub";
    try {
      const response = await fetch(apiUrl);
      assert.equal(response.status, 200);
      const body = await response.json() as { defaultHeaders: Record<string, string>; clientProfiles: Array<{ value: string; defaultHeaders: Record<string, string> }> };
      const desktop = getAntigravityUserAgent("desktop-hub");
      assert.equal(body.defaultHeaders["User-Agent"], desktop);
      assert.equal(body.clientProfiles.find((profile) => profile.value === "antigravity-ide")?.defaultHeaders["User-Agent"], desktop);
    } finally {
      delete process.env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE;
    }
  });

  it("uses the selected profile for model scanning while retaining explicit overrides", async () => {
    saveProfile("antigravity-ide");
    const originalFetch = globalThis.fetch;
    const userAgents: Array<string | null> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      userAgents.push(new Headers(init?.headers).get("user-agent"));
      return new Response(JSON.stringify({ models: { "gemini-test": { displayName: "Gemini Test" } } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      const options = { providerId: "antigravity", apiKey: "mock-token", providerSpecificData: { projectId: "mock-project" } };
      const result = await scanProviderModels(options);
      assert.equal(result.success, true);
      assert.equal(userAgents.at(-1), getAntigravityUserAgent("antigravity-ide"));

      saveProfile("antigravity-ide", { "user-agent": "custom-agent" });
      await scanProviderModels(options);
      assert.equal(userAgents.at(-1), "custom-agent");

      saveProfile("antigravity-ide", { "user-agent": "" });
      await scanProviderModels(options);
      assert.equal(userAgents.at(-1), null);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("sends the displayed selected profile for generation and respects a custom UA override or disable", async () => {
    const originalFetch = globalThis.fetch;
    const userAgents: Array<string | null> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      userAgents.push(new Headers(init?.headers).get("user-agent"));
      return new Response(JSON.stringify({ response: { candidates: [{ content: { parts: [{ text: "ok" }] }, finishReason: "STOP" }] } }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    try {
      for (const [overrides, expected] of [
        [{}, getAntigravityUserAgent("antigravity-ide")],
        [{ "user-agent": "custom-agent" }, "custom-agent"],
        [{ "user-agent": "" }, null],
      ] as Array<[Record<string, string>, string | null]>) {
        saveProfile("antigravity-ide", overrides);
        const provider = ProviderRepository.getProviderWithDefaults("antigravity");
        assert.ok(provider);
        await executeAntigravity({
          req: { headers: {} },
          res: { setHeader() {}, flushHeaders() {}, write() {}, end() {}, on() {}, status() { return this; }, json() { return this; } },
          body: { messages: [{ role: "user", content: "hi" }], stream: false },
          provider,
          account: { id: "profile-test", name: "profile-test", rawApiKey: "mock-token", providerSpecificData: { projectId: "mock-project" } },
          targetModel: "gemini-3.8-flash",
          clientFormat: "openai",
          requestId: `profile-test-${userAgents.length}`,
          startTime: Date.now(),
        } as any, new AntigravityProvider());
        assert.equal(userAgents.at(-1), expected);
      }
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("uses the selected profile for the project lookup preceding generation", async () => {
    saveProfile("antigravity-ide");
    const originalFetch = globalThis.fetch;
    const userAgents: Array<string | null> = [];
    globalThis.fetch = (async (_url: string | URL | Request, init?: RequestInit) => {
      userAgents.push(new Headers(init?.headers).get("user-agent"));
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const provider = ProviderRepository.getProviderWithDefaults("antigravity");
      await executeAntigravity({
        req: { headers: {} },
        res: { setHeader() {}, flushHeaders() {}, write() {}, end() {}, on() {} },
        body: { messages: [{ role: "user", content: "hi" }], stream: false },
        provider,
        account: { id: "profile-no-project", name: "profile-no-project", rawApiKey: "mock-token" },
        targetModel: "gemini-3.8-flash",
        clientFormat: "openai",
        requestId: "profile-project-lookup",
        startTime: Date.now(),
      } as any, new AntigravityProvider());
      assert.equal(userAgents[0], getAntigravityUserAgent("antigravity-ide"));
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
