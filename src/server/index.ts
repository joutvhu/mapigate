import express from "express";
import cors from "cors";
import path from "node:path";
import fs from "node:fs";
import { initConsoleLogCapture } from "./utils/consoleLogBuffer.js";
import { logger } from "../shared/logger.js";
import { requestLogger } from "./middlewares/requestLogger.js";

// Initialize console log capture before any other modules log to console
initConsoleLogCapture();

import { DEFAULT_PORT, DEFAULT_HOST, APP_NAME, APP_VERSION, isTestEnvironment } from "../shared/constants/index.js";
import { handleProxyRequest } from "./proxy/chatProxy.js";
import { handleCountTokens } from "./proxy/countTokens.js";
import { convertResponsesApiFormat } from "../core/adapters/responsesAdapter.js";
import { providerRouter } from "./routes/apiProviders.js";
import { modelRouter, handleOpenAiModelsList } from "./routes/apiModels.js";
import { statsRouter } from "./routes/apiStats.js";
import { comboRouter } from "./routes/apiCombos.js";
import { mitmRouter } from "./routes/apiMitm.js";
import { oauthRouter } from "./routes/apiOAuth.js";
import { cliToolsRouter } from "./routes/apiCliTools.js";
import { consoleLogsRouter } from "./routes/apiConsoleLogs.js";
import { quotaRouter } from "./routes/apiQuota.js";
import { usageRouter } from "./routes/apiUsage.js";
import { settingsRouter } from "./routes/apiSettings.js";
import { authRouter } from "./routes/apiAuth.js";
import { masterAuthMiddleware } from "./middlewares/masterAuthMiddleware.js";
import { collapseDoubledV1Prefix } from "./middlewares/doubledV1Middleware.js";
import { serverRouter, handleShutdownRequest, handleRestartRequest, handleUpgradeRequest } from "./routes/apiServer.js";
import { serverLifecycle } from "./lifecycle.js";
import { initTray } from "../cli/tray/tray.js";
import { MitmRepository } from "../storage/repositories/mitmRepo.js";
import { ProviderRepository } from "../storage/repositories/providerRepo.js";
import { tokenScheduler } from "../core/scheduler/tokenScheduler.js";
import { PidFileManager } from "../cli/daemon/pidFile.js";
import { SettingsRepository } from "../storage/repositories/settingsRepo.js";
import { UsageRepository } from "../storage/repositories/usageRepo.js";
import { isHostPatternMatch, DEFAULT_ALLOWED_HOSTS } from "../shared/utils/security.js";
import { getRegistryProvider } from "../providers/core/metadataRegistry.js";

// Sync persisted log level from settings repository if env is not explicitly set
const envLevel = process.env.LOG_LEVEL || process.env.MAPIGATE_LOG_LEVEL;
if (envLevel) {
  logger.setLevel(envLevel);
} else {
  try {
    const savedLevel = SettingsRepository.getLogLevel();
    if (savedLevel) {
      logger.setLevel(savedLevel);
    }
  } catch {}
}

// Load host/port preference from database if not explicitly set via environment variables
const dbEndpointSettings = (() => {
  try {
    return SettingsRepository.getEndpointSettings();
  } catch {
    return null;
  }
})();

const app = express();
const port = Number(process.env.PORT) || dbEndpointSettings?.port || DEFAULT_PORT;
const host = process.env.HOST || dbEndpointSettings?.host || DEFAULT_HOST;

function isTrustedOrigin(origin?: string): boolean {
  if (!origin) return false;

  const customOrigin = process.env.MAPIGATE_CORS_ORIGIN;
  if (customOrigin && (origin === customOrigin || customOrigin === "*")) {
    return true;
  }

  // Allow loopback origins
  if (/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin)) {
    return true;
  }

  // Allow trusted host origins (e.g. LAN access when bound to 0.0.0.0 or configured allowed hosts)
  try {
    const url = new URL(origin);
    if ((url.protocol === "http:" || url.protocol === "https:") && isTrustedHost(url.host)) {
      return true;
    }
  } catch {
    // Malformed origin URL -> reject
  }

  return false;
}

