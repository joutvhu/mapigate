/**
 * Extract bearer token or API key from an account object,
 * safely unpacking JSON tokens from OAuth flows.
 */
export function unpackRawToken(raw?: string | null): string {
  let token = (raw || "").trim();
  if (token.startsWith("{") && token.endsWith("}")) {
    try {
      const parsed = JSON.parse(token);
      if (parsed && typeof parsed === "object") {
        token = String(
          parsed.accessToken ||
            parsed.access_token ||
            parsed.token ||
            parsed.apiKey ||
            parsed.api_key ||
            parsed.key ||
            ""
        ).trim();
      }
    } catch {
      return "";
    }
  }
  return token;
}

export function extractTokenFromAccount(account?: any): string {
  let token = unpackRawToken(account?.rawApiKey);
  const psd = (account?.providerSpecificData || {}) as Record<string, any>;

  if (!token && psd.accessToken) {
    token = String(psd.accessToken).trim();
  }
  return token;
}

export function extractHeader(req: any, headerName: string): string | undefined {
  if (!req?.headers) return undefined;
  const val = req.headers[headerName.toLowerCase()];
  if (!val) return undefined;
  if (Array.isArray(val)) return val.join(",");
  return String(val);
}
