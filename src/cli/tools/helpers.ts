import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { DEFAULT_PORT, DEFAULT_BASE_URL, DEFAULT_V1_URL } from "../../shared/constants/network.js";

export { DEFAULT_PORT, DEFAULT_BASE_URL, DEFAULT_V1_URL };

export function home(): string {
  return os.homedir();
}

export function v1(baseUrl: string): string {
  return baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
}

/**
 * Strip UTF-8 BOM, JSONC comments (outside string literals), and trailing commas.
 */
export function stripJsonCommentsAndTrailingCommas(raw: string): string {
  const withoutBom = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let out = "";
  let inString = false;
  let escaped = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = 0; i < withoutBom.length; i++) {
    const ch = withoutBom[i];
    const next = withoutBom[i + 1];

    if (inLineComment) {
      if (ch === "\n") {
        inLineComment = false;
        out += ch;
      }
      continue;
    }

    if (inBlockComment) {
      if (ch === "*" && next === "/") {
        inBlockComment = false;
        i++;
      } else if (ch === "\n") {
        out += ch;
      }
      continue;
    }

    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === "/" && next === "/") {
      inLineComment = true;
      i++;
      continue;
    }

    if (ch === "/" && next === "*") {
      inBlockComment = true;
      i++;
      continue;
    }

    out += ch;
  }

  return out.replace(/("(?:\\.|[^"\\])*")|,(\s*[}\]])/g, (_m, str, tail) => str ?? tail);
}

export function readJsonSafe(file: string): any {
  try {
    if (!fs.existsSync(file)) return null;
    const raw = fs.readFileSync(file, "utf8");
    return JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  } catch {
    return null;
  }
}

/**
 * Read an existing JSON config file for mutation.
 * Returns `{}` if the file does not exist; throws if the file exists but is invalid JSON
 * or not a plain object, preventing silent overwrites of user configuration.
 */
export function readJsonForUpdate(file: string): Record<string, any> {
  if (!fs.existsSync(file)) return {};
  const raw = fs.readFileSync(file, "utf8");
  const stripped = stripJsonCommentsAndTrailingCommas(raw).trim();
  if (!stripped) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripped);
  } catch (err: any) {
    throw new Error(`Invalid JSON in ${file}: ${err?.message || err}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Expected a JSON object in ${file}`);
  }
  return parsed as Record<string, any>;
}

function renameWithRetrySync(src: string, dest: string): void {
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err: any) {
      if (!retryCodes.has(err?.code) || attempt === 2) throw err;
      try {
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 15 * (attempt + 1));
      } catch {
        // Fallback if SharedArrayBuffer is unavailable
      }
    }
  }
}

async function renameWithRetryAsync(src: string, dest: string): Promise<void> {
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await fsp.rename(src, dest);
      return;
    } catch (err: any) {
      if (!retryCodes.has(err?.code) || attempt === 2) throw err;
      await new Promise((r) => setTimeout(r, 15 * (attempt + 1)));
    }
  }
}

export function atomicWriteFileSync(file: string, content: string): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const tempFile = path.join(
    dir,
    `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  let fd: number | undefined;
  try {
    fd = fs.openSync(tempFile, "w", 0o600);
    fs.writeFileSync(fd, content, { encoding: "utf8" });
    try {
      fs.fsyncSync(fd);
    } catch {
      // Some filesystems do not support fsync on regular files
    }
    fs.closeSync(fd);
    fd = undefined;
    renameWithRetrySync(tempFile, file);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    try {
      if (fs.existsSync(tempFile)) fs.unlinkSync(tempFile);
    } catch {}
    throw err;
  }
}

export async function atomicWriteFileAsync(file: string, content: string): Promise<void> {
  const dir = path.dirname(file);
  await fsp.mkdir(dir, { recursive: true });
  const tempFile = path.join(
    dir,
    `.${path.basename(file)}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`
  );
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(tempFile, "w", 0o600);
    await handle.writeFile(content, "utf8");
    try {
      await handle.sync();
    } catch {
      // Ignore fsync unsupported errors
    }
    await handle.close();
    handle = undefined;
    await renameWithRetryAsync(tempFile, file);
  } catch (err) {
    if (handle !== undefined) {
      try {
        await handle.close();
      } catch {}
    }
    try {
      await fsp.unlink(tempFile);
    } catch {}
    throw err;
  }
}

export function ensureBackup(file: string): void {
  const dir = path.dirname(file);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  const backup = `${file}.bak-mapigate`;
  if (fs.existsSync(file) && !fs.existsSync(backup)) {
    try {
      fs.copyFileSync(file, backup);
    } catch {
      // ignore
    }
  }
}

export function writeJsonSafe(file: string, data: any): void {
  ensureBackup(file);
  atomicWriteFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

export function rewriteFileSafe(file: string, content: string): void {
  atomicWriteFileSync(file, content);
}

export function pruneTomlSection(tomlText: string, sectionHeader: string): string {
  const lines = tomlText.split(/\r?\n/);
  const result: string[] = [];
  let inSection = false;

  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("[") && trimmed.endsWith("]") && !line.slice(0, line.indexOf("[")).includes("=")) {
      const header = trimmed.slice(1, -1).trim();
      if (header === sectionHeader) {
        inSection = true;
        continue;
      } else {
        inSection = false;
      }
    }
    if (!inSection) {
      result.push(line);
    }
  }

  return result.join("\n");
}