// Secure CORS configuration: allow CLI/desktop tools and localhost/webview origins, block foreign internet origins
app.use(
  cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (curl, mobile apps, direct AI coding CLIs like Claude Code, Cursor)
      if (!origin || isTrustedOrigin(origin)) {
        return callback(null, true);
      }

      // Deny untrusted foreign origin (prevents malicious websites from driving local Mapigate proxy)
      return callback(null, false);
    },
    credentials: true,
  })
);

// Origin verification guard: reject cross-origin requests from untrusted foreign websites (CSRF / drive-by protection)
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (!origin || isTrustedOrigin(origin)) {
    return next();
  }

  res.status(403).json({
    error: {
      message: "Forbidden: Access denied from untrusted foreign origin",
      type: "access_denied",
      code: "untrusted_origin",
    },
  });
});

function isTrustedHost(rawHost?: string): boolean {
  if (!rawHost) {
    return isTestEnvironment();
  }

  let hostname = rawHost.trim();
  if (hostname.startsWith("[")) {
    const closeIdx = hostname.indexOf("]");
    if (closeIdx !== -1) {
      hostname = hostname.slice(1, closeIdx);
    }
  } else {
    hostname = hostname.split(":")[0];
  }
  hostname = hostname.toLowerCase();

  if (
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "0.0.0.0"
  ) {
    return true;
  }

  const customAllowed = process.env.MAPIGATE_ALLOWED_HOSTS;
  if (customAllowed) {
    const list = customAllowed.split(",").map((h) => h.trim().toLowerCase());
    if (list.includes(hostname) || list.includes("*")) {
      return true;
    }
  }

  const configuredServerHost = (host || "").toLowerCase().trim();
  if (configuredServerHost && configuredServerHost === hostname) {
    return true;
  }

  const envHost = (process.env.HOST || DEFAULT_HOST || "").toLowerCase().trim();
  if (envHost && envHost === hostname) {
    return true;
  }

  // When listening on 0.0.0.0 (LAN exposed), check allowed hosts patterns (configured in UI or env)
  if (configuredServerHost === "0.0.0.0") {
    let rawAllowed = "";
    try {
      rawAllowed = SettingsRepository.getEndpointSettings().allowedHosts || DEFAULT_ALLOWED_HOSTS;
    } catch {
      rawAllowed = DEFAULT_ALLOWED_HOSTS;
    }

    const patterns = rawAllowed
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);

    for (const pat of patterns) {
      if (isHostPatternMatch(pat, hostname)) {
        return true;
      }
    }
  }

  return false;
}

// Host header verification guard: protect against DNS rebinding attacks
app.use((req, res, next) => {
  const hostHeader = req.headers.host;
  if (isTrustedHost(hostHeader)) {
    return next();
  }

  res.status(403).json({
    error: {
      message: "Forbidden: Access denied with untrusted Host header",
      type: "access_denied",
      code: "untrusted_host",
    },
  });
});

// Security headers: prevent clickjacking (iframe embedding) and MIME-type sniffing
app.use((_req, res, next) => {
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-Content-Type-Options", "nosniff");
  next();
});

// Forgive doubled /v1 prefix from Anthropic-style clients
app.use(collapseDoubledV1Prefix);

app.use(express.json({ limit: "50mb" }));
app.use(requestLogger);

// Health check endpoint
app.get("/health", (_req, res) => {
  res.json({
    status: "ok",
    app: APP_NAME,
    version: APP_VERSION,
    port: serverLifecycle.getPort(),
    timestamp: Date.now(),
  });
});

// Proxy routes for AI Coding Tools
app.post("/v1/chat/completions", (req, res, next) => {
  Promise.resolve(handleProxyRequest(req, res, "openai")).catch(next);
});

