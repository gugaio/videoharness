import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import type { ByteRange, DeliveryObservation } from "./types.js";

const MAX_REDIRECTS = 5;
const DEFAULT_TIMEOUT_MS = 15_000;

export class SafeFetchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "SafeFetchError";
  }
}

export type FetchResult = {
  url: string;
  status: number;
  body: Buffer;
  contentType: string | null;
  delivery: DeliveryObservation;
};

export type SafeFetchOptions = {
  maxBytes?: number;
  timeoutMs?: number;
  byteRange?: ByteRange | null;
  allowLoopback?: boolean;
};

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true; // multicast / reserved
  return false;
}

function isPrivateOrReservedIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();
  if (normalized === "::" || normalized === "::1") return true;
  if (normalized.startsWith("fc") || normalized.startsWith("fd")) return true; // ULA
  if (normalized.startsWith("fe8") || normalized.startsWith("fe9") || normalized.startsWith("fea") || normalized.startsWith("feb")) return true; // link-local
  if (normalized.startsWith("::ffff:")) {
    return isPrivateOrReservedIpv4(normalized.slice(7));
  }
  return false;
}

function isBlockedIp(ip: string, allowLoopback: boolean): boolean {
  const version = isIP(ip);
  if (version === 4) {
    if (allowLoopback && ip.startsWith("127.")) return false;
    return isPrivateOrReservedIpv4(ip);
  }
  if (version === 6) {
    if (allowLoopback && (ip === "::1" || ip === "::ffff:127.0.0.1")) return false;
    return isPrivateOrReservedIpv6(ip);
  }
  return true;
}

export async function assertSafeUrl(rawUrl: string, allowLoopback = false): Promise<URL> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new SafeFetchError(400, "URL inválida");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SafeFetchError(400, "Apenas URLs http/https são suportadas");
  }
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new SafeFetchError(400, "Host ausente na URL");

  if (isIP(host)) {
    if (isBlockedIp(host, allowLoopback)) {
      throw new SafeFetchError(403, `Destino bloqueado por SSRF: ${host}`);
    }
    return parsed;
  }

  let addresses: { address: string }[];
  try {
    addresses = await lookup(host, { all: true });
  } catch {
    throw new SafeFetchError(502, `Falha ao resolver DNS de ${host}`);
  }
  if (addresses.length === 0) {
    throw new SafeFetchError(502, `Nenhum endereço IP retornado para ${host}`);
  }
  for (const entry of addresses) {
    if (isBlockedIp(entry.address, allowLoopback)) {
      throw new SafeFetchError(403, `Destino bloqueado por SSRF: ${host}`);
    }
  }
  return parsed;
}

function parseCacheControl(header: string | null): { directives: string[]; maxAge: number | null } {
  if (!header) return { directives: [], maxAge: null };
  const directives = header.split(",").map((s) => s.trim()).filter(Boolean);
  let maxAge: number | null = null;
  for (const dir of directives) {
    const match = /^max-age=(\d+)$/i.exec(dir);
    if (match?.[1]) {
      maxAge = Number.parseInt(match[1], 10);
      break;
    }
  }
  return { directives, maxAge };
}

export async function safeFetch(rawUrl: string, options: SafeFetchOptions = {}): Promise<FetchResult> {
  const maxBytes = options.maxBytes ?? 20_000_000;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const allowLoopback = options.allowLoopback ?? process.env.VH_ALLOW_LOOPBACK === "1";

  let currentUrl = rawUrl;
  let redirects = 0;

  while (true) {
    await assertSafeUrl(currentUrl, allowLoopback);

    const headers: Record<string, string> = {
      "user-agent": "VideoHarness-Inspector/2.0",
    };
    if (options.byteRange) {
      const end = options.byteRange.offset + options.byteRange.length - 1;
      headers.range = `bytes=${options.byteRange.offset}-${end}`;
    }

    const startedAt = performance.now();
    let response: Response;
    try {
      response = await fetch(currentUrl, {
        method: "GET",
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new SafeFetchError(502, `Erro ao buscar URL: ${error instanceof Error ? error.message : String(error)}`);
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get("location");
      if (!location) throw new SafeFetchError(502, `Redirect ${response.status} sem Location`);
      redirects++;
      if (redirects > MAX_REDIRECTS) throw new SafeFetchError(502, "Limite de redirects excedido");
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    const ttfbMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const chunks: Buffer[] = [];
    let totalBytes = 0;

    if (response.body) {
      const reader = response.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel();
            throw new SafeFetchError(413, `Resposta excedeu o limite de ${maxBytes} bytes`);
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock();
      }
    }

    const downloadMs = Math.round((performance.now() - startedAt) * 100) / 100;
    const body = Buffer.concat(chunks);
    const throughputBps = downloadMs > 0 ? Math.round((body.byteLength * 8 * 1000) / downloadMs) : null;
    const { directives, maxAge } = parseCacheControl(response.headers.get("cache-control"));
    const ageRaw = response.headers.get("age");
    const ageSec = ageRaw && /^\d+$/.test(ageRaw.trim()) ? Number.parseInt(ageRaw.trim(), 10) : null;

    const delivery: DeliveryObservation = {
      http_status: response.status,
      ttfb_ms: ttfbMs,
      download_duration_ms: downloadMs,
      effective_throughput_bps: throughputBps,
      redirect_count: redirects,
      cache_control: directives,
      cache_max_age_seconds: maxAge,
      cache_age_seconds: ageSec,
      cache_etag_present: response.headers.has("etag"),
      provenance: "observed (http fetch)",
    };

    return {
      url: currentUrl,
      status: response.status,
      body,
      contentType: response.headers.get("content-type"),
      delivery,
    };
  }
}
