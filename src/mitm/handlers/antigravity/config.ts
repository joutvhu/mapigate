import type { MitmToolConfig } from "../../types.js";

export const toolConfig: MitmToolConfig = {
  id: "antigravity",
  name: "Antigravity IDE",
  image: "/assets/providers/antigravity/icon.png",
  desc: "Intercept Google Antigravity IDE requests via MITM proxy",
  hosts: [
    "daily-cloudcode-pa.googleapis.com",
    "cloudcode-pa.googleapis.com",
  ],
  urlPatterns: [
    ":generateContent",
    ":streamGenerateContent",
    ":fetchAvailableModels",
    "/v1internal:fetchAvailableModels",
  ],
  defaultHost: "127.0.0.1 daily-cloudcode-pa.googleapis.com\n127.0.0.1 cloudcode-pa.googleapis.com",
  hostRewrite: {
    "cloudcode-pa.googleapis.com": "daily-cloudcode-pa.googleapis.com",
  },
  matchesHost: (rawHost: string) => {
    const h = (rawHost || "").split(":")[0].trim().toLowerCase();
    return ["cloudcode-pa.googleapis.com", "daily-cloudcode-pa.googleapis.com"].some(
      (d) => h === d || h.endsWith("." + d)
    );
  },
  isModelListRequest: (req) => {
    const url = (req.url || "").toLowerCase();
    return url.includes("fetchavailablemodels");
  },
  modelNoMap: [/^tab[_-]/i],
  defaultModels: [
    "claude-opus-5-5-high",
    "claude-opus-5-5-low",
    "claude-opus-5-5-medium",
    "claude-sonnet-5-5-high",
    "claude-sonnet-5-5-low",
    "claude-sonnet-5-5-medium",
    "gemini-4-carbon-high",
    "gemini-4-carbon-low",
    "gemini-4-carbon-medium",
    "gemini-4-hydrogen-high",
    "gemini-4-hydrogen-low",
    "gemini-4-hydrogen-medium",
    "gemini-4-hydrogen-sonar",
    "gemini-4-hydrogen-tiered-high",
    "gemini-4-hydrogen-tiered-xhigh",
    "gemini-4-hydrogen-xhigh",
    "gemini-4-neon-high",
    "gemini-4-neon-low",
    "gemini-4-neon-medium",
    "gemini-4-neon-xhigh",
  ],
};
