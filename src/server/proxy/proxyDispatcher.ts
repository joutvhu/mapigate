import { Agent as UndiciAgent, fetch as undiciFetch, ProxyAgent } from "undici";
import {
  EYEBALLS_CONNECT,
  FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
  TLS_ECDH_CURVE,
  clearPublicDnsAgents,
  getPublicDnsAgent,
  resolveKeepAliveTimeouts,
  resolveUpstreamAllowH2,
  resolveUpstreamHeadersTimeoutMs,
} from "../../shared/utils/dnsResolver.js";
import { isMitmHost } from "../../mitm/toolsHelper.js";

const defaultGlobalFetch = globalThis.fetch;
const MAX_PROXY_DISPATCHERS = 50;
const proxyDispatchers = new Map<string, ProxyAgent>();
const directDispatchers = new Map<string, UndiciAgent>();

// Dead keep-alive sockets surface as these codes/substrings; DNS, connect-refused, TLS,
// and headers-timeout failures are excluded so unreachable hosts or already-sent slow
// requests are not replayed blindly (which would double 300s waits or double-bill).
export const STALE_SOCKET_ERROR_CODES = new Set([
  "UND_ERR_SOCKET",
  "ECONNRESET",
  "EPIPE",
]);

export const NON_STALE_SOCKET_ERROR_CODES = new Set([
  "ENOTFOUND",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_INVALID_ARG",
]);

// Deliberately excludes a bare "fetch failed": with no error code the upstream may already
// hold the request, and replaying it would send (and bill) the same completion twice.
export const STALE_SOCKET_ERROR_SUBSTRINGS = [
  "other side closed",
  "socket hang up",
];

export function isFreshSocketReplayEnabled(): boolean {
  const raw = String(process.env.MAPIGATE_FETCH_FRESH_RETRY ?? "").trim().toLowerCase();
  return !(raw === "off" || raw === "0" || raw === "false" || raw === "no");
}

export function isStaleSocketError(error: any): boolean {
  if (!error || error.name === "AbortError") return false;
  const code = error?.cause?.code || error?.code || "";
  if (typeof code === "string" && code.startsWith("ERR_TLS_")) return false;
  if (NON_STALE_SOCKET_ERROR_CODES.has(code)) return false;
  if (STALE_SOCKET_ERROR_CODES.has(code)) return true;
  const msg = `${error?.message || ""} ${error?.cause?.message || ""}`.toLowerCase();
  return STALE_SOCKET_ERROR_SUBSTRINGS.some((sub) => msg.includes(sub));
}

export interface DispatcherOptions {
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  allowH2?: boolean;
}

function buildDirectAgent(
  key: string,
  insecure: boolean,
  keepAliveTimeout: number,
  keepAliveMaxTimeout: number,
  headersTimeout: number,
  bodyTimeout?: number,
  allowH2 = resolveUpstreamAllowH2()
): UndiciAgent {
  const cached = directDispatchers.get(key);
  if (cached) {
    directDispatchers.delete(key);
    directDispatchers.set(key, cached);
    return cached;
  }
  if (directDispatchers.size >= MAX_PROXY_DISPATCHERS) {
    const oldestKey = directDispatchers.keys().next().value;
    if (oldestKey) {
      const oldAgent = directDispatchers.get(oldestKey);
      directDispatchers.delete(oldestKey);
      try {
        oldAgent?.close?.();
      } catch {}
    }
  }
  const agent = new UndiciAgent({
    connect: {
      ...EYEBALLS_CONNECT,
      ecdhCurve: TLS_ECDH_CURVE,
      ...(insecure ? { rejectUnauthorized: false } : {}),
    },
    keepAliveTimeout,
    keepAliveMaxTimeout,
    headersTimeout,
    ...(bodyTimeout !== undefined ? { bodyTimeout } : {}),
    allowH2,
  });
  directDispatchers.set(key, agent);
  return agent;
}

export function getDirectDispatcher(insecure = false, options?: DispatcherOptions): UndiciAgent {
  const { keepAliveTimeout, keepAliveMaxTimeout } = resolveKeepAliveTimeouts();
  const headersTimeout = options?.headersTimeoutMs ?? resolveUpstreamHeadersTimeoutMs();
  const bodyTimeout = options?.bodyTimeoutMs;
  const allowH2 = options?.allowH2 ?? resolveUpstreamAllowH2();
  const key = `direct::${insecure ? "insecure" : "secure"}::${keepAliveTimeout}::${keepAliveMaxTimeout}::${headersTimeout}::${bodyTimeout ?? "default"}::${allowH2 ? "h2" : "h1"}`;
  return buildDirectAgent(
    key,
    insecure,
    keepAliveTimeout,
    keepAliveMaxTimeout,
    headersTimeout,
    bodyTimeout,
    allowH2
  );
}

export function getFreshRetryDispatcher(insecure = false, options?: DispatcherOptions): UndiciAgent {
  const headersTimeout = options?.headersTimeoutMs ?? resolveUpstreamHeadersTimeoutMs();
  const bodyTimeout = options?.bodyTimeoutMs;
  const allowH2 = options?.allowH2 ?? resolveUpstreamAllowH2();
  const key = `fresh::${insecure ? "insecure" : "secure"}::${headersTimeout}::${bodyTimeout ?? "default"}::${allowH2 ? "h2" : "h1"}`;
  return buildDirectAgent(
    key,
    insecure,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    FRESH_RETRY_KEEPALIVE_TIMEOUT_MS,
    headersTimeout,
    bodyTimeout,
    allowH2
  );
}

