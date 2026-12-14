import { QWENCLOUD_REGIONS } from "./metadata.js";

function toAnthropicBase(base: string): string {
  const clean = base.replace(/\/+$/, "");
  if (/\/apps\/anthropic\/v1$/i.test(clean)) return clean;
  if (/\/apps\/anthropic$/i.test(clean)) return `${clean}/v1`;
  if (/\/compatible-mode\/v1$/i.test(clean)) {
    return clean.replace(/\/compatible-mode\/v1$/i, "/apps/anthropic/v1");
  }
  if (/\/v1$/i.test(clean)) {
    return clean.replace(/\/v1$/i, "/apps/anthropic/v1");
  }
  return `${clean}/apps/anthropic/v1`;
}

function toOpenAiBase(base: string): string {
  const clean = base.replace(/\/+$/, "");
  if (/\/apps\/anthropic\/v1$/i.test(clean)) {
    const isCodingHost = clean.toLowerCase().includes("coding");
    return clean.replace(/\/apps\/anthropic\/v1$/i, isCodingHost ? "/v1" : "/compatible-mode/v1");
  }
  if (/\/apps\/anthropic$/i.test(clean)) {
    const isCodingHost = clean.toLowerCase().includes("coding");
    return clean.replace(/\/apps\/anthropic$/i, isCodingHost ? "/v1" : "/compatible-mode/v1");
  }
  return clean;
}

export function normalizeQwenCloudEndpoint(rawUrl: string, isAnthropic = false): string {
  let url = (rawUrl || "").trim();
  if (!url) return "";

  if (!/^https?:\/\//i.test(url)) {
    url = `https://${url}`;
  }

  url = url.replace(/\/+$/, "");
  url = url.replace(/\/(chat\/completions|messages|models)$/i, "");

  try {
    const parsed = new URL(url);
    if (!parsed.pathname || parsed.pathname === "/") {
      const suffix = isAnthropic ? "/apps/anthropic/v1" : "/compatible-mode/v1";
      return `${parsed.origin}${suffix}`;
    }
  } catch {
    return url;
  }

  return isAnthropic ? toAnthropicBase(url) : toOpenAiBase(url);
}

export function resolveQwenCloudBaseUrl(
  region?: string,
  token?: string,
  customBaseUrl?: string,
  workspaceId?: string,
  isAnthropic = false
): string {
  if (customBaseUrl && customBaseUrl.trim()) {
    return normalizeQwenCloudEndpoint(customBaseUrl, isAnthropic);
  }

  if (workspaceId && workspaceId.trim()) {
    const cleanWs = workspaceId.trim();
    const nonWorkspaceRegions = new Set(["coding-intl", "coding-cn", "token-plan", "token-plan-cn"]);
    const effectiveRegion =
      region && !nonWorkspaceRegions.has(region) ? region.trim() : "ap-southeast-1";
    const suffix = isAnthropic ? "apps/anthropic/v1" : "compatible-mode/v1";
    return `https://${cleanWs}.${effectiveRegion}.maas.aliyuncs.com/${suffix}`;
  }

  if (region) {
    const found = QWENCLOUD_REGIONS.find((r) => r.id === region);
    if (found) {
      return isAnthropic ? toAnthropicBase(found.baseUrl) : found.baseUrl;
    }
  }

  if (token) {
    const cleanToken = token.trim();
    if (cleanToken.startsWith("tp-")) {
      const base = "https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1";
      return isAnthropic ? toAnthropicBase(base) : base;
    }
    if (cleanToken.startsWith("sk-sp-")) {
      const base = "https://coding-intl.dashscope.aliyuncs.com/v1";
      return isAnthropic ? toAnthropicBase(base) : base;
    }
    if (cleanToken.startsWith("sk-ws-") || cleanToken.startsWith("sk-")) {
      const base = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
      return isAnthropic ? toAnthropicBase(base) : base;
    }
  }

  const fallback = "https://dashscope-intl.aliyuncs.com/compatible-mode/v1";
  return isAnthropic ? toAnthropicBase(fallback) : fallback;
}
