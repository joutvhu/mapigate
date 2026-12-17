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
 * Antigravity client build identity (version + Google Piper changelist) — single source of truth.
 *
 * The user declares WHICH real Antigravity client they actually run. Each client is one
 * "client profile" and its whole fingerprint — version, changelist, detection source, and the
 * documented fallback pair — is resolved as ONE atomic unit keyed by the selected profile. A
 * version from one profile can never be paired with a cl/fallback from the other.
 *
 *  - `desktop-hub` (DEFAULT): the Antigravity Desktop install. Version comes from
 *    `<install>/resources/app.asar` package.json; cl comes from
 *    `<install>/resources/bin/language_server.exe --stamp`.
 *  - `antigravity-ide`: the Antigravity IDE install. Version comes from
 *    `~/.gemini/bin/agy.version.json`; cl comes from the Go build-info `cl/<digits>` string
 *    (`agy.exe` has no `--stamp` flag).
 *
 * HARD CONSTRAINT: version/cl must derive from the real installed client or from configuration.
 * Never invent values. The per-profile fallback pairs below are the exact values verified from
 * the real installs (`.agents/tasks/antigravity-client-profile/generation-ua-finding.md`).
 *
 * BOTH profiles emit the identical hub User-Agent template (verified in the finding); profiles
 * differ ONLY in the (version, cl) pair and the detection source — never in the UA template.
 *
 * Resolution order (detection is lazy and memoized per profile):
 * 1. Config env `MAPIGATE_ANTIGRAVITY_CLIENT_VERSION` / `MAPIGATE_ANTIGRAVITY_CLIENT_CL`
 *    (`MAPIGATE_ANTIGRAVITY_CLIENT_PATH` points at the install root used for detection).
 * 2. Detection from the installed client for the selected profile (sources above).
 * 3. The selected profile's documented fallback pair.
 *
 * The active profile is selected by (in precedence order): the explicit `profile?` argument, the
 * `MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE` env override, then the stored provider setting passed as
 * the explicit argument, then the default `desktop-hub`. Per the module's env-first convention the
 * env override wins over an explicit argument.
 */

export type AntigravityClientProfile = "desktop-hub" | "antigravity-ide";

export const DEFAULT_ANTIGRAVITY_CLIENT_PROFILE: AntigravityClientProfile = "desktop-hub";

interface AntigravityProfileSpec {
  /** Documented fallback version for this profile's real install. */
  fallbackVersion: string;
  /** Documented fallback changelist for this profile's real install. */
  fallbackCl: string;
}

/**
 * Per-profile fingerprint record. Every field a profile needs (fallback pair + detection sources)
 * lives under the SAME key, so pairing a version from one profile with a cl/fallback from the
 * other is structurally impossible.
 */
const PROFILES: Record<AntigravityClientProfile, AntigravityProfileSpec> = {
  "desktop-hub": {
    fallbackVersion: "2.41.1",
    fallbackCl: "1044616450",
  },
  "antigravity-ide": {
    fallbackVersion: "1.6.0",
    fallbackCl: "1042562424",
  },
};

/**
 * Back-compat exports aliased to the DEFAULT (`desktop-hub`) profile's fallback pair. Kept so
 * existing callers/tests keep compiling; new code should resolve via the profile-aware getters.
 */
export const FALLBACK_ANTIGRAVITY_IDE_VERSION = PROFILES[DEFAULT_ANTIGRAVITY_CLIENT_PROFILE].fallbackVersion;
export const FALLBACK_ANTIGRAVITY_CHANGELIST = PROFILES[DEFAULT_ANTIGRAVITY_CLIENT_PROFILE].fallbackCl;

