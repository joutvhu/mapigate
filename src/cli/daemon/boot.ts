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

export async function runAutostartBoot(): Promise<boolean> {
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
        return true;
      }
      appendBootLog(
        `Port ${targetPort} on ${targetHost} is already occupied before daemon start; attempting managed takeover/start...`
      );
    }

    const result = await ProcessManager.startDaemon(targetPort, targetHost);
    if (result.success) {
      appendBootLog(
        `Started daemon successfully (PID: ${result.pid ?? "unknown"}, endpoint: ${targetHost}:${targetPort}).`
      );
      return true;
    }

    appendBootLog(`Failed to start daemon on ${targetHost}:${targetPort}: ${result.message}`);
    return false;
  } catch (err: any) {
    appendBootLog(`Unexpected error during autostart boot: ${err?.stack || err?.message || err}`);
    return false;
  } finally {
    try {
      closeDatabase();
    } catch {
      // Ignore cleanup errors
    }
  }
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
  runAutostartBoot()
    .then((ok) => {
      process.exit(ok ? 0 : 1);
    })
    .catch((err) => {
      appendBootLog(`Fatal boot error: ${err?.stack || err?.message || err}`);
      process.exit(1);
    });
}
