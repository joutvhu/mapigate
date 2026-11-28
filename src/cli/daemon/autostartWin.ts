import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { APP_NAME } from "../../shared/constants/index.js";

const WIN_RUN_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run";
const WIN_STARTUP_APPROVED_RUN_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\Run";
const WIN_STARTUP_APPROVED_FOLDER_KEY =
  "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\StartupApproved\\StartupFolder";

export function isIsolatedAutostartDir(): boolean {
  return Boolean(process.env.MAPIGATE_AUTOSTART_DIR?.trim());
}

export function getLegacyWindowsStartupPath(): string | null {
  const appData = process.env.APPDATA;
  if (!appData) return null;
  return path.join(
    appData,
    "Microsoft",
    "Windows",
    "Start Menu",
    "Programs",
    "Startup",
    `${APP_NAME}.vbs`
  );
}

/**
 * Resolve stable per-user directory for the Windows VBS autostart wrapper.
 * Intentionally ignores MAPIGATE_DEV / cwd so dev and prod share the exact same OS startup target.
 */
export function getWindowsVbsPath(): string {
  const customDir = process.env.MAPIGATE_AUTOSTART_DIR?.trim();
  if (customDir) {
    return path.join(path.resolve(customDir), `${APP_NAME}.vbs`);
  }
  const baseDir = process.env.MAPIGATE_DATA_DIR?.trim() || path.join(os.homedir(), ".mapigate");
  return path.join(path.resolve(baseDir), `${APP_NAME}.vbs`);
}

function getWscriptPath(): string {
  const sysRoot = process.env.SystemRoot || "C:\\Windows";
  return path.join(sysRoot, "System32", "wscript.exe");
}

function escapeVbsArg(value: string): string {
  // Inside a VBScript string literal, double quotes are escaped as ""
  return value.replace(/"/g, '""');
}

function unescapeVbsArg(value: string): string {
  return value.replace(/""/g, '"');
}

function encodeUtf16LeWithBom(text: string): Buffer {
  const normalized = text.replace(/\r?\n/g, "\r\n");
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(normalized, "utf16le");
  return Buffer.concat([bom, body]);
}

function readVbsText(filePath: string): string {
  const buf = fs.readFileSync(filePath);
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    return buf.subarray(2).toString("utf16le");
  }
  return buf.toString("utf8");
}

/**
 * Extract the node executable and target script path from a Mapigate VBS launcher.
 * Returns true if both paths are present and exist on disk.
 */