app.post("/v1/messages/count_tokens", (req, res, next) => {
  Promise.resolve(handleCountTokens(req, res)).catch(next);
});

app.post("/v1/messages", (req, res, next) => {
  Promise.resolve(handleProxyRequest(req, res, "anthropic")).catch(next);
});

app.post(["/v1/responses", "/responses"], (req, res, next) => {
  Promise.resolve()
    .then(() => {
      if (req.body?.input || req.body?.conversationState || req.body?.messages) {
        req.body = convertResponsesApiFormat(req.body);
      }
      return handleProxyRequest(req, res, "responses");
    })
    .catch(next);
});

app.get("/v1/models", (req, res, next) => {
  Promise.resolve(handleOpenAiModelsList(req, res)).catch(next);
});
app.get("/models", (req, res, next) => {
  Promise.resolve(handleOpenAiModelsList(req, res)).catch(next);
});

// Master Password auth endpoints
app.use("/api/auth", authRouter);

// Guard management /api/* routes when master password is configured
app.use("/api", masterAuthMiddleware);

// Dashboard Management APIs
app.use("/api/providers", providerRouter);
app.use("/api/models", modelRouter);
app.use("/api/stats", statsRouter);
app.use("/api/combos", comboRouter);
app.use("/api/mitm", mitmRouter);
app.use("/api/oauth", oauthRouter);
app.use(["/api/cli-tools", "/api/tools", "/api/model-mappings"], cliToolsRouter);
app.use("/api/console-logs", consoleLogsRouter);
app.use("/api/quota", quotaRouter);
app.use("/api/usage", usageRouter);
app.use("/api/settings", settingsRouter);
app.use("/api/server", serverRouter);
app.post("/api/shutdown", handleShutdownRequest);
app.post("/api/restart", handleRestartRequest);
app.post("/api/upgrade", handleUpgradeRequest);

