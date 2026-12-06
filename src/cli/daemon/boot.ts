import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  APP_NAME,
  DEFAULT_HOST,
  DEFAULT_PORT,
  MAPIGATE_LOG_FILE,
  getDefaultDataDir,
  isTestEnvironment,
} from "../../shared/constants/index.js";
import { SettingsRepository } from "../../storage/repositories/settingsRepo.js";
import { closeDatabase } from "../../storage/database.js";
import { ProcessManager } from "./processManager.js";
import { PortHelper } from "./portHelper.js";
import { PidFileManager } from "./pidFile.js";

function appendBootLog(message: string): void {
  try {
    const dataDir = getDefaultDataDir();
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const logPath = path.join(dataDir, MAPIGATE_LOG_FILE);
    const timestamp = new Date().toISOString();
    fs.appendFileSync(logPath, `[${timestamp}] [Autostart] ${message}\n`, "utf8");
  } catch {
    // Fail-open: logging must never block boot
  }
}

function redirectStdioToLogFile(): void {
  // launchd on macOS already redirects stdout/stderr to server.log via plist
  if (process.platform === "darwin") return;
  try {
    const dataDir = getDefaultDataDir();
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    const logPath = path.join(dataDir, MAPIGATE_LOG_FILE);
    const logFd = fs.openSync(logPath, "a");

    const writeToLog = (
      chunk: string | Uint8Array,
      encoding?: BufferEncoding | ((err?: Error | null) => void),
      cb?: (err?: Error | null) => void
    ): boolean => {
      try {
        const buf =
          typeof chunk === "string"
            ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8")
            : Buffer.from(chunk);
        fs.writeSync(logFd, buf);
      } catch {
        // Fail-open
      }
      const callback = typeof encoding === "function" ? encoding : cb;
      if (callback) callback(null);
      return true;
    };

    process.stdout.write = writeToLog as typeof process.stdout.write;
    process.stderr.write = writeToLog as typeof process.stderr.write;
  } catch {
    // Fail-open
  }
}

async function isMapigateHealthy(port: number, host: string): Promise<boolean> {
  const probeHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1200);
    const res = await fetch(`http://${probeHost}:${port}/health`, {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return false;
    const data = (await res.json().catch(() => null)) as { app?: string } | null;
    return data?.app === APP_NAME;
  } catch {
    return false;
  }
}

interface BootOutcome {
  ok: boolean;
  startedInProcess: boolean;
}

async function bootAutostart(options: { inProcess?: boolean } = {}): Promise<BootOutcome> {
  const inProcess = Boolean(options.inProcess);
  appendBootLog(`Booting ${APP_NAME} gateway daemon...`);

  try {
    let port = Number(process.env.PORT) || 0;
    let host = process.env.HOST || "";
    if (!port || !host) {
      try {
        const endpoint = SettingsRepository.getEndpointSettings();
        if (!port && endpoint?.port) {
          port = endpoint.port;
        }
        if (!host && endpoint?.host) {
          host = endpoint.host;
        }
      } catch (err: any) {
        appendBootLog(
          `Warning: could not read endpoint settings from DB (${err?.message || err}); using defaults`
        );
      } finally {
        try {
          closeDatabase();
        } catch {
          // Ignore cleanup errors
        }
      }
    }
    const targetPort = port || DEFAULT_PORT;
    const targetHost = host || DEFAULT_HOST;

    const alreadyListening = await ProcessManager.isServerListening(targetPort, targetHost);
    if (alreadyListening) {
      const healthy = await isMapigateHealthy(targetPort, targetHost);
      if (healthy) {
        appendBootLog(
          `${APP_NAME} is already running on ${targetHost}:${targetPort}; skipping duplicate launch.`
        );
        return { ok: true, startedInProcess: false };
      }
      appendBootLog(
        `Port ${targetPort} on ${targetHost} is already occupied before daemon start; attempting managed takeover/start...`
      );
    }

    if (inProcess) {
      if (alreadyListening) {
        const orphanPids = PortHelper.getAllPidsOnPort(targetPort);
        if (orphanPids.length > 0) {
          PortHelper.cleanPort(targetPort);
          await PortHelper.waitForPortRelease(targetPort, 3000, targetHost);
        }
        if (PidFileManager.readPid()) {
          PidFileManager.removePid();
        }
        if (await ProcessManager.isServerListening(targetPort, targetHost)) {
          appendBootLog(
            `Port ${targetPort} is in use by an orphan process (${orphanPids.join(", ") || "unknown"}) and could not be released.`
          );
          return { ok: false, startedInProcess: false };
        }
      }

      redirectStdioToLogFile();
      process.env.PORT = String(targetPort);
      process.env.HOST = targetHost;
      process.env.MAPIGATE_DAEMON = "1";
      process.env.MAPIGATE_TRAY = "1";
      process.env.MAPIGATE_AUTOSTART_BOOT = "1";

      appendBootLog(`Starting gateway in-process (PID: ${process.pid}, endpoint: ${targetHost}:${targetPort}).`);
      await import("../../server/index.js");
      return { ok: true, startedInProcess: true };
    }

    const result = await ProcessManager.startDaemon(targetPort, targetHost);
    if (result.success) {
      appendBootLog(
        `Started daemon successfully (PID: ${result.pid ?? "unknown"}, endpoint: ${targetHost}:${targetPort}).`
      );
      return { ok: true, startedInProcess: false };
    }

    appendBootLog(`Failed to start daemon on ${targetHost}:${targetPort}: ${result.message}`);
    return { ok: false, startedInProcess: false };
  } catch (err: any) {
    appendBootLog(`Unexpected error during autostart boot: ${err?.stack || err?.message || err}`);
    return { ok: false, startedInProcess: false };
  } finally {
    if (!inProcess) {
      try {
        closeDatabase();
      } catch {
        // Ignore cleanup errors
      }
    }
  }
}

export async function runAutostartBoot(): Promise<boolean> {
  const outcome = await bootAutostart({ inProcess: false });
  return outcome.ok;
}

const isDirectExecution = (() => {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  } catch {
    return false;
  }
})();

if (isDirectExecution && !isTestEnvironment()) {
  bootAutostart({ inProcess: true })
    .then((outcome) => {
      if (!outcome.ok) {
        process.exit(1);
      }
      if (!outcome.startedInProcess) {
        process.exit(0);
      }
    })
    .catch((err) => {
      appendBootLog(`Fatal boot error: ${err?.stack || err?.message || err}`);
      process.exit(1);
    });
}