export function hasValidVbsTargets(vbsPath: string): boolean {
  try {
    if (!fs.existsSync(vbsPath)) return false;
    const content = readVbsText(vbsPath);
    const match = content.match(/WshShell\.Run\s+"""(.+?)""\s+""(.+?)""/i);
    if (!match) return false;
    const nodeExe = unescapeVbsArg(match[1]);
    const targetScript = unescapeVbsArg(match[2]);
    return fs.existsSync(nodeExe) && fs.existsSync(targetScript);
  } catch {
    return false;
  }
}

function runRegCommand(args: string[]): string | null {
  try {
    return execFileSync("reg.exe", args, {
      encoding: "utf8",
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
  } catch {
    return null;
  }
}

function queryRegValue(keyPath: string, valueName: string): { type: string; data: string } | null {
  const output = runRegCommand(["query", keyPath, "/v", valueName]);
  if (!output) return null;
  for (const line of output.split(/\r?\n/)) {
    const match = line.match(/^\s*\S+\s+(REG_\w+)\s+(.+)$/);
    if (match) {
      return { type: match[1], data: match[2].trim() };
    }
  }
  return null;
}

function extractQuotedVbsFromRunValue(data: string): string | null {
  const match = data.match(/"([^"]+\.vbs)"\s*$/i);
  return match ? path.resolve(match[1]) : null;
}

function isStartupApprovedDisabled(keyPath: string, valueName: string): boolean {
  const entry = queryRegValue(keyPath, valueName);
  if (!entry || entry.type !== "REG_BINARY") return false;
  const hex = entry.data.replace(/\s+/g, "");
  if (hex.length < 2) return false;
  const firstByte = parseInt(hex.slice(0, 2), 16);
  if (Number.isNaN(firstByte)) return false;
  // Windows StartupApproved: even leading byte (0x02, 0x06) = enabled, odd (0x03, 0x01, 0x05, 0x07) = disabled
  return (firstByte & 1) === 1;
}

export function isWindowsAutoStartEnabled(): boolean {
  const vbsPath = path.resolve(getWindowsVbsPath());

  if (isIsolatedAutostartDir()) {
    return hasValidVbsTargets(vbsPath);
  }

  // Primary check: HKCU\...\Run\Mapigate pointing to a valid VBS script and not disabled in Task Manager
  const runEntry = queryRegValue(WIN_RUN_KEY, APP_NAME);
  if (runEntry) {
    const registeredVbs = extractQuotedVbsFromRunValue(runEntry.data);
    if (
      registeredVbs &&
      registeredVbs.toLowerCase() === vbsPath.toLowerCase() &&
      hasValidVbsTargets(vbsPath) &&
      !isStartupApprovedDisabled(WIN_STARTUP_APPROVED_RUN_KEY, APP_NAME)
    ) {
      return true;
    }
  }

  // Legacy fallback check: Startup folder Mapigate.vbs created by older versions
  const legacyPath = getLegacyWindowsStartupPath();
  if (legacyPath && hasValidVbsTargets(legacyPath)) {
    if (!isStartupApprovedDisabled(WIN_STARTUP_APPROVED_FOLDER_KEY, `${APP_NAME}.vbs`)) {
      return true;
    }
  }

  return false;
}

export function enableWindowsAutoStart(
  nodePath: string,
  scriptPath: string,
  isBootWrapper: boolean
): boolean {
  const vbsPath = getWindowsVbsPath();
  const vbsDir = path.dirname(vbsPath);
  if (!fs.existsSync(vbsDir)) {
    fs.mkdirSync(vbsDir, { recursive: true });
  }

  const argsSuffix = isBootWrapper ? "" : " --tray --daemon";
  const escapedNode = escapeVbsArg(nodePath);
  const escapedScript = escapeVbsArg(scriptPath);
  const vbsContent = [
    "' Mapigate Windows Autostart Entry",
    'Set WshShell = CreateObject("WScript.Shell")',
    `WshShell.Run """${escapedNode}"" ""${escapedScript}""${argsSuffix}", 0, False`,
    "",
  ].join("\r\n");

  fs.writeFileSync(vbsPath, encodeUtf16LeWithBom(vbsContent));

  if (isIsolatedAutostartDir()) {
    return true;
  }

  // Register explicit wscript.exe command in HKCU Run so .vbs file association overrides cannot break startup
  const wscriptExe = getWscriptPath();
  const runValue = `"${wscriptExe}" //B //Nologo "${vbsPath}"`;
  const addResult = runRegCommand([
    "add",
    WIN_RUN_KEY,
    "/v",
    APP_NAME,
    "/t",
    "REG_SZ",
    "/d",
    runValue,
    "/f",
  ]);
  if (addResult === null) {
    return false;
  }

  // Clear any previous Task Manager disabled state
  runRegCommand(["delete", WIN_STARTUP_APPROVED_RUN_KEY, "/v", APP_NAME, "/f"]);
  runRegCommand(["delete", WIN_STARTUP_APPROVED_FOLDER_KEY, "/v", `${APP_NAME}.vbs`, "/f"]);

  // Clean up legacy Startup folder .vbs to prevent duplicate launch or stale path execution
  const legacyPath = getLegacyWindowsStartupPath();
  if (legacyPath && legacyPath !== vbsPath && fs.existsSync(legacyPath)) {
    try {
      fs.unlinkSync(legacyPath);
    } catch {
      // Best-effort cleanup
    }
  }

  return true;
}

export function disableWindowsAutoStart(): boolean {
  const vbsPath = getWindowsVbsPath();
  if (fs.existsSync(vbsPath)) {
    fs.unlinkSync(vbsPath);
  }

  if (isIsolatedAutostartDir()) {
    return true;
  }

  // Also remove any previously registered VBS file referenced by HKCU Run (e.g. legacy dev/custom path)
  const runEntry = queryRegValue(WIN_RUN_KEY, APP_NAME);
  if (runEntry) {
    const registeredVbs = extractQuotedVbsFromRunValue(runEntry.data);
    if (registeredVbs && registeredVbs !== path.resolve(vbsPath) && fs.existsSync(registeredVbs)) {
      try {
        fs.unlinkSync(registeredVbs);
      } catch {
        // Best-effort cleanup
      }
    }
  }

  runRegCommand(["delete", WIN_RUN_KEY, "/v", APP_NAME, "/f"]);
  runRegCommand(["delete", WIN_STARTUP_APPROVED_RUN_KEY, "/v", APP_NAME, "/f"]);

  const legacyPath = getLegacyWindowsStartupPath();
  if (legacyPath && fs.existsSync(legacyPath)) {
    fs.unlinkSync(legacyPath);
  }

  return true;
}
