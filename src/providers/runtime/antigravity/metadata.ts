import type { ProviderRegistryItem } from "../../core/types.js";
import { models } from "./models.js";
import { getAntigravityUserAgent } from "./clientBuild.js";

export const metadata: ProviderRegistryItem = {
  quotaOrder: [
      "Gemini (5h)",
      "Gemini (Weekly)",
      "Claude & GPT (5h)",
      "Claude & GPT (Weekly)"
  ],
  "id": "antigravity",
  "name": "Antigravity",
  "alias": "ag",
  "uiAlias": "ag",
  "color": "#F59E0B",
  "image": "/assets/providers/antigravity/icon.png",
  "website": "https://antigravity.google",
  "notice": {
    "signupUrl": "https://antigravity.google"
  },
  "deprecated": true,
  "deprecationNotice": "⚠️ Risk Notice: This provider uses a subscription/OAuth session not officially licensed for proxy/router use. Account may be restricted or banned. Use at your own risk.",
  "category": "oauth",
  "baseUrl": "https://daily-cloudcode-pa.googleapis.com",
  "baseUrls": [
    "https://daily-cloudcode-pa.googleapis.com"
  ],
  "validateUrl": "",
  "format": "antigravity",
  "clientProfiles": [
    { "value": "desktop-hub", "label": "Antigravity Desktop (hub)", "defaultHeaders": { get "User-Agent"() { return getAntigravityUserAgent("desktop-hub"); } } },
    { "value": "antigravity-ide", "label": "Antigravity IDE", "defaultHeaders": { get "User-Agent"() { return getAntigravityUserAgent("antigravity-ide"); } } }
  ],
  "defaultHeaders": {
    get "User-Agent"() {
      return getAntigravityUserAgent();
    }
  },
  "thinkingMode": "auto",
  "thinkingOptions": [
    "auto",
    "low",
    "medium",
    "high",
    "xhigh",
    "max"
  ],
  "oauth": {
    "authorizeUrl": "https://accounts.google.com/o/oauth2/v2/auth",
    "tokenUrl": "https://oauth2.googleapis.com/token",
    "userInfoUrl": "https://www.googleapis.com/oauth2/v1/userinfo",
    "scopes": [
      "https://www.googleapis.com/auth/cloud-platform",
      "https://www.googleapis.com/auth/userinfo.email",
      "https://www.googleapis.com/auth/userinfo.profile",
      "https://www.googleapis.com/auth/cclog",
      "https://www.googleapis.com/auth/experimentsandconfigs"
    ],
    "apiEndpoint": "https://daily-cloudcode-pa.googleapis.com",
    "apiVersion": "v1internal",
    "loadCodeAssistEndpoint": "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist",
    "onboardUserEndpoint": "https://cloudcode-pa.googleapis.com/v1internal:onboardUser",
    get loadCodeAssistUserAgent() {
      return getAntigravityUserAgent();
    },
    "refreshLeadMs": 300000
  },
  models
};

export const provider = metadata;
export default metadata;
