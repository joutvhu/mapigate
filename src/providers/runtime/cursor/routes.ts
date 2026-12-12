import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Router } from "express";
import { ProviderRepository } from "../../../storage/repositories/providerRepo.js";
import { OAuthHandlerRegistry } from "../../core/oauthRegistry.js";
import type {
  ProviderOAuthHandler,
  IdeAutoImportResult,
  OAuthRefreshTokenParams,
  OAuthRefreshTokenResult,
} from "../../core/oauthTypes.js";
import { parseJwtPayload } from "../../../shared/utils/jwt.js";
import { isCursorSafeStorageValue, resolveCursorAccessToken } from "./cursorSafeStorage.js";

export function getCursorCandidatePaths(): string[] {
  const home = os.homedir();
  const platform = process.platform;

  if (platform === "darwin") {
    return [
      path.join(home, "Library", "Application Support", "Cursor", "User", "globalStorage", "state.vscdb"),
      path.join(home, "Library", "Application Support", "Cursor - Insiders", "User", "globalStorage", "state.vscdb"),
    ];
  }

  if (platform === "win32") {
    const appData = process.env.APPDATA || path.join(home, "AppData", "Roaming");
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return [
      path.join(appData, "Cursor", "User", "globalStorage", "state.vscdb"),
      path.join(appData, "Cursor - Insiders", "User", "globalStorage", "state.vscdb"),
      path.join(localAppData, "Cursor", "User", "globalStorage", "state.vscdb"),
      path.join(localAppData, "Programs", "Cursor", "User", "globalStorage", "state.vscdb"),
    ];
  }

  return [
    path.join(home, ".config", "Cursor", "User", "globalStorage", "state.vscdb"),
    path.join(home, ".config", "cursor", "User", "globalStorage", "state.vscdb"),
  ];
}

