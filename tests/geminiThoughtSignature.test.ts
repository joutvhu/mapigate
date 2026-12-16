process.env.NODE_ENV = "test";

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { GeminiProvider } from "../src/providers/runtime/gemini/provider.js";
import { OpenAiCompatibleProvider } from "../src/providers/core/base/openAiProvider.js";
import { clearGeminiThoughtSignatures } from "../src/providers/runtime/gemini/thoughtSignature.js";
import { OrderedToolCallBuffer } from "../src/server/proxy/streaming/orderedToolCallBuffer.js";
import { ensureStreamToolCallIds } from "../src/server/proxy/streaming/streamChunkEmitter.js";
import { createStreamToolCallTracker } from "../src/core/adapters/helpers/streamToolCallTracker.js";

const REAL_SIGNATURE = "sig_real_opaque_value";
const OTHER_SIGNATURE = "sig_other_must_not_win";

function geminiContext(body: Record<string, unknown>): any {
  return {
    provider: { id: "gemini" },
    targetModel: "gemini-4-hydrogen",
    clientFormat: "openai",
    body,
  };
}

function replay(id: string, name = "load_resource"): Record<string, unknown> {
  return {
    model: "gemini-4-hydrogen",
    messages: [
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id,
            type: "function",
            function: { name, arguments: "{}" },
          },
        ],
      },
    ],
  };
}

