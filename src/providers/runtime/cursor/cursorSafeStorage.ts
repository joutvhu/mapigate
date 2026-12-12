import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";

export const CURSOR_SAFE_STORAGE_PREFIX = "cursor-safe-storage:v1:";

const DPAPI_PREFIX = "DPAPI";
const AES_GCM_IV_LENGTH = 12;
const AES_GCM_TAG_LENGTH = 16;
const CHROMIUM_PREFIX_LENGTH = 3;
const MASTER_KEY_CACHE_MAX = 10;

const masterKeyCache = new Map<string, Buffer>();

export interface DecryptCursorSafeStorageOptions {
  dbPath?: string;
  localStatePath?: string;
  platform?: NodeJS.Platform;
  dpapiUnprotect?: (blob: Buffer) => Promise<Buffer> | Buffer;
  keychainLookup?: (service: string) => Promise<string> | string;
}

export function isCursorSafeStorageValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(CURSOR_SAFE_STORAGE_PREFIX);
}

export function clearCursorMasterKeyCache(): void {
  masterKeyCache.clear();
}

export function getCursorLocalStateCandidatePaths(dbPath?: string): string[] {
  const candidates: string[] = [];

  if (dbPath) {
    // Standard layout: <UserData>/User/globalStorage/state.vscdb -> <UserData>/Local State
    candidates.push(path.resolve(path.dirname(dbPath), "..", "..", "Local State"));
  }

  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
  const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");

  candidates.push(
    path.join(appData, "Cursor", "Local State"),
    path.join(appData, "Cursor - Insiders", "Local State"),
    path.join(localAppData, "Cursor", "Local State"),
    path.join(localAppData, "Programs", "Cursor", "Local State")
  );

  return Array.from(new Set(candidates));
}

function execFileAsync(
  command: string,
  args: string[],
  stdinInput?: string
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { windowsHide: true, timeout: 10_000, maxBuffer: 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          const enriched: any = err;
          enriched.stderr = stderr;
          reject(enriched);
          return;
        }
        resolve({ stdout: String(stdout || ""), stderr: String(stderr || "") });
      }
    );

    if (stdinInput !== undefined && child.stdin) {
      child.stdin.end(stdinInput);
    }
  });
}

export async function unprotectWindowsDpapi(blob: Buffer): Promise<Buffer> {
  const psScript = [
    "$ErrorActionPreference = 'Stop'",
    "Add-Type -AssemblyName System.Security",
    "$b64 = [Console]::In.ReadLine()",
    "$bytes = [Convert]::FromBase64String($b64)",
    "$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::Out.Write([Convert]::ToBase64String($plain))",
  ].join("; ");

  const input = `${blob.toString("base64")}\n`;
  let out: { stdout: string; stderr: string };
  try {
    out = await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], input);
  } catch (err: any) {
    if (err?.code === "ENOENT") {
      out = await execFileAsync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", psScript], input);
    } else {
      throw new Error(`Windows DPAPI unprotect failed: ${err?.stderr?.trim() || err?.message || String(err)}`);
    }
  }

  const trimmed = out.stdout.trim();
  if (!trimmed) {
    throw new Error("Windows DPAPI unprotect returned empty output");
  }
  return Buffer.from(trimmed, "base64");
}

async function resolveWindowsMasterKey(
  options: DecryptCursorSafeStorageOptions
): Promise<Buffer> {
  const candidates = options.localStatePath
    ? [options.localStatePath]
    : getCursorLocalStateCandidatePaths(options.dbPath);

  const localStatePath = candidates.find((p) => fs.existsSync(p));
  if (!localStatePath) {
    throw new Error("Cursor Local State file not found to resolve os_crypt master key");
  }

  const rawJson = fs.readFileSync(localStatePath, "utf8");
  const parsed = JSON.parse(rawJson) as { os_crypt?: { encrypted_key?: string } };
  const encryptedKeyB64 = parsed?.os_crypt?.encrypted_key;
  if (!encryptedKeyB64 || typeof encryptedKeyB64 !== "string") {
    throw new Error("os_crypt.encrypted_key not found in Cursor Local State");
  }

  const keyHash = crypto.createHash("sha256").update(encryptedKeyB64).digest("hex");
  const cacheKey = `${localStatePath}::${keyHash}`;
  const cached = masterKeyCache.get(cacheKey);
  if (cached) {
    return cached;
  }

  const rawKey = Buffer.from(encryptedKeyB64, "base64");
  if (rawKey.length <= DPAPI_PREFIX.length || rawKey.subarray(0, DPAPI_PREFIX.length).toString("latin1") !== DPAPI_PREFIX) {
    throw new Error("Unsupported Cursor Local State os_crypt.encrypted_key format");
  }

  const dpapiBlob = rawKey.subarray(DPAPI_PREFIX.length);
  const unprotect = options.dpapiUnprotect || unprotectWindowsDpapi;
  const masterKey = Buffer.from(await unprotect(dpapiBlob));

  if (masterKeyCache.size >= MASTER_KEY_CACHE_MAX) {
    const oldest = masterKeyCache.keys().next().value;
    if (oldest) masterKeyCache.delete(oldest);
  }
  masterKeyCache.set(cacheKey, masterKey);
  return masterKey;
}

