import type { GeminiInlineData } from "./converter.js";

export function decodeInlineText(inlineData: GeminiInlineData): string | null {
  const { mimeType, data } = inlineData;
  if (typeof mimeType !== "string" || typeof data !== "string") return null;

  const mime = mimeType.split(";")[0].trim().toLowerCase();
  const isText = !mime.startsWith("image/") && (
    mime.startsWith("text/") || mime === "application/json" || mime.endsWith("+json") ||
    mime === "application/xml" || mime.endsWith("+xml") ||
    mime === "application/yaml" || mime === "application/x-yaml"
  );
  if (!isText) return null;

  try {
    const charset = /;\s*charset\s*=\s*"?([^";\s]+)/i.exec(mimeType)?.[1] || "utf-8";
    return new TextDecoder(charset, { fatal: true, ignoreBOM: true }).decode(Buffer.from(atob(data), "latin1"));
  } catch {
    return null;
  }
}
