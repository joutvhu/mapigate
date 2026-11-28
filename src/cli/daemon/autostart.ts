import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getWindowsVbsPath,
  isWindowsAutoStartEnabled,
  enableWindowsAutoStart,
  disableWindowsAutoStart,
} from "./autostartWin.js";
import {
  AUTOSTART_APP_LABEL,
  getMacPlistPath,
  getLinuxDesktopPath,
  isMacAutoStartEnabled,
  enableMacAutoStart,
  disableMacAutoStart,
  isLinuxAutoStartEnabled,
  enableLinuxAutoStart,
  disableLinuxAutoStart,
} from "./autostartUnix.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export { AUTOSTART_APP_LABEL };

export interface AutoStartInfo {
  enabled: boolean;
  platform: NodeJS.Platform;
  targetPath: string | null;
  entryScript: string | null;
}

/**
 * Resolve the target built server entry script (.js) to execute on boot.
 */
export function resolveServerScriptPath(customPath?: string): string | null {
  if (customPath && fs.existsSync(customPath)) {
    return path.resolve(customPath);
  }

  const candidates = [
    path.resolve(__dirname, "../../server/index.js"),
    path.resolve(__dirname, "../server/index.js"),
    path.resolve(process.cwd(), "dist/server/index.js"),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  return null;
}

/**
 * Resolve the boot launcher script (prefers daemon/boot.js wrapper which writes boot logs and checks ports).
 */
export function resolveBootEntry(
  customPath?: string
): { scriptPath: string; isBootWrapper: boolean } | null {
  if (customPath && fs.existsSync(customPath)) {
    const resolved = path.resolve(customPath);
    const isBoot = path.basename(resolved) === "boot.js";
    return { scriptPath: resolved, isBootWrapper: isBoot };
  }

  const bootCandidates = [
    path.resolve(__dirname, "boot.js"),
    path.resolve(process.cwd(), "dist/cli/daemon/boot.js"),
  ];

  for (const candidate of bootCandidates) {
    if (fs.existsSync(candidate)) {
      return { scriptPath: candidate, isBootWrapper: true };
    }
  }

  const serverScript = resolveServerScriptPath();
  if (serverScript) {
    return { scriptPath: serverScript, isBootWrapper: false };
  }

  return null;
}

/**
 * Get OS-specific startup target path.
 */
export function getStartupEntryPath(): string | null {
  const platform = process.platform;
  if (platform === "win32") return getWindowsVbsPath();
  if (platform === "darwin") return getMacPlistPath();
  if (platform === "linux") return getLinuxDesktopPath();
  return null;
}

/**
 * Check if autostart is enabled on the current system.
 */
export function isAutoStartEnabled(): boolean {
  const platform = process.platform;
  try {
    if (platform === "win32") return isWindowsAutoStartEnabled();
    if (platform === "darwin") return isMacAutoStartEnabled();
    if (platform === "linux") return isLinuxAutoStartEnabled();
    return false;
  } catch {
    return false;
  }
}

/**
 * Get comprehensive autostart status info.
 */
export function getAutoStartInfo(): AutoStartInfo {
  const bootEntry = resolveBootEntry();
  return {
    enabled: isAutoStartEnabled(),
    platform: process.platform,
    targetPath: getStartupEntryPath(),
    entryScript: bootEntry?.scriptPath ?? resolveServerScriptPath(),
  };
}

/**
 * Enable autostart on system boot.
 */
export function enableAutoStart(customScriptPath?: string): boolean {
  const platform = process.platform;
  if (!["darwin", "win32", "linux"].includes(platform)) return false;

  try {
    const entry = resolveBootEntry(customScriptPath);
    if (!entry) return false;

    if (platform === "win32") {
      return enableWindowsAutoStart(process.execPath, entry.scriptPath, entry.isBootWrapper);
    }
    if (platform === "darwin") {
      return enableMacAutoStart(process.execPath, entry.scriptPath, entry.isBootWrapper);
    }
    if (platform === "linux") {
      return enableLinuxAutoStart(process.execPath, entry.scriptPath, entry.isBootWrapper);
    }
  } catch (err) {
    console.error("[Autostart] Failed to enable autostart:", err);
  }
  return false;
}

/**
 * Disable autostart on system boot.
 */
export function disableAutoStart(): boolean {
  const platform = process.platform;
  try {
    if (platform === "win32") return disableWindowsAutoStart();
    if (platform === "darwin") return disableMacAutoStart();
    if (platform === "linux") return disableLinuxAutoStart();
  } catch (err) {
    console.error("[Autostart] Failed to disable autostart:", err);
  }
  return false;
}