export interface AntigravityClientBuild {
  profile: AntigravityClientProfile;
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

/**
 * Pure parser for the IDE's per-user `~/.gemini/bin/agy.version.json` file. Returns the `version`
 * string or null for anything unparseable. Fail-open by design.
 */
export function parseAgyVersionJson(text: string): string | null {
  try {
    const parsed = JSON.parse(String(text || "")) as { version?: unknown };
    const version = typeof parsed?.version === "string" ? parsed.version.trim() : "";
    return version || null;
  } catch {
    return null;
  }
}

/**
 * Pure parser for the Go build-info changelist literal (`cl/<digits>`) embedded in `agy.exe`,
 * used by the IDE profile because `agy.exe` has no `--stamp` flag. Returns the digits or null.
 */
export function parseGoBuildInfoCl(text: string): string | null {
  const match = /\bcl\/(\d+)\b/.exec(String(text || ""));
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

/** Install roots probed for the DESKTOP (`desktop-hub`) profile. */
function desktopInstallRoots(): string[] {
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!path) return [];
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const roots: string[] = [];
  const configured = (env.MAPIGATE_ANTIGRAVITY_CLIENT_PATH || "").trim();
  if (configured) roots.push(configured);
  const localAppData = env.LOCALAPPDATA || "";
  if (localAppData) roots.push(path.join(localAppData, "Programs", "antigravity"));
  return roots.filter((root, idx) => root && roots.indexOf(root) === idx);
}

/** Install roots probed for the IDE (`antigravity-ide`) profile. */
function ideInstallRoots(): string[] {
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!path) return [];
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const roots: string[] = [];
  const configured = (env.MAPIGATE_ANTIGRAVITY_CLIENT_PATH || "").trim();
  if (configured) roots.push(configured);
  const programFiles = env.ProgramW6432 || env.ProgramFiles || "";
  if (programFiles) roots.push(path.join(programFiles, "Antigravity", "Antigravity IDE"));
  return roots.filter((root, idx) => root && roots.indexOf(root) === idx);
}

