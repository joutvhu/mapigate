import type { ProviderRegistryItem } from "../../core/types.js";

export const metadata: ProviderRegistryItem = {
  quotaOrder: ["Subscription", "Search (hourly)", "Weekly"],
  "id": "synthetic",
  "name": "Synthetic",
  "alias": "synthetic",
  "aliases": [
    "synthetic",
    "syn"
  ],
  "uiAlias": "syn",
  "color": "#6366F1",
  "iconBg": "#ffb86a",
  "image": "/assets/providers/synthetic/icon.png",
  "website": "https://synthetic.new",
  "notice": {
    "apiKeyUrl": "https://synthetic.new/user-settings/api",
    "text": "Synthetic.new API gateway (OpenAI-compatible) with subscription & weekly quota tracking."
  },
  "category": "apikey",
  "authType": "apikey",
  "baseUrl": "https://api.synthetic.new/openai/v1/chat/completions",
  "baseUrls": [
    "https://api.synthetic.new/openai/v1/chat/completions"
  ],
  // /openai/v1/models is public, so it cannot verify key validity; /v2/quotas requires valid Bearer auth.
  "validateUrl": "https://api.synthetic.new/v2/quotas",
  "format": "openai",
  "defaultHeaders": {
    "content-type": "application/json"
  },
  "thinkingMode": "auto",
  "models": [
    {
      "id": "hf:zai-org/GLM-5.3",
      "name": "GLM 5.3",
      "isDefault": true,
      "contextLength": 200000
    },
    {
      "id": "hf:zai-org/GLM-5.3-Flash",
      "name": "GLM 5.3 Flash",
      "isDefault": false,
      "contextLength": 200000
    },
    {
      "id": "hf:moonshotai/Kimi-K3",
      "name": "Kimi K3",
      "isDefault": false,
      "contextLength": 256000
    },
    {
      "id": "hf:deepseek-ai/DeepSeek-V4.1-Flash",
      "name": "DeepSeek V4.1 Flash",
      "isDefault": false,
      "contextLength": 1000000
    },
    {
      "id": "hf:Qwen/Qwen3.8-27B",
      "name": "Qwen3.8 27B",
      "isDefault": false,
      "contextLength": 262144
    },
    {
      "id": "hf:openai/gpt-oss-120b",
      "name": "GPT-OSS 120B",
      "isDefault": false,
      "contextLength": 131072
    }
  ],
  "passthroughModels": true
};

export const provider = metadata;
export default metadata;