export function decryptChromiumAesGcm(payload: Buffer, masterKey: Buffer): string {
  const minLength = CHROMIUM_PREFIX_LENGTH + AES_GCM_IV_LENGTH + AES_GCM_TAG_LENGTH;
  if (payload.length < minLength) {
    throw new Error("Encrypted Cursor token payload is truncated");
  }
  const nonce = payload.subarray(CHROMIUM_PREFIX_LENGTH, CHROMIUM_PREFIX_LENGTH + AES_GCM_IV_LENGTH);
  const ciphertext = payload.subarray(CHROMIUM_PREFIX_LENGTH + AES_GCM_IV_LENGTH, payload.length - AES_GCM_TAG_LENGTH);
  const authTag = payload.subarray(payload.length - AES_GCM_TAG_LENGTH);

  const decipher = crypto.createDecipheriv("aes-256-gcm", masterKey, nonce);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
}

function decryptChromiumAesCbc(payload: Buffer, password: string, iterations: number): string {
  if (payload.length <= CHROMIUM_PREFIX_LENGTH) {
    throw new Error("Encrypted Cursor token payload is truncated");
  }
  const key = crypto.pbkdf2Sync(password, "saltysalt", iterations, 16, "sha1");
  const iv = Buffer.alloc(16, 0x20);
  const decipher = crypto.createDecipheriv("aes-128-cbc", key, iv);
  return Buffer.concat([decipher.update(payload.subarray(CHROMIUM_PREFIX_LENGTH)), decipher.final()]).toString("utf8");
}

async function lookupMacOsKeychain(service: string): Promise<string> {
  const { stdout } = await execFileAsync("security", ["find-generic-password", "-w", "-s", service]);
  return stdout.trim();
}

async function lookupLinuxSecretTool(application: string): Promise<string> {
  const { stdout } = await execFileAsync("secret-tool", ["lookup", "application", application]);
  return stdout.trim();
}

export async function decryptCursorSafeStorage(
  value: string,
  options: DecryptCursorSafeStorageOptions = {}
): Promise<string> {
  if (!isCursorSafeStorageValue(value)) {
    return value;
  }

  const encoded = value.slice(CURSOR_SAFE_STORAGE_PREFIX.length).trim();
  if (!encoded) {
    throw new Error("Empty cursor-safe-storage payload");
  }

  const payload = Buffer.from(encoded, "base64");
  const prefix = payload.subarray(0, CHROMIUM_PREFIX_LENGTH).toString("latin1");
  const platform = options.platform || process.platform;

  if (platform === "win32") {
    if (prefix !== "v10" && prefix !== "v11") {
      throw new Error(`Unsupported Windows safeStorage ciphertext prefix: ${prefix || "unknown"}`);
    }
    const masterKey = await resolveWindowsMasterKey(options);
    return decryptChromiumAesGcm(payload, masterKey);
  }

  if (platform === "darwin") {
    if (prefix !== "v10") {
      throw new Error(`Unsupported macOS safeStorage ciphertext prefix: ${prefix || "unknown"}`);
    }
    const isInsiders = Boolean(options.dbPath?.includes("Cursor - Insiders"));
    const serviceName = isInsiders ? "Cursor - Insiders Safe Storage" : "Cursor Safe Storage";
    const lookup = options.keychainLookup || lookupMacOsKeychain;
    const password = await lookup(serviceName);
    if (!password) {
      throw new Error(`macOS Keychain entry "${serviceName}" is empty or unavailable`);
    }
    return decryptChromiumAesCbc(payload, password, 1003);
  }

  if (prefix === "v10") {
    return decryptChromiumAesCbc(payload, "peanuts", 1);
  }

  if (prefix === "v11") {
    const lookup = options.keychainLookup || lookupLinuxSecretTool;
    let password = "";
    for (const appName of ["Cursor", "cursor"]) {
      try {
        password = await lookup(appName);
        if (password) break;
      } catch {}
    }
    if (!password) {
      throw new Error("Linux secret-tool could not retrieve Cursor Safe Storage password");
    }
    return decryptChromiumAesCbc(payload, password, 1);
  }

  throw new Error(`Unsupported safeStorage ciphertext prefix "${prefix || "unknown"}" on ${platform}`);
}

export async function resolveCursorAccessToken(
  rawToken: string,
  options: DecryptCursorSafeStorageOptions = {}
): Promise<string> {
  const trimmed = String(rawToken || "").trim();
  if (!trimmed) return "";
  if (isCursorSafeStorageValue(trimmed)) {
    return decryptCursorSafeStorage(trimmed, options);
  }
  return trimmed;
}
