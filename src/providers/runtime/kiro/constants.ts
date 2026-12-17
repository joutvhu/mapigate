/**
 * Official Kiro IDE & KAS (Kiro Agent Service) client headers and constants.
 * Single Source of Truth (SSOT) for Kiro runtime provider.
 */

export const KIRO_IDE_VERSION = "1.7.43";
export const KIRO_KAS_VERSION = "0.66.172";
export const KIRO_OS_PLATFORM = "win32";
export const KIRO_DEFAULT_REGION = "us-east-1";
export const KIRO_CLIENT_ATTRIBUTION = "kiro-ide";
export const KIRO_DEFAULT_OPTOUT = "true";

/**
 * Resolves the upstream TokenType header value for a given Kiro authMethod,
 * matching Kiro 1.6.2 (`Jpt` / `Hht`) in extension.js.
 */
export function resolveKiroTokenType(authMethod?: string): string | undefined {
  switch (authMethod) {
    case "external_idp":
      return "EXTERNAL_IDP";
    case "api-key":
    case "api_key":
      return "API_KEY";
    case "machine_token":
      return "KIRO_MACHINE_TOKEN";
    case "IdC":
    case "idc":
      return "SSO_OIDC";
    default:
      return undefined;
  }
}

/**
 * Standard Kiro data-plane User-Agent matching official Kiro IDE & KAS.
 *
 * Verified against Kiro IDE 1.7.43 (kiroAgent 1.1.1501, KAS 0.66.172):
 * the UA is built by `rZa(clientInfo, tQ, platform)` in extension.js as
 * `KiroIDE/{version} KAS/{kas} os/{platform} md/appVersion-{version}`.
 * The legacy `aws-sdk-js/3.0.0` prefix was removed, and for the `kiro-ide`
 * client `withClientUserAgentHeader` no longer appends `acp-client/kiro-ide`.
 * Format: KiroIDE/{appVersion} KAS/{kasVersion} os/{platform} md/appVersion-{appVersion}
 */
export const KIRO_USER_AGENT = `KiroIDE/${KIRO_IDE_VERSION} KAS/${KIRO_KAS_VERSION} os/${KIRO_OS_PLATFORM} md/appVersion-${KIRO_IDE_VERSION}`;
export const KIRO_CREATE_RESPONSE_USER_AGENT = KIRO_USER_AGENT;

/**
 * Common default headers required by Kiro endpoints
 */
export const KIRO_DEFAULT_HEADERS: Record<string, string> = {
  "Content-Type": "application/json",
  "User-Agent": KIRO_USER_AGENT,
  "x-amz-user-agent": KIRO_USER_AGENT,
};

/**
 * Whitelist of workflow, agent, and session tracing headers safe to forward upstream
 */
export const FORWARDABLE_KIRO_HEADERS = new Set([
  "x-amzn-kiro-agent-mode",
  "x-amzn-kiro-agent-name",
  "x-amzn-kiro-execution-id",
  "x-amzn-kiro-session-id",
  "x-amzn-kiro-agent-presentation",
  "x-amzn-kiro-mode-identifier",
  "x-amzn-kiro-origin",
  "x-amzn-kiro-client-attribution",
  "x-amzn-kiro-conversation-id",
  "x-amzn-codewhisperer-conversation-id",
  "x-amzn-codewhisperer-optout",
]);

/**
 * Extracts and forwards workflow, agent, and session headers sent from client
 */
export function extractKiroForwardHeaders(incomingHeaders?: Record<string, any>): Record<string, string> {
  if (!incomingHeaders) return {};
  const forwarded: Record<string, string> = {};
  for (const [key, val] of Object.entries(incomingHeaders)) {
    const lowerKey = key.toLowerCase();
    if (FORWARDABLE_KIRO_HEADERS.has(lowerKey)) {
      if (typeof val === "string" && val.trim()) {
        forwarded[lowerKey] = val.trim();
      } else if (Array.isArray(val) && val[0]) {
        forwarded[lowerKey] = String(val[0]).trim();
      }
    }
  }
  return forwarded;
}

export function getHeaderValue(
  headers: Record<string, any> | undefined,
  name: string
): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      if (v === undefined || v === null) return undefined;
      return Array.isArray(v) ? String(v[0] ?? "") : String(v);
    }
  }
  return undefined;
}

export function isHeaderExplicitlyDisabled(
  customHeaders: Record<string, any> | undefined,
  name: string
): boolean {
  if (!customHeaders) return false;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(customHeaders)) {
    if (k.toLowerCase() === target) {
      return v === "" || v === null || v === undefined;
    }
  }
  return false;
}

/**
 * Applies header overrides case-insensitively; empty string / null disables the header.
 */
export function applyHeaderOverrides(
  base: Record<string, string>,
  overrides?: Record<string, any>
): Record<string, string> {
  const result: Record<string, string> = { ...base };
  if (!overrides) return result;
  for (const [k, v] of Object.entries(overrides)) {
    const lower = k.toLowerCase();
    for (const existing of Object.keys(result)) {
      if (existing.toLowerCase() === lower) {
        delete result[existing];
      }
    }
    if (v !== "" && v !== null && v !== undefined) {
      result[k] = Array.isArray(v) ? String(v[0] ?? "") : String(v);
    }
  }
  return result;
}
