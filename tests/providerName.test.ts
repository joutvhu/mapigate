import test from "node:test";
import assert from "node:assert/strict";
import {
  extractDomainFromUrl,
  resolveCustomProviderName,
} from "../src/shared/utils/providerName.js";

test("extractDomainFromUrl extracts host and non-default ports cleanly", () => {
  assert.equal(extractDomainFromUrl("https://api.deepseek.com/v1"), "api.deepseek.com");
  assert.equal(extractDomainFromUrl("https://www.openrouter.ai/api/v1"), "openrouter.ai");
  assert.equal(extractDomainFromUrl("https://api.openai.com:443/v1"), "api.openai.com");
  assert.equal(extractDomainFromUrl("http://localhost:11434/v1"), "localhost:11434");
  assert.equal(extractDomainFromUrl("http://127.0.0.1:8080/v1"), "127.0.0.1:8080");
  assert.equal(extractDomainFromUrl("https://proxy.internal:8443/anthropic"), "proxy.internal:8443");
  assert.equal(extractDomainFromUrl("api.groq.com/openai/v1"), "api.groq.com");
  assert.equal(extractDomainFromUrl("localhost:11434/v1"), "localhost:11434");
  assert.equal(extractDomainFromUrl("http://[::1]:8080/v1"), "[::1]:8080");
});

test("extractDomainFromUrl rejects invalid or empty URLs", () => {
  assert.equal(extractDomainFromUrl(""), "");
  assert.equal(extractDomainFromUrl("   "), "");
  assert.equal(extractDomainFromUrl(null), "");
  assert.equal(extractDomainFromUrl("https://"), "");
  assert.equal(extractDomainFromUrl("not a url"), "");
  assert.equal(extractDomainFromUrl("ftp://example.com/v1"), "");
  assert.equal(extractDomainFromUrl("invalidhost"), "");
});

test("resolveCustomProviderName prefers explicit name, then URL domain, then fallback", () => {
  assert.equal(
    resolveCustomProviderName("  Work LiteLLM  ", "https://litellm.example.com/v1", "Custom OpenAI"),
    "Work LiteLLM"
  );
  assert.equal(
    resolveCustomProviderName("", "https://api.deepseek.com/v1", "Custom OpenAI"),
    "api.deepseek.com"
  );
  assert.equal(
    resolveCustomProviderName("   ", "http://localhost:11434/v1", "Custom OpenAI"),
    "localhost:11434"
  );
  assert.equal(
    resolveCustomProviderName("", "", "Custom Anthropic"),
    "Custom Anthropic"
  );
});
