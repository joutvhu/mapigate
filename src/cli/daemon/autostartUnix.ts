import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync, execFileSync } from "node:child_process";
import { APP_NAME, MAPIGATE_LOG_FILE } from "../../shared/constants/index.js";
import { isIsolatedAutostartDir } from "./autostartWin.js";

export const AUTOSTART_APP_LABEL = "com.mapigate.autostart";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function getStableUserLogPath(): string {
  const baseDir = process.env.MAPIGATE_DATA_DIR?.trim() || path.join(os.homedir(), ".mapigate");
  return path.join(path.resolve(baseDir), MAPIGATE_LOG_FILE);
}

function getMacGuiDomain(): string | null {
  if (typeof process.getuid === "function") {
    return `gui/${process.getuid()}`;
  }
  return null;
}

export function getMacPlistPath(): string {
  const customDir = process.env.MAPIGATE_AUTOSTART_DIR?.trim();
  const dir = customDir
    ? path.resolve(customDir)
    : path.join(os.homedir(), "Library", "LaunchAgents");
  return path.join(dir, `${AUTOSTART_APP_LABEL}.plist`);
}

export function getLinuxDesktopPath(): string {
  const customDir = process.env.MAPIGATE_AUTOSTART_DIR?.trim();
  const dir = customDir
    ? path.resolve(customDir)
    : path.join(os.homedir(), ".config", "autostart");
  return path.join(dir, `${APP_NAME.toLowerCase()}.desktop`);
}

export function isMacAutoStartEnabled(): boolean {
  const targetPath = getMacPlistPath();
  if (!fs.existsSync(targetPath)) return false;
  if (isIsolatedAutostartDir()) return true;

  const domain = getMacGuiDomain();
  if (domain) {
    try {
      execFileSync("launchctl", ["print", `${domain}/${AUTOSTART_APP_LABEL}`], {
        stdio: ["ignore", "ignore", "ignore"],
        timeout: 3000,
      });
      return true;
    } catch {
      // Fallback to legacy launchctl list below
    }
  }
  try {
    execFileSync("launchctl", ["list", AUTOSTART_APP_LABEL], {
      stdio: ["ignore", "ignore", "ignore"],
      timeout: 3000,
    });
    return true;
  } catch {
    return false;
  }
}

function isAgentSelfMacOS(): boolean {
  try {
    const output = execFileSync("launchctl", ["list", AUTOSTART_APP_LABEL], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3000,
    });
    const match = output.match(/"PID"\s*=\s*(\d+)/);
    return Boolean(match && parseInt(match[1], 10) === process.pid);
  } catch {
    return false;
  }
}

export function enableMacAutoStart(
  nodePath: string,
  scriptPath: string,
  isBootWrapper: boolean
): boolean {
  const targetPath = getMacPlistPath();
  const launchAgentsDir = path.dirname(targetPath);
  if (!fs.existsSync(launchAgentsDir)) {
    fs.mkdirSync(launchAgentsDir, { recursive: true });
  }

  const launchPath = `${path.dirname(nodePath)}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
  const logPath = getStableUserLogPath();
  const programArgs = isBootWrapper
    ? [nodePath, scriptPath]
    : [nodePath, scriptPath, "--tray", "--daemon"];
  const argsXml = programArgs.map((arg) => `        <string>${escapeXml(arg)}</string>`).join("\n");

  const plistContent = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
    <key>Label</key>
    <string>${AUTOSTART_APP_LABEL}</string>
    <key>ProgramArguments</key>
    <array>
${argsXml}
    </array>
    <key>EnvironmentVariables</key>
    <dict>
        <key>PATH</key>
        <string>${escapeXml(launchPath)}</string>
        <key>MAPIGATE_DAEMON</key>
        <string>1</string>
        <key>MAPIGATE_TRAY</key>
        <string>1</string>
    </dict>
    <key>StandardOutPath</key>
    <string>${escapeXml(logPath)}</string>
    <key>StandardErrorPath</key>
    <string>${escapeXml(logPath)}</string>
    <key>RunAtLoad</key>
    <true/>
    <key>KeepAlive</key>
    <false/>
</dict>
</plist>`;

  fs.writeFileSync(targetPath, plistContent, "utf8");

  if (isIsolatedAutostartDir() || isAgentSelfMacOS()) {
    return true;
  }

  const domain = getMacGuiDomain();
  if (domain) {
    try {
      execFileSync("launchctl", ["bootout", `${domain}/${AUTOSTART_APP_LABEL}`], { stdio: "ignore" });
    } catch {
      // ignore
    }
    try {
      execFileSync("launchctl", ["bootstrap", domain, targetPath], { stdio: "ignore" });
      return true;
    } catch {
      // Fall through to legacy load/unload
    }
  }

  try {
    execSync(`launchctl unload "${targetPath}"`, { stdio: "ignore" });
  } catch {
    // ignore
  }
  try {
    execSync(`launchctl load -w "${targetPath}"`, { stdio: "ignore" });
  } catch {
    // ignore
  }
  return true;
}

export function disableMacAutoStart(): boolean {
  const targetPath = getMacPlistPath();
  if (!isIsolatedAutostartDir() && !isAgentSelfMacOS()) {
    const domain = getMacGuiDomain();
    let bootedOut = false;
    if (domain) {
      try {
        execFileSync("launchctl", ["bootout", `${domain}/${AUTOSTART_APP_LABEL}`], { stdio: "ignore" });
        bootedOut = true;
      } catch {
        // ignore
      }
    }
    if (!bootedOut) {
      try {
        execSync(`launchctl unload "${targetPath}"`, { stdio: "ignore" });
      } catch {
        // ignore
      }
    }
  }

  if (fs.existsSync(targetPath)) {
    fs.unlinkSync(targetPath);
  }
  return true;
}

export function isLinuxAutoStartEnabled(): boolean {
  const targetPath = getLinuxDesktopPath();
  try {
    if (!fs.existsSync(targetPath)) return false;
    const content = fs.readFileSync(targetPath, "utf8");
    const execLine = content.split(/\r?\n/).find((line) => line.startsWith("Exec="));
    if (!execLine) return false;
    const match = execLine.match(/^Exec=(?:"([^"]+)"|(\S+))\s+"([^"]+)"/);
    if (!match) return false;
    const nodeExe = match[1] || match[2];
    const scriptPath = match[3];
    return fs.existsSync(nodeExe) && fs.existsSync(scriptPath);
  } catch {
    return false;
  }
}

export function enableLinuxAutoStart(
  nodePath: string,
  scriptPath: string,
  isBootWrapper: boolean
): boolean {
  const targetPath = getLinuxDesktopPath();
  const autostartDir = path.dirname(targetPath);
  if (!fs.existsSync(autostartDir)) {
    fs.mkdirSync(autostartDir, { recursive: true });
  }

  const argsSuffix = isBootWrapper ? "" : " --tray --daemon";
  const desktopContent = `[Desktop Entry]
Type=Application
Name=${APP_NAME}
Comment=Mapigate AI Gateway & Token Optimizer
Exec="${nodePath}" "${scriptPath}"${argsSuffix}
Hidden=false
NoDisplay=false
X-GNOME-Autostart-enabled=true
`;

  fs.writeFileSync(targetPath, desktopContent, "utf8");
  return true;
}

export function disableLinuxAutoStart(): boolean {
  const targetPath = getLinuxDesktopPath();
  if (fs.existsSync(targetPath)) {
    fs.unlinkSync(targetPath);
  }
  return true;
}