// OAuth Callback Relay HTML generator
function renderOAuthCallbackHtml(): string {
  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Mapigate OAuth Callback</title>
  <style>
    body {
      background: #0A0D14;
      color: #E2E8F0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
    }
    .box {
      text-align: center;
      padding: 2rem;
      max-width: 440px;
    }
    .spinner {
      width: 48px;
      height: 48px;
      margin: 0 auto 1.5rem;
      border: 3px solid rgba(59, 130, 246, 0.2);
      border-top-color: #3B82F6;
      border-radius: 50%;
      animation: spin 0.8s linear infinite;
    }
    @keyframes spin { to { transform: rotate(360deg); } }
    h1 { font-size: 1.25rem; font-weight: 600; margin-bottom: 0.5rem; }
    p { color: #94A3B8; font-size: 0.875rem; margin: 0; line-height: 1.5; }
  </style>
</head>
<body>
  <div class="box">
    <div class="spinner" id="icon"></div>
    <h1 id="title">Processing Authorization...</h1>
    <p id="desc">Connecting your account to Mapigate. Please wait...</p>
  </div>
  <script>
    const params = new URLSearchParams(window.location.search);
    const code = params.get("code");
    const token = params.get("token") || params.get("access_token") || params.get("accessToken");
    const userId = params.get("user_id") || params.get("userId");
    const refreshToken = params.get("refreshToken") || params.get("data") || params.get("RefreshToken");
    const userJwt = params.get("userJwt");
    const state = params.get("state") || params.get("loginTraceID") || params.get("login_trace_id");
    const error = params.get("error");
    const errorDescription = params.get("error_description");

    const effectiveCode = code || (userId && token ? window.location.href : (refreshToken || userJwt ? window.location.href : token));

    const callbackData = {
      code: effectiveCode,
      token,
      userId,
      refreshToken,
      state,
      error,
      errorDescription,
      fullUrl: window.location.href,
    };

    // 1. postMessage to opener with origin validation (allow same-port loopback siblings)
    if (window.opener) {
      const targetOrigins = [window.location.origin];
      const currentHost = window.location.hostname.toLowerCase();
      const isLoopback =
        currentHost === "localhost" ||
        currentHost === "127.0.0.1" ||
        currentHost === "[::1]" ||
        currentHost === "::1";
      if (isLoopback) {
        const portSuffix = window.location.port ? ":" + window.location.port : "";
        const proto = window.location.protocol;
        for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
          const sibling = proto + "//" + host + portSuffix;
          if (!targetOrigins.includes(sibling)) targetOrigins.push(sibling);
        }
      }
      for (const targetOrigin of targetOrigins) {
        try {
          window.opener.postMessage({ type: "oauth_callback", data: callbackData }, targetOrigin);
        } catch (e) {}
      }
    }

    // 2. BroadcastChannel
    try {
      const channel = new BroadcastChannel("oauth_callback");
      channel.postMessage(callbackData);
      channel.close();
    } catch (e) {}

    // 3. localStorage fallback
    try {
      localStorage.setItem("oauth_callback", JSON.stringify({ ...callbackData, timestamp: Date.now() }));
    } catch (e) {}

    const title = document.getElementById("title");
    const desc = document.getElementById("desc");
    if (effectiveCode) {
      title.textContent = "Authorization Successful!";
      desc.textContent = "This window will close automatically...";
      setTimeout(() => {
        window.close();
      }, 1500);
    } else if (error) {
      title.textContent = "Authorization Failed";
      desc.textContent = errorDescription || error;
    } else {
      title.textContent = "Copy Callback URL";
      desc.textContent = "Please copy the full URL from your browser address bar and paste it in Mapigate.";
    }
  </script>
</body>
</html>`;
}

// Intercept OAuth callback on root path "/" (used by native-app flows like Zed)
app.get("/", (req, res, next) => {
  const hasCallbackParams = Boolean(
    (req.query.user_id && (req.query.access_token || req.query.accessToken || req.query.token)) ||
    (req.query.userId && (req.query.access_token || req.query.accessToken || req.query.token))
  );

  if (hasCallbackParams) {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    return res.send(renderOAuthCallbackHtml());
  }
  next();
});

// OAuth Callback Relay Endpoint
app.get(["/callback", "/auth/callback", "/authorize"], (_req, res) => {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  res.send(renderOAuthCallbackHtml());
});

import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Resolve package root relative to server directory (works in both src/ and dist/)
const packageRoot = path.resolve(__dirname, "../..");

// Serve web frontend when built (relative to server directory or root)
const webDistPath = fs.existsSync(path.resolve(__dirname, "../web"))
  ? path.resolve(__dirname, "../web")
  : fs.existsSync(path.resolve(packageRoot, "dist/web"))
    ? path.resolve(packageRoot, "dist/web")
    : path.resolve(process.cwd(), "dist/web");

// Provider and tool custom assets endpoint (icons, branding)
app.get(["/assets/providers/:provider/:file", "/assets/tools/:provider/:file", "/assets/cli-tools/:provider/:file"], (req, res) => {
  const provider = typeof req.params.provider === "string" ? req.params.provider : String(req.params.provider || "");
  const file = typeof req.params.file === "string" ? req.params.file : String(req.params.file || "");

  // Validate parameters against path traversal and invalid characters
  if (
    !provider ||
    !file ||
    !/^[a-zA-Z0-9_-]+$/.test(provider) ||
    !/^[a-zA-Z0-9_.-]+$/.test(file) ||
    file.includes("..")
  ) {
    res.status(400).send("Invalid asset path");
    return;
  }

  // Resolve aliases (e.g. devin-cli -> devin, copilot -> github)
  const reg = getRegistryProvider(provider);
  const resolvedProvider = reg?.id && reg.id !== provider ? reg.id : undefined;
  const candidateProviderIds = resolvedProvider ? [provider, resolvedProvider] : [provider];

  // Potential directories where the provider or tool assets may reside
  const searchDirs: string[] = [];
  for (const p of candidateProviderIds) {
    searchDirs.push(
      // Built web distribution (primary in production and npm packages)
      path.resolve(webDistPath, "assets", "providers", p),
      path.resolve(webDistPath, "assets", "tools", p),
      path.resolve(webDistPath, "assets", "cli-tools", p),
      path.resolve(__dirname, "../web", "assets", "providers", p),
      path.resolve(__dirname, "../web", "assets", "tools", p),
      // Source directories (for development mode)
      path.resolve(packageRoot, "src", "providers", "runtime", p, "assets"),
      path.resolve(packageRoot, "src", "providers", "catalog", p, "assets"),
      path.resolve(packageRoot, "src", "providers", "composite", p, "assets"),
      path.resolve(packageRoot, "src", "providers", p, "assets"),
      path.resolve(packageRoot, "src", "cli", "tools", "definitions", p, "assets"),
      path.resolve(packageRoot, "src", "mitm", "handlers", p, "assets"),
      // Fallback relative to process.cwd()
      path.resolve(process.cwd(), "dist", "web", "assets", "providers", p),
      path.resolve(process.cwd(), "dist", "web", "assets", "tools", p),
      path.resolve(process.cwd(), "src", "providers", "runtime", p, "assets"),
      path.resolve(process.cwd(), "src", "providers", "catalog", p, "assets"),
      path.resolve(process.cwd(), "src", "providers", p, "assets"),
      path.resolve(process.cwd(), "src", "cli", "tools", "definitions", p, "assets"),
      path.resolve(process.cwd(), "src", "mitm", "handlers", p, "assets")
    );
  }

  // Variations to try if the exact file is not present (e.g. icon.png -> cursor.png, icon.svg, etc.)
  const fileVariations: string[] = [file, "icon.png", "icon.svg"];
  for (const p of candidateProviderIds) {
    fileVariations.push(`${p}.png`, `${p}.svg`);
  }
  fileVariations.push("logo.png", "logo.svg");

  for (const dir of searchDirs) {
    try {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) continue;

      // 1. Try exact requested file first, then common variations
      for (const variation of fileVariations) {
        const candidate = path.resolve(dir, variation);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          res.setHeader("Cache-Control", "public, max-age=86400");
          res.sendFile(candidate);
          return;
        }
      }

      // 2. If still not found, check any image file in that asset directory
      const allFiles = fs.readdirSync(dir);
      const anyImage = allFiles.find((f) => /\.(png|svg|webp|ico|jpe?g)$/i.test(f));
      if (anyImage) {
        const candidate = path.resolve(dir, anyImage);
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          res.setHeader("Cache-Control", "public, max-age=86400");
          res.sendFile(candidate);
          return;
        }
      }
    } catch {
      // Continue checking next search directory
    }
  }

  // If the provider is known in the registry or catalog, but has no custom asset file on disk:
  // Serve a sleek SVG avatar with the provider's brand color & initials instead of 404 console errors!
  if (reg) {
    const displayName = reg.name || provider;
    const initials = displayName.trim().slice(0, 2).toUpperCase() || "AI";
    const brandColor = reg.color || "#6366F1";
    const svgFallback = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 40 40" width="40" height="40">
  <rect width="40" height="40" rx="10" fill="#0F172A" stroke="#1E293B" stroke-width="1.5"/>
  <text x="50%" y="54%" dominant-baseline="middle" text-anchor="middle" fill="${brandColor}" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif" font-weight="bold" font-size="14">${initials}</text>
</svg>`;

    res.setHeader("Content-Type", "image/svg+xml");
    res.setHeader("Cache-Control", "public, max-age=86400");
    res.status(200).send(svgFallback);
    return;
  }

  res.status(404).send("Provider asset not found");
});

