export function extractDomainFromUrl(rawUrl?: string | null): string {
  const trimmed = (rawUrl || "").trim();
  if (!trimmed) return "";

  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:\/\//.test(trimmed);
  if (!hasScheme && /\s/.test(trimmed)) return "";

  const candidate = hasScheme ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "";
    }
    const hostname = parsed.hostname.toLowerCase();
    if (!hostname) return "";
    if (
      !hostname.includes(".") &&
      hostname !== "localhost" &&
      !hostname.startsWith("[")
    ) {
      return "";
    }
    const cleanHost = hostname.replace(/^www\./, "");
    return parsed.port ? `${cleanHost}:${parsed.port}` : cleanHost;
  } catch {
    return "";
  }
}

export function resolveCustomProviderName(
  customName: string | undefined | null,
  baseUrl: string | undefined | null,
  fallbackName: string
): string {
  const trimmedName = (customName || "").trim();
  if (trimmedName) return trimmedName;
  const domain = extractDomainFromUrl(baseUrl);
  if (domain) return domain;
  return fallbackName;
}