export function extractCursorTokens(dbPath: string): {
  accessToken: string | null;
  machineId: string | null;
  email: string | null;
} {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const query = (key: string): string | null => {
      try {
        const stmt = db.prepare("SELECT value FROM itemTable WHERE key = ? LIMIT 1");
        const row = stmt.get(key) as any;
        return row?.value || null;
      } catch {
        return null;
      }
    };

    const normalize = (val: any): string | null => {
      if (typeof val !== "string") return null;
      try {
        const p = JSON.parse(val);
        return typeof p === "string" ? p : val;
      } catch {
        return val;
      }
    };

    let accessToken: string | null = null;
    for (const k of ["cursorAuth/accessToken", "cursorAuth/token"]) {
      const r = query(k);
      if (r) {
        accessToken = normalize(r);
        if (accessToken) break;
      }
    }

    let machineId: string | null = null;
    for (const k of ["storage.serviceMachineId", "storage.machineId", "telemetry.machineId"]) {
      const r = query(k);
      if (r) {
        machineId = normalize(r);
        if (machineId) break;
      }
    }

    const email = normalize(query("cursorAuth/cachedEmail"));

    return { accessToken, machineId, email };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

function extractCursorJwtMeta(token: string): { expiresAt?: number; email?: string } {
  const clean = token.includes("::") ? token.split("::")[1] : token;
  const payload = parseJwtPayload<{ exp?: number; email?: string }>(clean);
  if (!payload) return {};
  const expiresAt = typeof payload.exp === "number" && Number.isFinite(payload.exp) ? payload.exp * 1000 : undefined;
  const email = typeof payload.email === "string" && payload.email.trim() ? payload.email.trim() : undefined;
  return { expiresAt, email };
}

export async function autoImport(): Promise<IdeAutoImportResult> {
  const candidatePaths = getCursorCandidatePaths();
  let foundDbPath: string | null = null;

  for (const p of candidatePaths) {
    if (fs.existsSync(p)) {
      foundDbPath = p;
      break;
    }
  }

  if (!foundDbPath) {
    return {
      found: false,
      error: "Cursor database state.vscdb not found. Ensure Cursor IDE is installed and logged in.",
    };
  }

  try {
    const tokens = extractCursorTokens(foundDbPath);
    if (!tokens.accessToken) {
      return {
        found: false,
        error: "Cursor session token not found in state.vscdb. Please log into Cursor IDE.",
      };
    }

    let accessToken: string;
    try {
      accessToken = await resolveCursorAccessToken(tokens.accessToken, { dbPath: foundDbPath });
    } catch (decryptErr: any) {
      return {
        found: false,
        error: `Found encrypted Cursor token (${tokens.accessToken.slice(0, 24)}...) in state.vscdb, but could not decrypt it: ${decryptErr?.message || String(decryptErr)}`,
      };
    }

    return {
      found: true,
      accessToken,
      machineId: tokens.machineId || "desktop-cursor-client",
      ...(tokens.email ? { email: tokens.email } : {}),
    };
  } catch (err: any) {
    return {
      found: false,
      error: err.message || "Could not read Cursor IDE database",
    };
  }
}

export async function importAccount(params: {
  accessToken: string;
  machineId?: string;
  name?: string;
}): Promise<{ success: boolean; id?: string; name?: string; error?: string }> {
  const rawToken = typeof params.accessToken === "string" ? params.accessToken.trim() : "";
  if (!rawToken) {
    return { success: false, error: "Access token is required" };
  }

  let resolvedToken: string;
  try {
    resolvedToken = await resolveCursorAccessToken(rawToken);
  } catch (err: any) {
    return {
      success: false,
      error: `Failed to decrypt Cursor safe-storage access token: ${err?.message || String(err)}`,
    };
  }

  const jwtMeta = extractCursorJwtMeta(resolvedToken);
  ProviderRepository.ensureProviderExists("cursor");
  const accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
  const accountName = params.name || "Cursor Desktop Account";

  ProviderRepository.addAccount({
    id: accountId,
    providerId: "cursor",
    name: accountName,
    rawApiKey: resolvedToken,
    providerSpecificData: {
      accessToken: resolvedToken,
      machineId: params.machineId || "desktop-cursor-client",
      ...(jwtMeta.expiresAt ? { expiresAt: jwtMeta.expiresAt } : {}),
      ...(jwtMeta.email ? { email: jwtMeta.email } : {}),
    },
  });

  return { success: true, id: accountId, name: accountName };
}

export async function refreshCursorToken(
  params: OAuthRefreshTokenParams
): Promise<OAuthRefreshTokenResult | null> {
  const rawCandidate = String(
    params.rawApiKey || params.providerSpecificData?.accessToken || ""
  ).trim();

  if (isCursorSafeStorageValue(rawCandidate)) {
    try {
      const decrypted = await resolveCursorAccessToken(rawCandidate);
      const jwtMeta = extractCursorJwtMeta(decrypted);
      if (decrypted && (!jwtMeta.expiresAt || jwtMeta.expiresAt > Date.now() + 60_000)) {
        const expiresAt = jwtMeta.expiresAt || Date.now() + 86400 * 1000;
        return {
          accessToken: decrypted,
          expiresAt,
          expiresIn: Math.max(60, Math.floor((expiresAt - Date.now()) / 1000)),
          providerSpecificData: {
            ...(params.providerSpecificData || {}),
            accessToken: decrypted,
            expiresAt,
          },
        };
      }
    } catch {
      // Fall through to re-importing from local Cursor IDE database
    }
  }

  const imported = await autoImport();
  if (!imported.found || !imported.accessToken) {
    return null;
  }

  const jwtMeta = extractCursorJwtMeta(imported.accessToken);
  const expiresAt = jwtMeta.expiresAt || Date.now() + 86400 * 1000;
  return {
    accessToken: imported.accessToken,
    expiresAt,
    expiresIn: Math.max(60, Math.floor((expiresAt - Date.now()) / 1000)),
    providerSpecificData: {
      ...(params.providerSpecificData || {}),
      accessToken: imported.accessToken,
      machineId: imported.machineId || params.providerSpecificData?.machineId || "desktop-cursor-client",
      expiresAt,
      ...(jwtMeta.email || imported.email ? { email: jwtMeta.email || imported.email } : {}),
    },
  };
}

export const cursorOAuthHandler: ProviderOAuthHandler = {
  id: "cursor",
  autoImport,
  importAccount,
  refreshToken: refreshCursorToken,
};

export function registerRoutes(router: Router): void {
  OAuthHandlerRegistry.register("cursor", cursorOAuthHandler);

  router.get("/cursor/auto-import", async (_req, res) => {
    try {
      res.json(await cursorOAuthHandler.autoImport!());
    } catch (err: any) {
      res.json({ found: false, error: err.message || "Could not read Cursor IDE database" });
    }
  });

  router.post("/cursor/import", async (req, res) => {
    const { accessToken, machineId, name } = req.body;
    if (!accessToken) return res.status(400).json({ error: "Access token is required" });
    try {
      const result = await cursorOAuthHandler.importAccount!({ accessToken, machineId, name });
      if (!result.success) return res.status(400).json({ error: result.error || "Failed to import Cursor account" });
      res.json({ success: true, id: result.id, name: result.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to import Cursor account" });
    }
  });
}