if (fs.existsSync(webDistPath)) {
  app.use(express.static(webDistPath));
  app.get("*", (_req, res) => {
    res.sendFile(path.join(webDistPath, "index.html"));
  });
}

// Express error-handling middleware to prevent HTML stack trace leaks
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  if (res.headersSent) {
    return;
  }
  const status = err?.status || err?.statusCode || 500;
  res.status(status).json({
    error: {
      message: err?.message || "Internal server error",
      type: "invalid_request_error",
    },
  });
});

const isTest = isTestEnvironment();

let server: any = null;
if (!isTest) {
  // Start background token refresh scheduler
  tokenScheduler.start();

  // Ensure core providers are pre-seeded on boot
  try {
    ProviderRepository.seedDefaultProviders();
  } catch (err) {
    console.warn(`[Providers] Could not seed default providers on boot:`, err);
  }

  let activeHost = host;
  let retriedFallbackHost = false;

  server = app.listen(port, host, () => {
    // Disable Node's default 300s requestTimeout so long-running AI streaming / reasoning
    // requests are governed by upstream AbortSignal timeouts rather than closing with 499.
    server.requestTimeout = 0;
    serverLifecycle.setServer(server);
    try {
      PidFileManager.writePid(process.pid, port);
    } catch {
      // Best-effort
    }
    logger.info("SERVER", `[${APP_NAME} v${APP_VERSION}] Gateway running at http://${activeHost}:${port}`);

    // Backfill historical logs into daily_usage_stats if needed
    try {
      UsageRepository.backfillDailyStats();
    } catch (err) {
      logger.warn("USAGE", "Failed to backfill daily usage stats:", err);
    }
    try {
      const dnsStatus = MitmRepository.getAllToolDnsStatus();
      logger.info("MITM", "Inspecting tool-level DNS isolation on boot:", dnsStatus);
      const hasActiveToolDns = Object.values(dnsStatus).some(Boolean);
      if (MitmRepository.getMitmServerRunning() || hasActiveToolDns) {
        import("../mitm/manager.js")
          .then(async ({ mitmManager }) => {
            const mitmPort = await mitmManager.startServer({ forceKill: false });
            MitmRepository.setMitmServerRunning(true);
            logger.info("MITM", `HTTPS Proxy server automatically started on port ${mitmPort}`);
          })
          .catch((err) => {
            logger.warn("MITM", `Cold boot HTTPS Proxy start skipped or port conflict: ${err.message}`);
          });
      }
    } catch (err) {
      logger.warn("MITM", "Could not inspect cold boot tool DNS status:", err);
    }

    // Initialize system tray if running in background daemon mode or tray explicitly requested
    if (
      process.env.MAPIGATE_DAEMON === "1" ||
      process.env.MAPIGATE_TRAY === "1" ||
      process.argv.includes("--tray") ||
      process.argv.includes("--daemon") ||
      process.argv.includes("-d")
    ) {
      try {
        initTray({
          port,
          onQuit: () => {
            serverLifecycle.shutdownServer({ delayMs: 0, exitProcess: true });
          },
          onRestart: () => {
            serverLifecycle.restartServer({ delayMs: 0, exitProcess: true });
          },
        });
      } catch (err) {
        console.warn(`[Tray] Could not initialize system tray:`, err);
      }
    }
  });

  server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRNOTAVAIL" && !retriedFallbackHost && activeHost !== DEFAULT_HOST) {
      retriedFallbackHost = true;
      logger.warn("SERVER", `Configured host "${activeHost}" is unavailable on boot; falling back to ${DEFAULT_HOST}:${port}`);
      activeHost = DEFAULT_HOST;
      server.listen(port, DEFAULT_HOST);
      return;
    }
    logger.error("SERVER", `Failed to bind gateway server on ${activeHost}:${port}: ${err.message}`);
    process.exit(1);
  });

  process.on("SIGINT", () => {
    serverLifecycle.shutdownServer({ delayMs: 0, exitProcess: true });
  });

  process.on("SIGTERM", () => {
    serverLifecycle.shutdownServer({ delayMs: 0, exitProcess: true });
  });
}

export { app, tokenScheduler };
export default app;
