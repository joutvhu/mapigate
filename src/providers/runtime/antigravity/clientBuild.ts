type NodeChildProcess = typeof import("node:child_process");
type NodeFs = typeof import("node:fs");
type NodeOs = typeof import("node:os");
type NodePath = typeof import("node:path");

function getNodeBuiltin<T>(specifier: string): T | null {
  if (typeof process === "undefined" || typeof process.getBuiltinModule !== "function") {
    return null;
  }
  return (process.getBuiltinModule(specifier) as T | undefined) ?? null;
}

/**
 * Antigravity client build identity (IDE version + Google Piper changelist) — single source of truth.
 *
 * HARD CONSTRAINT: version/CL must derive from the real installed client or from configuration.
 * Never invent values. The fallback constants below are the exact values verified from the local
 * install (findings report `.agents/tasks/antigravity-request-investigation/findings.md` §1.1).
 *
 * Resolution order (detection is lazy and memoized):
 * 1. Config env `MAPIGATE_ANTIGRAVITY_CLIENT_VERSION` / `MAPIGATE_ANTIGRAVITY_CLIENT_CL`
 *    (`MAPIGATE_ANTIGRAVITY_CLIENT_PATH` points at the install root used for detection).
 * 2. Detection from the installed client: version from `<install>/resources/app.asar`
 *    package.json, CL from `<install>/resources/bin/language_server.exe --stamp`
 *    (fallback candidate `%USERPROFILE%\.gemini\bin\agy.exe --stamp`).
 * 3. The documented fallback constants below.
 *
 * This module only declares the real client's build identity for protocol-correct
 * `User-Agent` headers. Protocol correctness does not make the raw-proxy architecture
 * ToS-compliant (Google Antigravity Additional Terms prohibit using Antigravity
 * OAuth/entitlements outside the official runtime).
 */
export const FALLBACK_ANTIGRAVITY_IDE_VERSION = "2.40.1";
export const FALLBACK_ANTIGRAVITY_CHANGELIST = "1044234510";

export interface AntigravityClientBuild {
  version: string;
  cl: string;
  source: "config" | "detected" | "fallback";
}

const ASAR_HEADER_PREFIX_BYTES = 16;
const MAX_ASAR_HEADER_BYTES = 64 * 1024 * 1024;

interface AsarFileTable {
  header: Record<string, unknown>;
  /** Absolute offset inside the archive where file data bytes start. */
  dataOffset: number;
}

/**
 * Pure asar-header parser: 4x uint32 LE prefix + JSON file table.
 * Layout: [payloadSize][headerSize][stringPayloadSize][stringSize] + JSON text.
 */
function parseAsarFileTable(buf: Buffer): AsarFileTable | null {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < ASAR_HEADER_PREFIX_BYTES) return null;
    const headerSize = buf.readUInt32LE(4);
    const stringSize = buf.readUInt32LE(12);
    let jsonStart = ASAR_HEADER_PREFIX_BYTES;
    let jsonEnd = jsonStart + (stringSize > 0 ? stringSize : Math.max(0, 8 + headerSize - jsonStart));
    jsonEnd = Math.min(jsonEnd, buf.length);
    if (jsonEnd <= jsonStart) return null;
    const header = JSON.parse(buf.toString("utf8", jsonStart, jsonEnd).replace(/\0+$/, ""));
    if (!header || typeof header !== "object") return null;
    return { header: header as Record<string, unknown>, dataOffset: 8 + headerSize };
  } catch {
    return null;
  }
}

/** BFS over the asar file table for an entry named `fileName` (shallowest wins). */
function findAsarFileEntry(
  header: Record<string, unknown>,
  fileName: string
): { size: number; offset: number } | null {
  let level: unknown[] = [(header as { files?: unknown }).files];
  while (level.length > 0) {
    const next: unknown[] = [];
    for (const node of level) {
      if (!node || typeof node !== "object") continue;
      for (const [name, child] of Object.entries(node as Record<string, unknown>)) {
        if (!child || typeof child !== "object") continue;
        if (name === fileName) {
          const size = Number((child as { size?: unknown }).size);
          const offset = Number((child as { offset?: unknown }).offset);
          if (Number.isFinite(size) && Number.isFinite(offset)) return { size, offset };
        }
        next.push((child as { files?: unknown }).files);
      }
    }
    level = next;
  }
  return null;
}

function packageJsonVersionFromText(text: string): string | null {
  try {
    const pkg = JSON.parse(text) as { version?: unknown };
    const version = typeof pkg?.version === "string" ? pkg.version.trim() : "";
    return version || null;
  } catch {
    return null;
  }
}

/**
 * Pure asar parser: reads the `package.json` entry bytes from an archive buffer and
 * extracts its `version`. Returns null for anything that does not match the asar layout.
 */
export function parseAsarPackageJsonVersion(buf: Buffer): string | null {
  const table = parseAsarFileTable(buf);
  if (!table) return null;
  const entry = findAsarFileEntry(table.header, "package.json");
  if (!entry) return null;
  const start = table.dataOffset + entry.offset;
  const end = start + entry.size;
  if (start < 0 || end > buf.length) return null;
  return packageJsonVersionFromText(buf.toString("utf8", start, end));
}

/** Parses `Built at CL: <number>` out of a language_server.exe/agy.exe --stamp output. */
export function parseStampCl(stamp: string): string | null {
  const match = /Built at CL:\s*(\d+)/.exec(String(stamp || ""));
  return match?.[1] || null;
}

