import { describe, it } from "node:test";
import assert from "node:assert/strict";
import zlib from "node:zlib";
import { isModelDiscoveryRequest } from "../src/mitm/toolsHelper.js";
import {
  augmentKiroModelsPayload,
  sortKiroModels,
  decompressBuffer,
} from "../src/mitm/handlers/kiro/modelInjector.js";
import {
  augmentCopilotModelsPayload,
  guessCopilotVendor,
} from "../src/mitm/handlers/copilot/modelInjector.js";
import {
  augmentAntigravityModelsPayload,
} from "../src/mitm/handlers/antigravity/modelInjector.js";
import { KiroMitmHandler } from "../src/mitm/handlers/kiro/handler.js";
import { CopilotMitmHandler } from "../src/mitm/handlers/copilot/handler.js";
import { AntigravityMitmHandler } from "../src/mitm/handlers/antigravity/handler.js";
import { MitmRepository } from "../src/storage/repositories/mitmRepo.js";
import { getDatabase } from "../src/storage/database.js";

describe("MITM Model Augmentation & Discovery Interception", () => {
  describe("Model Discovery Request Predicate", () => {
    it("identifies GET /ListAvailableModels requests", () => {
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "/List-Available-Models?origin=AI_EDITOR" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "/list-available-models" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "/ListAvailableModels?origin=AI_EDITOR" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "/listAvailableModels" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "https://management.us-east-1.kiro.dev/List-Available-Models?origin=AI_EDITOR" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "https://q.us-east-1.amazonaws.com/ListAvailableModels?origin=AI_EDITOR" }),
        true
      );
    });

    it("identifies POST requests with x-amz-target ListAvailableModels", () => {
      assert.equal(
        isModelDiscoveryRequest("kiro", {
          url: "/",
          headers: { "x-amz-target": "AmazonCodeWhispererService.ListAvailableModels" },
        }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("kiro", {
          url: "",
          headers: { "x-amz-target": ["AmazonCodeWhispererService.ListAvailableModels"] },
        }),
        true
      );
    });

    it("returns false for standard chat requests and unknown tools", () => {
      assert.equal(
        isModelDiscoveryRequest("kiro", { url: "/generateAssistantResponse", headers: { "x-amz-target": "AmazonCodeWhispererService.GenerateAssistantResponse" } }),
        false
      );
      assert.equal(
        isModelDiscoveryRequest("copilot", { url: "/models" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("copilot", { url: "/models?client-id=vscode" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("copilot", { url: "/chat/completions" }),
        false
      );
      assert.equal(
        isModelDiscoveryRequest("antigravity", { url: "/v1internal:fetchAvailableModels" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("antigravity", { url: "https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels" }),
        true
      );
      assert.equal(
        isModelDiscoveryRequest("antigravity", { url: "/v1internal:streamGenerateContent" }),
        false
      );
      assert.equal(
        isModelDiscoveryRequest("cursor", { url: "/ListAvailableModels" }),
        false
      );
    });
  });

  describe("Kiro Model Payload Augmentation", () => {
    it("augments genuine account models with catalog models without duplicates", () => {
      const genuineUpstream = {
        models: [
          {
            modelId: "claude-haiku-4.5",
            modelName: "Claude 3.5 Haiku",
            status: "ACTIVE",
            origin: "AI_EDITOR",
            capabilities: { chat: true, codeGeneration: true },
          },
        ],
      };

      const augmented = augmentKiroModelsPayload(genuineUpstream);
      assert.ok(Array.isArray(augmented.models), "Must have models array");
      assert.ok(augmented.models.length > 5, "Must have added catalog models");

      // Check genuine model is preserved
      const haiku = augmented.models.find((m: any) => m.modelId === "claude-haiku-4.5");
      assert.ok(haiku, "claude-haiku-4.5 must be present");
      assert.equal(haiku.modelName, "Claude 3.5 Haiku", "Original name should be preserved");

      // Verify no duplicate IDs
      const ids = augmented.models.map((m: any) => m.modelId.toLowerCase());
      const uniqueIds = new Set(ids);
      assert.equal(ids.length, uniqueIds.size, "No duplicate model IDs allowed");

      // Check injected models are ACTIVE and capable
      const sonnet = augmented.models.find((m: any) => m.modelId === "claude-sonnet-4.5");
      assert.ok(sonnet, "claude-sonnet-4.5 must be injected");
      assert.equal(sonnet.status, "ACTIVE");
      assert.equal(sonnet.origin, "AI_EDITOR");
      assert.equal(sonnet.capabilities.chat, true);

      const deepseek = augmented.models.find((m: any) => m.modelId === "deepseek-3.2");
      assert.ok(deepseek, "deepseek-3.2 must be injected");
      assert.equal(deepseek.status, "ACTIVE");
    });

    it("handles modelSummaries payload shape", () => {
      const summaryPayload = {
        modelSummaries: [
          {
            modelId: "auto",
            modelName: "Auto",
            status: "ACTIVE",
          },
        ],
      };

      const augmented = augmentKiroModelsPayload(summaryPayload);
      assert.ok(augmented.modelSummaries.length > 5);
      const opus = augmented.modelSummaries.find((m: any) => m.modelId === "claude-opus-5");
      assert.ok(opus, "claude-opus-5 must be injected into modelSummaries");
    });

    it("fails-open on exceptions or non-object payloads", () => {
      const exceptionPayload = {
        __type: "ValidationException",
        message: "Invalid token or origin parameter",
      };
      const res = augmentKiroModelsPayload(exceptionPayload);
      assert.equal(res.__type, "ValidationException");
      assert.equal(res.models, undefined);

      assert.equal(augmentKiroModelsPayload(null), null);
      assert.equal(augmentKiroModelsPayload("bad payload"), "bad payload");
    });

    it("includes custom candidates when provided", () => {
      const payload = { models: [] };
      const augmented = augmentKiroModelsPayload(payload, [
        { id: "custom-special-model", name: "Custom Special Model" },
      ]);
      const found = augmented.models.find((m: any) => m.modelId === "custom-special-model");
      assert.ok(found, "Custom candidate must be present in augmented models");
      assert.equal(found.modelName, "Custom Special Model");
      assert.equal(found.status, "ACTIVE");
    });

    it("sorts all models alphabetically with auto/default placed at the top (including genuine models)", () => {
      const genuineUpstream = {
        models: [
          { modelId: "qwen3-coder-next", modelName: "Qwen3 Coder Next", status: "ACTIVE" },
          { modelId: "minimax-m2.5", modelName: "MiniMax M2.5", status: "ACTIVE" },
          { modelId: "auto", modelName: "Auto", status: "ACTIVE" },
          { modelId: "glm-5", modelName: "GLM 5", status: "ACTIVE" },
          { modelId: "deepseek-3.2", modelName: "DeepSeek V3.2", status: "ACTIVE" },
        ],
      };

      const augmented = augmentKiroModelsPayload(genuineUpstream);
      assert.ok(Array.isArray(augmented.models), "Must return models array");

      // Auto must be at the very top (index 0)
      assert.equal(augmented.models[0].modelId, "auto");
      assert.equal(augmented.models[0].modelName, "Auto");

      // Verify defaultModel is auto
      assert.equal(augmented.defaultModel?.modelId, "auto");

      // The rest of the models must be in strict alphabetical order by display name
      const remainingNames = augmented.models.slice(1).map((m: any) => m.modelName || m.modelId);
      for (let i = 0; i < remainingNames.length - 1; i++) {
        const comp = remainingNames[i].localeCompare(remainingNames[i + 1], undefined, {
          sensitivity: "base",
          numeric: true,
        });
        assert.ok(
          comp <= 0,
          `Expected '${remainingNames[i]}' <= '${remainingNames[i + 1]}' at index ${i}`
        );
      }

      // Check specific ordering: Claude models appear before DeepSeek, DeepSeek before GLM, GLM before MiniMax, MiniMax before Qwen
      const claudeIdx = augmented.models.findIndex((m: any) => m.modelName.includes("Claude"));
      const deepseekIdx = augmented.models.findIndex((m: any) => m.modelId === "deepseek-3.2");
      const glmIdx = augmented.models.findIndex((m: any) => m.modelId === "glm-5");
      const minimaxIdx = augmented.models.findIndex((m: any) => m.modelId === "minimax-m2.5");
      const qwenIdx = augmented.models.findIndex((m: any) => m.modelId === "qwen3-coder-next");

      assert.ok(claudeIdx > 0 && claudeIdx < deepseekIdx, "Claude should precede DeepSeek");
      assert.ok(deepseekIdx < glmIdx, "DeepSeek should precede GLM");
      assert.ok(glmIdx < minimaxIdx, "GLM should precede MiniMax");
      assert.ok(minimaxIdx < qwenIdx, "MiniMax should precede Qwen");
    });

    it("sortKiroModels handles auto variants and explicit default models", () => {
      const list = [
        { modelId: "zeta", modelName: "Zeta Model" },
        { modelId: "beta", modelName: "Beta Model", isDefault: true },
        { modelId: "alpha", modelName: "Alpha Model" },
        { modelId: "auto", modelName: "Auto" },
        { modelId: "auto-preview", modelName: "Auto (Preview)" },
      ];

      sortKiroModels(list);

      // Rank order: Auto (0) -> Auto (Preview) (1) -> Beta (isDefault: 2) -> Alpha (3) -> Zeta (3)
      assert.equal(list[0].modelId, "auto");
      assert.equal(list[1].modelId, "auto-preview");
      assert.equal(list[2].modelId, "beta");
      assert.equal(list[3].modelId, "alpha");
      assert.equal(list[4].modelId, "zeta");
    });
  });

  describe("Decompression Helper", () => {
    it("decompresses gzip buffers correctly", () => {
      const text = JSON.stringify({ models: [{ modelId: "test-model" }] });
      const gzipped = zlib.gzipSync(Buffer.from(text, "utf-8"));
      const decompressed = decompressBuffer(gzipped, "gzip");
      assert.equal(decompressed.toString("utf-8"), text);
    });

    it("passes uncompressed buffer through untouched", () => {
      const text = "plain uncompressed text";
      const buf = Buffer.from(text, "utf-8");
      const out = decompressBuffer(buf);
      assert.equal(out.toString("utf-8"), text);
    });
  });

  describe("Repository Toggle & Handler Routing", () => {
    it("persists and reads augment models status per tool", () => {
      // Ensure database is initialized
      getDatabase();

      // Default state
      MitmRepository.setToolAugmentModels("kiro", false);
      assert.equal(MitmRepository.getToolAugmentModels("kiro"), false);

      // Toggle ON
      MitmRepository.setToolAugmentModels("kiro", true);
      assert.equal(MitmRepository.getToolAugmentModels("kiro"), true);

      // getAllToolAugmentModels contains kiro
      const all = MitmRepository.getAllToolAugmentModels();
      assert.equal(all.kiro, true);

      // Toggle OFF
      MitmRepository.setToolAugmentModels("kiro", false);
      assert.equal(MitmRepository.getToolAugmentModels("kiro"), false);
    });

    it("routes to interceptKiroModels when isModelDiscovery is set on context", async () => {
      const handler = new KiroMitmHandler();
      let interceptedDiscovery = false;

      const mockReq = { url: "/ListAvailableModels", headers: {} } as any;
      const mockRes = {
        writeHead: () => mockRes,
        end: () => mockRes,
      } as any;
      const mockPassthrough = async () => {
        interceptedDiscovery = true;
      };

      // Since interceptKiroModels falls back to passthrough when fetchUpstreamDirect fails in test env,
      // calling handle with isModelDiscovery=true should trigger model discovery path
      await handler.handle({
        req: mockReq,
        res: mockRes,
        bodyBuffer: Buffer.from(""),
        isModelDiscovery: true,
        passthrough: mockPassthrough,
      });

      assert.equal(interceptedDiscovery, true, "Must have executed model discovery path");
    });

    it("routes CopilotMitmHandler to interceptCopilotModels when isModelDiscovery is set", async () => {
      const handler = new CopilotMitmHandler();
      let interceptedDiscovery = false;

      const mockReq = { url: "/models", headers: {} } as any;
      const mockRes = {
        writeHead: () => mockRes,
        end: () => mockRes,
      } as any;
      const mockPassthrough = async () => {
        interceptedDiscovery = true;
      };

      await handler.handle({
        req: mockReq,
        res: mockRes,
        bodyBuffer: Buffer.from(""),
        isModelDiscovery: true,
        passthrough: mockPassthrough,
      });

      assert.equal(interceptedDiscovery, true, "Must have executed Copilot model discovery path");
    });

    it("routes AntigravityMitmHandler to interceptAntigravityModels when isModelDiscovery is set", async () => {
      const handler = new AntigravityMitmHandler();
      let interceptedDiscovery = false;

      const mockReq = { url: "/v1internal:fetchAvailableModels", headers: {} } as any;
      const mockRes = {
        writeHead: () => mockRes,
        end: () => mockRes,
      } as any;
      const mockPassthrough = async () => {
        interceptedDiscovery = true;
      };

      await handler.handle({
        req: mockReq,
        res: mockRes,
        bodyBuffer: Buffer.from("{}"),
        isModelDiscovery: true,
        passthrough: mockPassthrough,
      });

      assert.equal(interceptedDiscovery, true, "Must have executed Antigravity model discovery path");
    });
  });

  describe("Copilot Model Payload Augmentation", () => {
    it("augments Copilot models payload with catalog without duplicates", () => {
      const genuineUpstream = {
        data: [
          {
            id: "gpt-4o",
            name: "GPT-4o",
            version: "gpt-4o-2024-05-13",
            vendor: "openai",
            model_picker_enabled: true,
            capabilities: {
              family: "gpt-4o",
              type: "chat",
              limits: { max_prompt_tokens: 128000, max_output_tokens: 4096 },
            },
          },
          {
            id: "gpt-4o-2024-08-06",
            name: "GPT-4o",
            version: "gpt-4o-2024-08-06",
            vendor: "openai",
            model_picker_enabled: false,
            capabilities: {
              family: "gpt-4o",
              type: "chat",
              limits: { max_prompt_tokens: 128000, max_output_tokens: 4096 },
            },
          },
          {
            id: "text-embedding-3-small",
            name: "Embedding V3 small",
            capabilities: {
              type: "embeddings",
            },
          },
        ],
      };

      const augmented = augmentCopilotModelsPayload(genuineUpstream);
      assert.ok(Array.isArray(augmented.data), "Must have data array");
      assert.ok(augmented.data.length > 5, "Must have added catalog models");

      // Verify embedding model has model_picker_enabled = false
      const embedding = augmented.data.find((m: any) => m.id === "text-embedding-3-small");
      assert.ok(embedding);
      assert.equal(embedding.model_picker_enabled, false, "Embedding models must NOT be enabled in chat picker");

      // Verify gpt-4o snapshot deduplication: first enabled, second disabled
      const gpt4oList = augmented.data.filter((m: any) => m.name === "GPT-4o");
      const enabledGpt4o = gpt4oList.filter((m: any) => m.model_picker_enabled);
      assert.equal(enabledGpt4o.length, 1, "Only one GPT-4o should be enabled in the picker");

      // Verify gpt-4o preserved
      const gpt4o = augmented.data.find((m: any) => m.id === "gpt-4o");
      assert.ok(gpt4o);
      assert.equal(gpt4o.vendor, "openai");

      // Verify claude and gemini injected
      const claudeSonnet = augmented.data.find((m: any) => m.id === "claude-sonnet-4.6");
      assert.ok(claudeSonnet, "claude-sonnet-4.6 must be present");
      assert.equal(claudeSonnet.vendor, "anthropic");
      assert.equal(claudeSonnet.model_picker_enabled, true);
      assert.equal(claudeSonnet.billing?.is_premium, false);
      assert.equal(claudeSonnet.policy?.state, "enabled");

      const gemini = augmented.data.find((m: any) => m.id === "gemini-3.7-flash");
      assert.ok(gemini, "gemini-3.7-flash must be present");
      assert.equal(gemini.vendor, "google");

      // No duplicate ids
      const ids = augmented.data.map((m: any) => m.id.toLowerCase());
      const uniqueIds = new Set(ids);
      assert.equal(ids.length, uniqueIds.size);
    });

    it("guesses vendors correctly", () => {
      assert.equal(guessCopilotVendor("claude-3.7-sonnet"), "anthropic");
      assert.equal(guessCopilotVendor("claude-haiku-4.5"), "anthropic");
      assert.equal(guessCopilotVendor("deepseek-reasoner"), "deepseek");
      assert.equal(guessCopilotVendor("gemini-2.5-pro"), "google");
      assert.equal(guessCopilotVendor("gemini-3.7-flash"), "google");
      assert.equal(guessCopilotVendor("qwen-2.5-coder"), "alibaba");
      assert.equal(guessCopilotVendor("minimax-m2.5"), "minimax");
      assert.equal(guessCopilotVendor("glm-4"), "zhipu");
      assert.equal(guessCopilotVendor("grok-4.5"), "xai");
      assert.equal(guessCopilotVendor("kimi-k3"), "moonshot");
      assert.equal(guessCopilotVendor("mai-code-1.1-flash"), "microsoft");
      assert.equal(guessCopilotVendor("gpt-5.6-terra"), "openai");
      assert.equal(guessCopilotVendor("o3-mini"), "openai");
    });

    it("fails open on upstream error responses", () => {
      const errPayload = { error: { message: "Unauthorized", code: "401" } };
      const res = augmentCopilotModelsPayload(errPayload);
      assert.deepEqual(res, errPayload);
    });
  });

  describe("Antigravity Model Payload Augmentation", () => {
    it("augments Antigravity models and agentModelSorts without duplicates", () => {
      const genuineUpstream = {
        models: {
          "gemini-2.0-flash": {
            preview: false,
            thinkingLevel: "medium",
          },
        },
        defaultAgentModelId: "gemini-2.0-flash",
        agentModelSorts: [
          {
            displayName: "Recommended",
            groups: [
              {
                displayName: "Gemini",
                modelIds: ["gemini-2.0-flash"],
              },
            ],
          },
        ],
      };

      const augmented = augmentAntigravityModelsPayload(genuineUpstream);
      assert.ok(typeof augmented.models === "object", "models must be an object");
      assert.ok(Object.keys(augmented.models).length > 5, "models must have added catalog models");

      // Verify original preserved
      assert.ok(augmented.models["gemini-2.0-flash"]);

      // Verify only the selected default model families are injected
      assert.ok(augmented.models["claude-sonnet-5-5-high"]);
      assert.ok(augmented.models["gemini-4-carbon-medium"]);
      assert.ok(augmented.models["gemini-4-hydrogen-tiered-xhigh"]);
      assert.equal(augmented.models["gemini-3.8-flash-high"], undefined);
      assert.equal(augmented.models["gemini-4-argon-high"], undefined);

      // Verify agentModelSorts updated with model IDs in groups[0] (Antigravity IDE only reads groups[0])
      const groups = augmented.agentModelSorts[0].groups;
      assert.ok(groups.length >= 1, "Must have primary group");

      const primaryModelIds = groups[0].modelIds || [];
      assert.ok(primaryModelIds.includes("gemini-2.0-flash"));
      assert.ok(primaryModelIds.includes("claude-sonnet-5-5-high"));
      assert.ok(primaryModelIds.includes("gemini-4-carbon-medium"));
      assert.ok(primaryModelIds.includes("gemini-4-hydrogen-xhigh"));
      assert.ok(primaryModelIds.includes("gemini-4-neon-high"));

      const groupedVariants = augmentAntigravityModelsPayload({
        models: {
          "gemini-4-neon": { displayName: "Gemini 4 Neon" },
          "claude-sonnet-5-5": { displayName: "Claude Sonnet 5.5 (Thinking)" },
        },
        agentModelSorts: [{
          displayName: "Recommended",
          groups: [{ displayName: "Recommended", modelIds: ["gemini-4-neon", "claude-sonnet-5-5"] }],
        }],
      });
      assert.ok(!groupedVariants.agentModelSorts[0].groups[0].modelIds.includes("gemini-4-neon"));
      assert.ok(!groupedVariants.agentModelSorts[0].groups[0].modelIds.includes("claude-sonnet-5-5"));
      assert.ok(groupedVariants.agentModelSorts[0].groups[0].modelIds.includes("gemini-4-neon-high"));
      assert.ok(groupedVariants.agentModelSorts[0].groups[0].modelIds.includes("claude-sonnet-5-5-high"));

      // Verify no duplicate displayNames in groups[0]
      const primaryLabels = primaryModelIds.map((id: string) =>
        String(augmented.models[id]?.displayName || id).toLowerCase()
      );
      assert.equal(primaryLabels.length, new Set(primaryLabels).size, "No duplicate displayNames in groups[0]");

      // Verify xhigh displayName uses "(xhigh)" so Antigravity IDE groups it into Thinking effort submenu
      assert.equal(augmented.models["gemini-4-hydrogen-xhigh"].displayName, "Gemini 4 Hydrogen (xhigh)");
      assert.equal(augmented.models["gemini-4-neon-xhigh"].displayName, "Gemini 4 Neon (xhigh)");

      // Verify no duplicate IDs in any group
      for (const group of groups) {
        const ids = (group.modelIds || []).map((id: string) => id.toLowerCase());
        const unique = new Set(ids);
        assert.equal(ids.length, unique.size, `Duplicate found in group ${group.displayName}`);
      }
    });

    it("fails open on error responses", () => {
      const errPayload = { error: { code: 403, message: "Permission Denied" } };
      const res = augmentAntigravityModelsPayload(errPayload);
      assert.deepEqual(res, errPayload);
    });
  });
});
