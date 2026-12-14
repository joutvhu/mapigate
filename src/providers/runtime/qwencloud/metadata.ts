import type { ProviderRegistryItem } from "../../core/types.js";
import { models } from "./models.js";

export const QWENCLOUD_REGIONS = [
  {
    id: "ap-southeast-1",
    label: "Singapore — Pay-as-you-go / Free Quota (ap-southeast-1)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "token-plan",
    label: "Token Plan — Singapore (sk-sp-* / tp-*)",
    baseUrl: "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "token-plan-cn",
    label: "Token Plan — Beijing (sk-sp-* / tp-*)",
    baseUrl: "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "coding-intl",
    label: "Coding Plan — International (sk-sp-*)",
    baseUrl: "https://coding-intl.dashscope.aliyuncs.com/v1",
  },
  {
    id: "coding-cn",
    label: "Coding Plan — China (sk-sp-*)",
    baseUrl: "https://coding.dashscope.aliyuncs.com/v1",
  },
  {
    id: "us-east-1",
    label: "US / Virginia (us-east-1)",
    baseUrl: "https://dashscope-us.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "eu-central-1",
    label: "Germany / Frankfurt (eu-central-1)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "ap-northeast-1",
    label: "Japan / Tokyo (ap-northeast-1)",
    baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "cn-beijing",
    label: "China North 2 / Beijing (cn-beijing)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
  },
  {
    id: "cn-hongkong",
    label: "China / Hong Kong (cn-hongkong)",
    baseUrl: "https://cn-hongkong.dashscope.aliyuncs.com/compatible-mode/v1",
  },
];

export const metadata: ProviderRegistryItem = {
  id: "qwencloud",
  name: "QwenCloud",
  alias: "qc",
  aliases: ["qwencloud", "qwen-cloud", "qwen-cloud-token-plan", "qwencloud-token-plan", "qc"],
  uiAlias: "qc",
  color: "#615CED",
  image: "/assets/providers/qwencloud/icon.png",
  website: "https://www.qwencloud.com/",
  notice: {
    apiKeyUrl: "https://home.qwencloud.com/api-keys",
    signupUrl: "https://www.qwencloud.com/pricing/token-plan",
    text: "QwenCloud unified gateway for Qwen4, Qwen3.x, GLM, and DeepSeek models. Supports Pay-as-you-go / 1M Free Quota, Token Plan (OpenAI & Anthropic compatible), Coding Plan, and optional home.qwencloud.com Cookie for live quota sync.",
  },
  category: "apikey",
  authType: "apikey",
  authModes: ["apikey"],
  baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
  baseUrls: [
    "https://dashscope-intl.aliyuncs.com/compatible-mode/v1/chat/completions",
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
    "https://token-plan.ap-southeast-1.maas.aliyuncs.com/apps/anthropic/v1/messages",
    "https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions",
    "https://coding-intl.dashscope.aliyuncs.com/v1/chat/completions",
    "https://coding.dashscope.aliyuncs.com/v1/chat/completions",
  ],
  validateUrl: "",
  format: "openai",
  supportedFormats: [
    { value: "openai", label: "OpenAI Compatible (/compatible-mode/v1/chat/completions)" },
    { value: "claude", label: "Anthropic Compatible (/apps/anthropic/v1/messages)" },
  ],
  defaultHeaders: {},
  thinkingMode: "auto",
  regions: QWENCLOUD_REGIONS.map(({ id, label }) => ({ id, label })),
  defaultRegion: "ap-southeast-1",
  hasProviderSpecificData: true,
  optionalEndpoint: {
    field: "baseUrl",
    label: "Dedicated Workspace Endpoint URL",
    placeholder: "e.g. https://ws-xxx.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1",
    hint: "Optional custom workspace URL if your API key (sk-ws-*) belongs to a dedicated QwenCloud / Model Studio workspace.",
  },
  optionalCookie: {
    field: "qwenCookie",
    label: "QwenCloud Web Cookie (Optional)",
    placeholder:
      "login_qwencloud_ticket=...; login_aliyunid_pk=... (or raw login_qwencloud_ticket value)",
    hint: "In DevTools on home.qwencloud.com: copy Application -> Cookies -> login_qwencloud_ticket (recommended: login_qwencloud_ticket=...; login_aliyunid_pk=...) or the full Cookie header from Network tab. Leave blank for local 1M free-token tracking.",
  },
  quotaOrder: [
    "Team Credits",
    "Session (5h)",
    "Weekly (7d)",
    "Monthly",
    "Free Allowance",
  ],
  models,
  passthroughModels: true,
};

export const provider = metadata;
export default metadata;
