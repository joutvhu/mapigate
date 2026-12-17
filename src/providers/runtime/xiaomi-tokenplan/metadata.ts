import type { ProviderRegistryItem } from "../../core/types.js";
import { models } from "./models.js";

export const metadata: ProviderRegistryItem = {
  quotaOrder: [
      "Plan Credits",
      "Plan Tokens",
      "Monthly Tokens",
      "Weekly Tokens",
      "Session (5h) Tokens",
      "Compensation Tokens",
      "Weekly Quota"
  ],
  "id": "xiaomi-tokenplan",
  "name": "Xiaomi MiMo (Token Plan)",
  "alias": "xiaomi-tokenplan",
  "aliases": [
    "xmtp"
  ],
  "uiAlias": "xmtp",
  "color": "#FF6700",
  "iconBg": "#ffffff",
  "image": "/assets/providers/xiaomi-tokenplan/icon.png",
  "website": "https://platform.xiaomimimo.com/console/plan-manage",
  "notice": {
    "text": "Xiaomi MiMo Token Plan subscription (API key starts with tp-). Token Plan keys are cluster-specific — select the region matching your subscription.",
    "apiKeyUrl": "https://platform.xiaomimimo.com/console/plan-manage"
  },
  "category": "apikey",
  "baseUrl": "https://token-plan-sgp.xiaomimimo.com/v1/chat/completions",
  "baseUrls": [
    "https://token-plan-sgp.xiaomimimo.com/v1/chat/completions"
  ],
  "validateUrl": "https://token-plan-sgp.xiaomimimo.com/v1/models",
  "format": "claude",
  "rescueInlineTools": true,
  "defaultHeaders": {},
  "thinkingMode": "auto",
  "regions": [
    {
      "id": "sgp",
      "label": "Singapore (新加坡)"
    },
    {
      "id": "cn",
      "label": "China (中国大陆)"
    },
    {
      "id": "ams",
      "label": "Amsterdam (阿姆斯特丹)"
    }
  ],
  "defaultRegion": "sgp",
  "supportedFormats": [
    { "value": "claude", "label": "Anthropic API (/anthropic/v1/messages) - Recommended" },
    { "value": "openai", "label": "OpenAI API (/v1/chat/completions)" }
  ],
  "optionalCookie": {
    "field": "mimoCookie",
    "label": "MiMo Platform Cookie (Optional)",
    "placeholder": "userId=...; mimo-mi-st_serviceToken=...; mimo-mi-st_slh=...; mimo-mi-st_ph=...",
    "hint": "Optional: copy the Cookie header from mimo.mi.com/platform/console/plan-manage to add detailed Token Plan buckets. Official quota is fetched with the API key and does not require this cookie."
  },
  "hasProviderSpecificData": true,
  models
};

export const provider = metadata;
export default metadata;