function readFileText(filePath: string, maxBytes: number): string | null {
  const fs = getNodeBuiltin<NodeFs>("node:fs");
  if (!fs) return null;
  try {
    if (!fs.existsSync(filePath)) return null;
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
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

/** Reads the IDE CLI version from `~/.gemini/bin/agy.version.json`. */
function readAgyVersion(): string | null {
  const os = getNodeBuiltin<NodeOs>("node:os");
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!os || !path) return null;
  const file = path.join(os.homedir(), ".gemini", "bin", "agy.version.json");
  const text = readFileText(file, 1024 * 1024);
  return text ? parseAgyVersionJson(text) : null;
}

/** Scans `agy.exe` for the Go build-info `cl/<digits>` literal (agy.exe has no --stamp). */
function readAgyBuildInfoCl(): string | null {
  const os = getNodeBuiltin<NodeOs>("node:os");
  const path = getNodeBuiltin<NodePath>("node:path");
  const fs = getNodeBuiltin<NodeFs>("node:fs");
  if (!os || !path || !fs) return null;
  try {
    const exe = path.join(os.homedir(), ".gemini", "bin", "agy.exe");
    if (!fs.existsSync(exe)) return null;
    const buf = fs.readFileSync(exe);
    const text = buf.toString("latin1");
    return parseGoBuildInfoCl(text);
  } catch {
    return null;
  }
}

/**
 * Lazy detection of the real installed client for the given profile. Reads ONLY that profile's
 * sources, so detection can never produce a cross-install mix. Skipped under
 * MAPIGATE_TEST/NODE_ENV=test. Fail-open: returns null on any error.
 */
function detectClientBuild(profile: AntigravityClientProfile): { version: string; cl: string } | null {
  if (isAutoDetectionDisabled()) return null;
  const path = getNodeBuiltin<NodePath>("node:path");
  if (!path) return null;
  let version: string | null = null;
  let cl: string | null = null;
  try {
    if (profile === "desktop-hub") {
      for (const root of desktopInstallRoots()) {
        if (!version) {
          version = readAsarPackageJsonVersionFromFile(path.join(root, "resources", "app.asar"));
        }
        if (!cl) {
          cl = readStampCl(path.join(root, "resources", "bin", "language_server.exe"));
        }
        if (version && cl) break;
      }
    } else {
      version = readAgyVersion();
      cl = readAgyBuildInfoCl();
      if (!version || !cl) {
        // Unpacked IDE layout exposes the shell version via resources/app/package.json.
        const fs = getNodeBuiltin<NodeFs>("node:fs");
        if (fs && !version) {
          for (const root of ideInstallRoots()) {
            const pkg = path.join(root, "resources", "app", "package.json");
            const text = readFileText(pkg, 1024 * 1024);
            const shellVersion = text ? packageJsonVersionFromText(text) : null;
            if (shellVersion) {
              version = shellVersion;
              break;
            }
          }
        }
      }
    }
  } catch {
    return null;
  }
  return version || cl ? { version: version || "", cl: cl || "" } : null;
}

const cachedDetection = new Map<AntigravityClientProfile, { version: string; cl: string } | null>();

function getDetectedBuild(profile: AntigravityClientProfile): { version: string; cl: string } | null {
  if (!cachedDetection.has(profile)) {
    cachedDetection.set(profile, detectClientBuild(profile));
  }
  return cachedDetection.get(profile) ?? null;
}

function isValidProfile(value: unknown): value is AntigravityClientProfile {
  return value === "desktop-hub" || value === "antigravity-ide";
}

/**
 * Resolves the active client profile. Precedence (env-first, matching this module's convention):
 * `MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE` env override > explicit `profile` argument (the stored
 * provider setting is passed here) > default `desktop-hub`. Invalid values fall through.
 */
export function resolveClientProfile(explicit?: string | null): AntigravityClientProfile {
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const envProfile = (env.MAPIGATE_ANTIGRAVITY_CLIENT_PROFILE || "").trim();
  if (isValidProfile(envProfile)) return envProfile;
  if (isValidProfile(explicit)) return explicit;
  return DEFAULT_ANTIGRAVITY_CLIENT_PROFILE;
}

/**
 * Resolves the full client build (version + cl) for the selected profile as one atomic unit.
 * The fallback pair is ALWAYS the selected profile's own pair, never the other profile's values.
 */
export function getAntigravityClientBuild(profile?: string | null): AntigravityClientBuild {
  const active = resolveClientProfile(profile);
  const spec = PROFILES[active];
  const env = typeof process !== "undefined" && process.env ? process.env : {};
  const envVersion = (env.MAPIGATE_ANTIGRAVITY_CLIENT_VERSION || "").trim();
  const envCl = (env.MAPIGATE_ANTIGRAVITY_CLIENT_CL || "").trim();
  const detected = getDetectedBuild(active);
  if (envVersion || envCl) {
    return {
      profile: active,
      version: envVersion || detected?.version || spec.fallbackVersion,
      cl: envCl || detected?.cl || spec.fallbackCl,
      source: "config",
    };
  }
  if (detected?.version || detected?.cl) {
    return {
      profile: active,
      version: detected.version || spec.fallbackVersion,
      cl: detected.cl || spec.fallbackCl,
      source: "detected",
    };
  }
  return {
    profile: active,
    version: spec.fallbackVersion,
    cl: spec.fallbackCl,
    source: "fallback",
  };
}

/**
 * User-Agent matching the Go `codeassistclient.userAgent` format (identical for both profiles):
 * `antigravity/hub/<version> (os_type=<os>; arch=<arch>; cl=<cl>; auth_method=oauth)`
 */
export function getAntigravityUserAgent(profile?: string | null): string {
  const { version, cl } = getAntigravityClientBuild(profile);
  const osName = typeof process !== "undefined" && process.platform ? process.platform : "win32";
  const arch = typeof process !== "undefined" && process.arch ? process.arch : "x64";
  const osType = osName === "win32" ? "windows" : osName;
  const goArch = arch === "x64" ? "amd64" : arch;
  return `antigravity/hub/${version} (os_type=${osType}; arch=${goArch}; cl=${cl}; auth_method=oauth)`;
}