function readAsarPackageJsonVersionFromFile(filePath: string): string | null {
  const fs = getNodeBuiltin<NodeFs>("node:fs");
  if (!fs) return null;
  let fd: number | null = null;
  try {
    if (!fs.existsSync(filePath)) return null;
    fd = fs.openSync(filePath, "r");
    const prefix = Buffer.alloc(ASAR_HEADER_PREFIX_BYTES);
    if (fs.readSync(fd, prefix, 0, ASAR_HEADER_PREFIX_BYTES, 0) !== ASAR_HEADER_PREFIX_BYTES) return null;
    const headerSize = prefix.readUInt32LE(4);
    if (!Number.isFinite(headerSize) || headerSize <= 0 || headerSize > MAX_ASAR_HEADER_BYTES) return null;
    const headerRegion = Buffer.alloc(8 + headerSize);
    if (fs.readSync(fd, headerRegion, 0, headerRegion.length, 0) !== headerRegion.length) return null;
    const table = parseAsarFileTable(headerRegion);
    if (!table) return null;
    const entry = findAsarFileEntry(table.header, "package.json");
    if (!entry || entry.size <= 0 || entry.size > 1024 * 1024) return null;
    const entryBuf = Buffer.alloc(entry.size);
    if (fs.readSync(fd, entryBuf, 0, entry.size, table.dataOffset + entry.offset) !== entry.size) return null;
    return packageJsonVersionFromText(entryBuf.toString("utf8"));
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function isAutoDetectionDisabled(): boolean {
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  return env.MAPIGATE_TEST === "1" || env.NODE_ENV === "test";
}

function candidateInstallRoots(): string[] {
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!path) return [];
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const roots: string[] = [];
  const configured = (env.MAPIGATE_ANTIGRAVITY_CLIENT_PATH || "").trim();
  if (configured) roots.push(configured);
  const localAppData = env.LOCALAPPDATA || "";
  if (localAppData) roots.push(path.join(localAppData, "Programs", "antigravity"));
  const programFiles = env.ProgramW6432 || env.ProgramFiles || "";
  if (programFiles) roots.push(path.join(programFiles, "Antigravity", "Antigravity IDE"));
  return roots.filter((root, idx) => root && roots.indexOf(root) === idx);
}

function readStampCl(exePath: string): string | null {
  const fs = getNodeBuiltin<NodeFs>("node:fs");
  const childProcess = getNodeBuiltin<NodeChildProcess>("node:child_process");
  if (!fs || !childProcess) return null;
  try {
    if (!fs.existsSync(exePath)) return null;
    const out = childProcess.execFileSync(exePath, ["--stamp"], {
      timeout: 5000,
      windowsHide: true,
      encoding: "utf8",
    });
    return parseStampCl(out);
  } catch {
    return null;
  }
}

/** Lazy, memoized detection of the real installed client (skipped under MAPIGATE_TEST/NODE_ENV=test). */
function detectClientBuild(): { version: string; cl: string } | null {
  const os = getNodeBuiltin<NodeOs>("node:os");
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!os || !path) return null;
  let version: string | null = null;
  let cl: string | null = null;
  if (isAutoDetectionDisabled()) return null;
  try {
    for (const root of candidateInstallRoots()) {
      if (!version) {
        version = readAsarPackageJsonVersionFromFile(path.join(root, "resources", "app.asar"));
      }
      if (!cl) {
        cl = readStampCl(path.join(root, "resources", "bin", "language_server.exe"));
      }
      if (version && cl) break;
    }
    if (!cl) {
      cl = readStampCl(path.join(os.homedir(), ".gemini", "bin", "agy.exe"));
    }
  } catch {
    return null;
  }
  return version || cl ? { version: version || "", cl: cl || "" } : null;
}

let cachedDetection: { version: string; cl: string } | null | undefined;

function getDetectedBuild(): { version: string; cl: string } | null {
  if (cachedDetection === undefined) {
    cachedDetection = detectClientBuild();
  }
  return cachedDetection;
}

export function getAntigravityClientBuild(): AntigravityClientBuild {
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const envVersion = (env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION || "").trim();
  const envCl = (env.MAPIGATE_ANTIGRAVITY_CLIENT_CL || "").trim();
  const detected = getDetectedBuild();
  if (envVersion || envCl) {
    return {
      version: envVersion || detected?.version || FALLBACK_ANTIGRAVITY_IDE_VERSION,
      cl: envCl || detected?.cl || FALLBACK_ANTIGRAVITY_CHANGELIST,
      source: "config",
    };
  }
  if (detected?.version || detected?.cl) {
    return {
      version: detected.version || FALLBACK_ANTIGRAVITY_IDE_VERSION,
      cl: detected.cl || FALLBACK_ANTIGRAVITY_CHANGELIST,
      source: "detected",
    };
  }
  return {
    version: FALLBACK_ANTIGRAVITY_IDE_VERSION,
    cl: FALLBACK_ANTIGRAVITY_CHANGELIST,
    source: "fallback",
  };
}

/**
 * User-Agent matching the Go `codeassistclient.userAgent` format:
 * `antigravity/hub/<version> (os_type=<os>; arch=<arch>; cl=<cl>; auth_method=oauth)`
 */
export function getAntigravityUserAgent(): string {
  const { version, cl } = getAntigravityClientBuild();
  const osName = typeof process !== "undefined" && process.platform ? process.platform : "win32";
  const arch = typeof process !== "undefined" && process.arch ? process.arch : "x64";
  const osType = osName === "win32" ? "windows" : osName;
  const goArch = arch === "x64" ? "amd64" : arch;
  return `antigravity/hub/${version} (os_type=${osType}; arch=${goArch}; cl=${cl}; auth_method=oauth)`;
}