describe("Gemini OpenAI thought signatures", () => {
  const gemini = new GeminiProvider();
  const openai = new OpenAiCompatibleProvider({ id: "openai", name: "OpenAI" });

  beforeEach(() => {
    clearGeminiThoughtSignatures();
  });

  it("echoes extra_content.google.thought_signature and does not overwrite it", () => {
    const ctx = geminiContext({});
    gemini.transformResponseChunk(
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_echo",
                  extra_content: { google: { thought_signature: OTHER_SIGNATURE } },
                  function: { name: "load_resource", arguments: "" },
                },
              ],
            },
          },
        ],
      },
      ctx
    );

    const transformed = gemini.transformRequestBody(
      geminiContext({
        mapigateOriginalRequest: { envelope: { thoughtSignatures: { call_echo: "leak" } } },
        metadata: { "kiro:conversation_id": "conv" },
        store: false,
        messages: [
          {
            role: "assistant",
            tool_calls: [
              {
                id: "call_echo",
                type: "function",
                function: { name: "load_resource", arguments: "{}" },
                extra_content: { google: { thought_signature: REAL_SIGNATURE } },
              },
            ],
          },
        ],
      })
    );

    assert.equal(
      transformed.messages[0].tool_calls[0].extra_content.google.thought_signature,
      REAL_SIGNATURE
    );
    assert.equal(transformed.mapigateOriginalRequest, undefined);
    assert.equal(transformed.metadata, undefined);
    assert.equal(transformed.store, undefined);
  });

  it("replays a captured signature and leaves an unsigned call unsigned", () => {
    const ctx = geminiContext({});
    gemini.transformResponseBody(
      {
        choices: [
          {
            message: {
              tool_calls: [
                {
                  id: "call_captured",
                  type: "function",
                  function: { name: "load_resource", arguments: "{}" },
                  extra_content: { google: { thought_signature: REAL_SIGNATURE } },
                },
              ],
            },
          },
        ],
      },
      ctx
    );

    const transformed = gemini.transformRequestBody(
      geminiContext({
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "call_captured", type: "function", function: { name: "load_resource", arguments: "{}" } },
              { id: "call_unsigned", type: "function", function: { name: "read_file", arguments: "{}" } },
            ],
          },
        ],
      })
    );

    const calls = transformed.messages[0].tool_calls;
    assert.equal(calls[0].extra_content.google.thought_signature, REAL_SIGNATURE);
    assert.equal("extra_content" in calls[1], false);
    assert.equal(calls[1].function.thought_signature, undefined);
    const encoded = JSON.stringify(transformed);
    assert.equal(encoded.includes(REAL_SIGNATURE), true);
    assert.equal(encoded.includes("skip_thought_signature_validator"), false);
    assert.equal(encoded.includes("context_engineering_is_the_way_to_go"), false);

    const other = openai.transformRequestBody({
      provider: { id: "openai" },
      targetModel: "gpt-4.1",
      clientFormat: "openai",
      body: replay("call_unsigned", "read_file"),
    } as any);
    assert.equal("extra_content" in other.messages[0].tool_calls[0], false);
    assert.equal(JSON.stringify(other).includes("extra_content"), false);
  });

  it("does not add extra_content on a non-Gemini OpenAI-compatible body", () => {
    gemini.transformResponseChunk(
      {
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_openai",
                  extra_content: { google: { thought_signature: REAL_SIGNATURE } },
                },
              ],
            },
          },
        ],
      },
      geminiContext({})
    );

    const transformed = openai.transformRequestBody({
      provider: { id: "openai" },
      targetModel: "gpt-4.1",
      clientFormat: "openai",
      body: replay("call_openai"),
    } as any);

    assert.equal("extra_content" in transformed.messages[0].tool_calls[0], false);
    assert.equal(JSON.stringify(transformed).includes("extra_content"), false);
  });

  it("captures streaming signatures from both delta locations and keys them by the client id", () => {
    const ctx = geminiContext({});
    const extraChunk = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_extra",
                extra_content: { google: { thought_signature: "sig_from_extra" } },
                function: { name: "load_resource", arguments: "" },
              },
            ],
          },
        },
      ],
    };
    gemini.transformResponseChunk(extraChunk, ctx);

    const functionChunk = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 1,
                function: { name: "read_file", arguments: "", thought_signature: "sig_from_function" },
              },
            ],
          },
        },
      ],
    };
    gemini.transformResponseChunk(functionChunk, ctx);
    assert.equal(
      functionChunk.choices[0].delta.tool_calls[0].extra_content.google.thought_signature,
      "sig_from_function"
    );

    gemini.transformResponseChunk(
      {
        choices: [
          {
            index: 0,
            delta: {
              tool_calls: [
                {
                  index: 1,
                  id: "call_client_replay",
                  function: { name: "read_file", arguments: "{}" },
                },
              ],
            },
          },
        ],
      },
      ctx
    );

    const transformed = gemini.transformRequestBody(
      geminiContext({
        messages: [
          {
            role: "assistant",
            tool_calls: [
              { id: "call_extra", type: "function", function: { name: "load_resource", arguments: "{}" } },
              { id: "call_client_replay", type: "function", function: { name: "read_file", arguments: "{}" } },
            ],
          },
        ],
      })
    );

    const calls = transformed.messages[0].tool_calls;
    assert.equal(calls[0].extra_content.google.thought_signature, "sig_from_extra");
    assert.equal(calls[1].extra_content.google.thought_signature, "sig_from_function");
    assert.equal(calls[1].function.thought_signature, undefined);
  });

  it("binds a function.thought_signature fragment to the id the stream emits", () => {
    const ctx = geminiContext({});
    const raw = {
      choices: [
        {
          index: 0,
          delta: {
            tool_calls: [
              {
                index: 0,
                function: { name: "load_resource", arguments: "{}", thought_signature: "sig_emitted" },
              },
            ],
          },
          finish_reason: null,
        },
      ],
    };
    gemini.transformResponseChunk(raw, ctx);
    ensureStreamToolCallIds(raw, createStreamToolCallTracker());
    const buffer = new OrderedToolCallBuffer(undefined, undefined, (chunk) =>
      gemini.transformResponseChunk(chunk, ctx)
    );
    buffer.feed(raw);
    const ready = buffer.feed({
      choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
    });
    const sealed = ready.find((chunk) => Array.isArray(chunk?.choices?.[0]?.delta?.tool_calls));
    const emittedId = sealed.choices[0].delta.tool_calls[0].id;
    assert.equal(typeof emittedId, "string");
    assert.notEqual(emittedId, "");

    const transformed = gemini.transformRequestBody(geminiContext(replay(emittedId)));
    assert.equal(
      transformed.messages[0].tool_calls[0].extra_content.google.thought_signature,
      "sig_emitted"
    );
  });
});
