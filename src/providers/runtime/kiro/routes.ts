import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import type { Router } from "express";
import { ProviderRepository } from "../../../storage/repositories/providerRepo.js";
import { OAuthHandlerRegistry } from "../../core/oauthRegistry.js";
import type {
  ProviderOAuthHandler,
  IdeAutoImportResult,
  OAuthRefreshTokenParams,
  OAuthRefreshTokenResult,
} from "../../core/oauthTypes.js";
import { importExternalIdpAccount } from "./externalIdp.js";
import { requestKiroDeviceCode, pollKiroDeviceToken } from "./deviceFlow.js";
import { KIRO_DEFAULT_REGION, KIRO_USER_AGENT } from "./constants.js";

export function scanAwsSsoCache(): IdeAutoImportResult {
  const cachePath = path.join(os.homedir(), ".aws", "sso", "cache");
  if (!fs.existsSync(cachePath)) {
    return {
      found: false,
      error: "AWS SSO cache not found at ~/.aws/sso/cache. Please sign into Kiro IDE first.",
    };
  }

  try {
    const files = fs.readdirSync(cachePath);
    let refreshToken: string | null = null;
    let accessToken: string | null = null;
    let tokenData: any = null;

    const directFile = path.join(cachePath, "kiro-auth-token.json");
    if (fs.existsSync(directFile)) {
      try {
        const content = fs.readFileSync(directFile, "utf-8");
        const parsed = JSON.parse(content);
        if (parsed.refreshToken && typeof parsed.refreshToken === "string" && parsed.refreshToken.startsWith("aor")) {
          refreshToken = parsed.refreshToken;
          tokenData = parsed;
        }
        if (parsed.accessToken && typeof parsed.accessToken === "string" && parsed.accessToken.startsWith("aoa")) {
          accessToken = parsed.accessToken;
          tokenData = parsed;
        }
      } catch {}
    }

    if (!refreshToken && !accessToken) {
      for (const file of files) {
        if (!file.endsWith(".json")) continue;
        try {
          const content = fs.readFileSync(path.join(cachePath, file), "utf-8");
          const parsed = JSON.parse(content);
          if (parsed.refreshToken && typeof parsed.refreshToken === "string" && parsed.refreshToken.startsWith("aor")) {
            refreshToken = parsed.refreshToken;
            tokenData = parsed;
          }
          if (parsed.accessToken && typeof parsed.accessToken === "string" && parsed.accessToken.startsWith("aoa")) {
            accessToken = parsed.accessToken;
            tokenData = parsed;
          }
          if (refreshToken || accessToken) break;
        } catch {}
      }
    }

    if (!refreshToken && !accessToken) {
      return {
        found: false,
        error: "Kiro token (aoa... or aor...) not found in ~/.aws/sso/cache.",
      };
    }

    let clientId: string | null = null;
    let clientSecret: string | null = null;
    if (tokenData?.clientIdHash) {
      const clientFile = path.join(cachePath, `${tokenData.clientIdHash}.json`);
      if (fs.existsSync(clientFile)) {
        try {
          const cContent = fs.readFileSync(clientFile, "utf-8");
          const cParsed = JSON.parse(cContent);
          clientId = cParsed.clientId || null;
          clientSecret = cParsed.clientSecret || null;
        } catch {}
      }
    }

    let profileArn: string | null = tokenData?.profileArn || tokenData?.arn || null;
    if (!profileArn) {
      const profilePaths = [
        path.join(process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming"), "Kiro", "User", "globalStorage", "kiro.kiroagent", "profile.json"),
        path.join(os.homedir(), ".config", "Kiro", "User", "globalStorage", "kiro.kiroagent", "profile.json"),
      ];
      for (const pp of profilePaths) {
        if (fs.existsSync(pp)) {
          try {
            const prContent = fs.readFileSync(pp, "utf-8");
            const prParsed = JSON.parse(prContent);
            if (prParsed.profileArn || prParsed.arn) {
              profileArn = prParsed.profileArn || prParsed.arn;
              break;
            }
          } catch {}
        }
      }
    }

    return {
      found: true,
      refreshToken: refreshToken || undefined,
      accessToken: accessToken || undefined,
      clientId,
      clientSecret,
      region: String(tokenData?.region || "").trim() || KIRO_DEFAULT_REGION,
      authMethod: tokenData?.authMethod || (clientId ? "idc" : "builder-id"),
      profileArn,
    };
  } catch (err: any) {
    return {
      found: false,
      error: err.message || "Failed to scan AWS SSO cache",
    };
  }
}

export function autoImport(): IdeAutoImportResult {
  return scanAwsSsoCache();
}

export function importAccount(params: {
  refreshToken?: string;
  accessToken?: string;
  clientId?: string | null;
  clientSecret?: string | null;
  region?: string;
  authMethod?: string;
  profileArn?: string | null;
  name?: string;
  expiresIn?: number;
}): { success: boolean; id?: string; name?: string; error?: string } {
  if (!params.refreshToken && !params.accessToken) {
    return { success: false, error: "Refresh token or access token is required" };
  }

  if (!params.refreshToken && params.accessToken) {
    return importAccessToken({
      accessToken: params.accessToken,
      region: params.region,
      name: params.name,
      authMethod: params.authMethod,
      profileArn: params.profileArn,
      expiresIn: params.expiresIn,
    });
  }

  ProviderRepository.ensureProviderExists("kiro");
  const accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
  const accountName = params.name || (params.clientId ? "Kiro Enterprise (IDC)" : "Kiro AWS Builder ID");

  ProviderRepository.addAccount({
    id: accountId,
    providerId: "kiro",
    name: accountName,
    rawApiKey: params.refreshToken!,
    providerSpecificData: {
      refreshToken: params.refreshToken,
      accessToken: params.accessToken || null,
      clientId: params.clientId || null,
      clientSecret: params.clientSecret || null,
      region: String(params.region || "").trim() || KIRO_DEFAULT_REGION,
      authMethod: params.authMethod || (params.clientId ? "idc" : "builder-id"),
      profileArn: params.profileArn || null,
      ...(params.expiresIn ? { expiresAt: Date.now() + params.expiresIn * 1000 } : {}),
    },
  });

  return { success: true, id: accountId, name: accountName };
}

export function importAccessToken(params: {
  accessToken: string;
  region?: string;
  name?: string;
  authMethod?: string;
  profileArn?: string | null;
  expiresIn?: number;
}): { success: boolean; id?: string; name?: string; error?: string } {
  const token = (params.accessToken || "").trim();
  if (!token) {
    return { success: false, error: "Access token is required" };
  }

  ProviderRepository.ensureProviderExists("kiro");
  const accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
  const isAoA = token.startsWith("aoa");
  const defaultLabel = isAoA ? "Kiro Access Token (aoa)" : "Kiro Direct Token";
  const accountName = params.name || defaultLabel;

  ProviderRepository.addAccount({
    id: accountId,
    providerId: "kiro",
    name: accountName,
    rawApiKey: token,
    providerSpecificData: {
      accessToken: token,
      region: String(params.region || "").trim() || KIRO_DEFAULT_REGION,
      authMethod: params.authMethod || (isAoA ? "builder-id" : "access_token"),
      profileArn: params.profileArn || null,
      ...(params.expiresIn ? { expiresAt: Date.now() + params.expiresIn * 1000 } : {}),
    },
  });

  return { success: true, id: accountId, name: accountName };
}

export function importApiKey(params: {
  apiKey: string;
  region?: string;
  name?: string;
}): { success: boolean; id?: string; name?: string; error?: string } {
  if (!params.apiKey) {
    return { success: false, error: "API key is required" };
  }

  ProviderRepository.ensureProviderExists("kiro");
  const accountId = `acc_${crypto.randomUUID().slice(0, 8)}`;
  const accountName = params.name || "Kiro Headless API Key";

  ProviderRepository.addAccount({
    id: accountId,
    providerId: "kiro",
    name: accountName,
    rawApiKey: params.apiKey,
    providerSpecificData: {
      region: String(params.region || "").trim() || KIRO_DEFAULT_REGION,
      authMethod: "api-key",
    },
  });

  return { success: true, id: accountId, name: accountName };
}

export const kiroOAuthHandler: ProviderOAuthHandler = {
  id: "kiro",
  deviceCode: async (params) => {
    return await requestKiroDeviceCode({
      region: params?.region,
      startUrl: params?.startUrl,
      authMethod: params?.authMethod,
    });
  },
  poll: async (params) => {
    return await pollKiroDeviceToken({
      deviceCode: params.deviceCode || params.device_code!,
      extraData: params.extraData,
    });
  },
  autoImport,
  importAccount,
  importApiKey,
  importAccessToken,
  importExternalIdpAccount,

  async refreshToken(params: OAuthRefreshTokenParams): Promise<OAuthRefreshTokenResult | null> {
    const refreshToken = params.refreshToken;
    if (!refreshToken) return null;
    const psd = params.providerSpecificData || {};
    const clientId = psd.clientId;
    const clientSecret = psd.clientSecret;
    const authMethod = psd.authMethod || "builder-id";
    const region = String(psd.region || "").trim() || KIRO_DEFAULT_REGION;

    let newAccessToken = "";
    let newRefreshToken = refreshToken;
    let expiresInSec = 3600;
    let profileArn = psd.profileArn;

    if (authMethod === "external_idp" && psd.tokenEndpoint) {
      const tokenEndpoint = psd.tokenEndpoint;
      const scope = psd.scope || "https://service.codewhisperer.amazonaws.com/.default offline_access";

      const res = await fetch(tokenEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
        body: new URLSearchParams({
          grant_type: "refresh_token",
          client_id: clientId || "",
          refresh_token: refreshToken,
          scope,
        }),
      });
      if (!res.ok) return null;
      const data: any = await res.json();
      newAccessToken = data.access_token || data.accessToken;
      if (data.refresh_token) newRefreshToken = data.refresh_token;
      if (data.expires_in) expiresInSec = Number(data.expires_in);
    } else if (clientId && clientSecret) {
      const isIDC = authMethod === "idc";
      const endpoint = isIDC && region
        ? `https://oidc.${region}.amazonaws.com/token`
        : "https://oidc.us-east-1.amazonaws.com/token";

      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          refreshToken,
          clientId,
          clientSecret,
          grantType: "refresh_token",
        }),
      });
      if (!res.ok) return null;
      const data: any = await res.json();
      newAccessToken = data.accessToken || data.access_token;
      if (data.refreshToken) newRefreshToken = data.refreshToken;
      if (data.expiresIn) expiresInSec = Number(data.expiresIn);
      if (data.profileArn && !profileArn) {
        profileArn = data.profileArn;
      }
    } else {
      const tokenUrl = "https://prod.us-east-1.auth.desktop.kiro.dev/refreshToken";
      const res = await fetch(tokenUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "User-Agent": KIRO_USER_AGENT,
          "x-amz-user-agent": KIRO_USER_AGENT,
        },
        body: JSON.stringify({
          refreshToken,
        }),
      });
      if (!res.ok) return null;
      const data: any = await res.json();
      newAccessToken = data.accessToken || data.access_token;
      if (data.refreshToken) newRefreshToken = data.refreshToken;
      if (data.expiresIn) expiresInSec = Number(data.expiresIn);
      if (data.profileArn && !profileArn) {
        profileArn = data.profileArn;
      }
    }

    if (!newAccessToken) return null;
    return {
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      expiresIn: expiresInSec,
      providerSpecificData: {
        ...psd,
        ...(profileArn ? { profileArn } : {}),
      },
    };
  },
};