export function getProxyDispatcher(
  proxyUrl: string,
  insecure = false,
  options?: DispatcherOptions
): ProxyAgent {
  const headersTimeout = options?.headersTimeoutMs ?? resolveUpstreamHeadersTimeoutMs();
  const bodyTimeout = options?.bodyTimeoutMs;
  const allowH2 = options?.allowH2 ?? resolveUpstreamAllowH2();
  const key = `${proxyUrl}::${insecure ? "insecure" : "secure"}::${headersTimeout}::${bodyTimeout ?? "default"}::${allowH2 ? "h2" : "h1"}`;
  let dispatcher = proxyDispatchers.get(key);
  if (!dispatcher) {
    if (proxyDispatchers.size >= MAX_PROXY_DISPATCHERS) {
      const oldestKey = proxyDispatchers.keys().next().value;
      if (oldestKey) {
        const oldDispatcher = proxyDispatchers.get(oldestKey);
        proxyDispatchers.delete(oldestKey);
        try {
          (oldDispatcher as any)?.close?.();
        } catch {}
      }
    }
    dispatcher = new ProxyAgent({
      uri: proxyUrl,
      headersTimeout,
      ...(bodyTimeout !== undefined ? { bodyTimeout } : {}),
      allowH2,
      connect: { ...EYEBALLS_CONNECT },
      requestTls: {
        ecdhCurve: TLS_ECDH_CURVE,
        ...(insecure ? { rejectUnauthorized: false } : {}),
      },
    });
    proxyDispatchers.set(key, dispatcher);
  } else {
    proxyDispatchers.delete(key);
    proxyDispatchers.set(key, dispatcher);
  }
  return dispatcher;
}

export type UpstreamFetchOptions = RequestInit & {
  dispatcher?: any;
  forceFreshSocket?: boolean;
  headersTimeoutMs?: number;
  bodyTimeoutMs?: number;
  allowH2?: boolean;
};

async function performSingleUpstreamFetch(
  url: string,
  options: UpstreamFetchOptions,
  proxyUrl?: string,
  forceFreshSocket = false
): Promise<globalThis.Response> {
  const {
    forceFreshSocket: _ignored,
    headersTimeoutMs,
    bodyTimeoutMs,
    allowH2,
    ...fetchOpts
  } = options || {};
  const dispatcherOptions: DispatcherOptions = {
    ...(headersTimeoutMs !== undefined ? { headersTimeoutMs } : {}),
    ...(bodyTimeoutMs !== undefined ? { bodyTimeoutMs } : {}),
    ...(allowH2 !== undefined ? { allowH2 } : {}),
  };

  // If globalThis.fetch was mocked (e.g. in unit tests), honor the mock
  if (globalThis.fetch !== defaultGlobalFetch && !proxyUrl && !fetchOpts.dispatcher) {
    return (await globalThis.fetch(url, fetchOpts as any)) as globalThis.Response;
  }

  const effectiveProxy = proxyUrl?.trim();
  if (effectiveProxy) {
    const dispatcher = getProxyDispatcher(effectiveProxy, false, dispatcherOptions);
    return (await (undiciFetch as any)(url, { ...fetchOpts, dispatcher })) as globalThis.Response;
  }

  if (fetchOpts.dispatcher) {
    return (await (undiciFetch as any)(url, fetchOpts)) as globalThis.Response;
  }

  let hostname = "";
  try {
    hostname = new URL(url).hostname;
  } catch {}

  if (isMitmHost(hostname)) {
    const publicAgent = getPublicDnsAgent({ forceFreshSocket, ...dispatcherOptions });
    return (await (undiciFetch as any)(url, { ...fetchOpts, dispatcher: publicAgent })) as globalThis.Response;
  }

  const directDispatcher = forceFreshSocket
    ? getFreshRetryDispatcher(false, dispatcherOptions)
    : getDirectDispatcher(false, dispatcherOptions);
  return (await (undiciFetch as any)(url, { ...fetchOpts, dispatcher: directDispatcher })) as globalThis.Response;
}

function isReplayableBody(body: unknown): boolean {
  return body == null || typeof body === "string" || ArrayBuffer.isView(body) || body instanceof ArrayBuffer;
}

export async function executeUpstreamFetch(
  url: string,
  options: UpstreamFetchOptions,
  proxyUrl?: string
): Promise<globalThis.Response> {
  const forceFresh = options?.forceFreshSocket === true;
  try {
    return await performSingleUpstreamFetch(url, options, proxyUrl, forceFresh);
  } catch (err: any) {
    if (
      !forceFresh &&
      !options?.dispatcher &&
      isReplayableBody(options?.body) &&
      isFreshSocketReplayEnabled() &&
      isStaleSocketError(err)
    ) {
      return await performSingleUpstreamFetch(url, options, proxyUrl, true);
    }
    throw err;
  }
}

export function clearProxyDispatchers(): void {
  for (const dispatcher of proxyDispatchers.values()) {
    try {
      void Promise.resolve((dispatcher as any)?.close?.()).catch(() => {});
    } catch {}
  }
  proxyDispatchers.clear();

  for (const agent of directDispatchers.values()) {
    try {
      void Promise.resolve(agent?.close?.()).catch(() => {});
    } catch {}
  }
  directDispatchers.clear();
  clearPublicDnsAgents();
}