export function registerRoutes(router: Router): void {
  OAuthHandlerRegistry.register("kiro", kiroOAuthHandler);

  router.get("/kiro/auto-import", async (_req, res) => {
    try {
      res.json(await kiroOAuthHandler.autoImport!());
    } catch (err: any) {
      res.json({ found: false, error: err.message || "Failed to scan AWS SSO cache" });
    }
  });

  router.post("/kiro/device-code", async (req, res) => {
    try {
      const result = await requestKiroDeviceCode(req.body);
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to request device code" });
    }
  });

  router.post("/kiro/device-poll", async (req, res) => {
    const { deviceCode, device_code, extraData } = req.body;
    const code = deviceCode || device_code;
    if (!code) return res.status(400).json({ error: "Missing device code" });
    try {
      const result = await pollKiroDeviceToken({ deviceCode: code, extraData });
      res.json(result);
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to poll device token" });
    }
  });

  router.post("/kiro/import", async (req, res) => {
    const { refreshToken, accessToken, clientId, clientSecret, region, authMethod, profileArn, name, expiresIn } = req.body;
    if (!refreshToken && !accessToken) {
      return res.status(400).json({ error: "Refresh token or access token is required" });
    }
    try {
      const result = await kiroOAuthHandler.importAccount!({
        refreshToken,
        accessToken,
        clientId,
        clientSecret,
        region,
        authMethod,
        profileArn,
        name,
        expiresIn,
      });
      if (!result.success) return res.status(400).json({ error: result.error || "Failed to import Kiro account" });
      res.json({ success: true, id: result.id, name: result.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to import Kiro account" });
    }
  });

  router.post("/kiro/access-token", async (req, res) => {
    const { accessToken, region, name, authMethod, profileArn, expiresIn } = req.body;
    if (!accessToken) return res.status(400).json({ error: "Access token is required" });
    try {
      const result = importAccessToken({ accessToken, region, name, authMethod, profileArn, expiresIn });
      if (!result.success) return res.status(400).json({ error: result.error || "Failed to save Access Token" });
      res.json({ success: true, id: result.id, name: result.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to save Access Token" });
    }
  });

  router.post("/kiro/import-cli-proxy", async (req, res) => {
    const rawAuth = req.body?.cliProxyAuth ?? req.body?.auth ?? req.body?.json ?? req.body;
    if (!rawAuth) return res.status(400).json({ error: "External IDP auth JSON is required" });
    try {
      const result = importExternalIdpAccount(rawAuth, req.body?.name);
      if (!result.success) return res.status(400).json({ error: result.error || "Failed to import External IDP JSON" });
      res.json({ success: true, id: result.id, name: result.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to import External IDP JSON" });
    }
  });

  router.post("/kiro/api-key", async (req, res) => {
    const { apiKey, region, name } = req.body;
    if (!apiKey) return res.status(400).json({ error: "API key is required" });
    try {
      const result = await kiroOAuthHandler.importApiKey!({ apiKey, region, name });
      if (!result.success) return res.status(400).json({ error: result.error || "Failed to import Kiro API key" });
      res.json({ success: true, id: result.id, name: result.name });
    } catch (err: any) {
      res.status(500).json({ error: err.message || "Failed to import Kiro API key" });
    }
  });
}
