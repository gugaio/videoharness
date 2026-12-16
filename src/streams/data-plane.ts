import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { PlaybackEvent } from "../domain/playback.js";
import type { ByteRange } from "../inspect/types.js";
import { safeFetch, SafeFetchError } from "../inspect/safe-fetch.js";
import { extractCmcd } from "./cmcd.js";
import type { LocalStreamMockEngine } from "./engine.js";
import { evaluatePresetChaos, isValidPreset } from "./presets.js";
import { rewriteHlsForProxy } from "./rewriter.js";

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function classifyKind(pathOrUrl: string): "master" | "variant" | "segment" | "asset" | "license" {
  const lower = pathOrUrl.toLowerCase().split("?")[0] ?? "";
  if (lower.endsWith("master.m3u8") || lower.endsWith(".mpd")) return "master";
  if (lower.endsWith(".m3u8")) return "variant";
  if (lower.endsWith(".ts") || lower.endsWith(".m4s") || lower.endsWith(".mp4") || lower.endsWith(".cmfv") || lower.endsWith(".cmfa")) {
    return "segment";
  }
  return "asset";
}

function parseRangeHeader(header: string | undefined, totalSize: number): { start: number; end: number } | null {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match) return null;
  const startStr = match[1];
  const endStr = match[2];
  let start = startStr ? Number.parseInt(startStr, 10) : 0;
  let end = endStr ? Number.parseInt(endStr, 10) : totalSize - 1;
  if (!startStr && endStr) {
    const suffix = Number.parseInt(endStr, 10);
    start = Math.max(0, totalSize - suffix);
    end = totalSize - 1;
  }
  if (start < 0 || end >= totalSize || start > end) return null;
  return { start, end };
}

const IngestBodySchema = z.object({
  events: z.array(z.record(z.unknown())).max(200),
});

export function registerLocalMockDataPlane(app: FastifyInstance, engine: LocalStreamMockEngine): void {
  // Never expose any control plane under /mock/api
  app.all("/mock/api", async (_req, reply) => reply.code(404).send({ error: "not_found" }));
  app.all("/mock/api/*", async (_req, reply) => reply.code(404).send({ error: "not_found" }));

  // 1. Cloned stream playback: /mock/s/:streamId/*
  app.get("/mock/s/:streamId/*", async (request, reply) => {
    const params = request.params as { streamId: string; "*": string };
    const stream = engine.store.getStream(params.streamId);
    if (!stream) return reply.code(404).send({ error: "stream_not_found" });

    const relPath = params["*"] || "master.m3u8";
    const startedAtMs = Date.now();
    const url = new URL(request.url, "http://localhost");
    const cmcd = extractCmcd(url, request.headers);
    const kind = classifyKind(relPath);
    const chaos = evaluatePresetChaos(stream.active_preset, kind);
    const workspaceSlug = engine.store.getOrCreateWorkspaceSlug(stream.owner_id);

    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Expose-Headers", "Content-Length, Content-Range");

    if (chaos.delayMs > 0) await sleep(chaos.delayMs);
    if (chaos.injectedStatus) {
      const completedAtMs = Date.now();
      engine.store.recordRequest({
        workspaceSlug,
        streamId: stream.id,
        mode: "clone",
        kind,
        targetUrl: relPath,
        status: chaos.injectedStatus,
        durationMs: completedAtMs - startedAtMs,
        bytes: 0,
        clientIp: request.ip,
        activePreset: stream.active_preset,
        rangeResult: "not_requested",
        startedAtMs,
        completedAtMs,
        ...(chaos.intervention ? { intervention: chaos.intervention } : {}),
        ...(chaos.delayMs > 0 ? { addedLatencyMs: chaos.delayMs } : {}),
        injectedStatus: chaos.injectedStatus,
        ...(cmcd ? { cmcd } : {}),
      });
      return reply.code(chaos.injectedStatus).send({ error: "injected_chaos_error" });
    }

    let body: Buffer;
    let contentType: string;
    if (relPath === "live.m3u8") {
      const playlist = engine.getLivePlaylistForStream(stream.id);
      if (!playlist) return reply.code(404).send({ error: "live_playlist_not_available" });
      body = Buffer.from(playlist, "utf-8");
      contentType = "application/vnd.apple.mpegurl";
    } else {
      const resource = engine.store.readResource(stream.id, relPath);
      if (!resource) return reply.code(404).send({ error: "resource_not_found" });
      body = resource.body;
      contentType = resource.contentType;
    }

    const clientRange = typeof request.headers.range === "string" ? request.headers.range : undefined;
    const parsedRange = parseRangeHeader(clientRange, body.byteLength);
    let status = 200;
    let payload = body;
    let contentRange: string | undefined;
    let rangeResult: "not_requested" | "satisfied" | "ignored" = "not_requested";

    if (clientRange) {
      if (parsedRange) {
        payload = body.subarray(parsedRange.start, parsedRange.end + 1);
        status = 206;
        contentRange = `bytes ${parsedRange.start}-${parsedRange.end}/${body.byteLength}`;
        rangeResult = "satisfied";
        reply.header("Content-Range", contentRange);
      } else {
        rangeResult = "ignored";
      }
    }

    const completedAtMs = Date.now();
    engine.store.recordRequest({
      workspaceSlug,
      streamId: stream.id,
      mode: "clone",
      kind,
      targetUrl: relPath,
      status,
      durationMs: completedAtMs - startedAtMs,
      bytes: payload.byteLength,
      clientIp: request.ip,
      activePreset: stream.active_preset,
      rangeResult,
      startedAtMs,
      completedAtMs,
      ...(clientRange ? { clientRange } : {}),
      ...(contentRange ? { contentRange } : {}),
      ...(chaos.intervention ? { intervention: chaos.intervention } : {}),
      ...(chaos.delayMs > 0 ? { addedLatencyMs: chaos.delayMs } : {}),
      ...(cmcd ? { cmcd } : {}),
    });

    reply.header("Accept-Ranges", "bytes");
    reply.header("Content-Type", contentType);
    reply.header("Cache-Control", relPath.endsWith(".m3u8") ? "no-store" : "public, max-age=60");
    return reply.code(status).send(payload);
  });

  // 2. On-demand streaming proxy: /mock/p/:slug/:preset?url=<encoded>
  app.get("/mock/p/:slug/:preset", async (request, reply) => {
    const params = request.params as { slug: string; preset: string };
    const query = request.query as { url?: string };
    if (!query.url) return reply.code(400).send({ error: "parâmetro url obrigatório" });
    if (!isValidPreset(params.preset)) return reply.code(400).send({ error: "preset inválido" });

    const startedAtMs = Date.now();
    const reqUrl = new URL(request.url, "http://localhost");
    const cmcd = extractCmcd(reqUrl, request.headers);
    const kind = classifyKind(query.url);
    const chaos = evaluatePresetChaos(params.preset, kind);

    reply.header("Access-Control-Allow-Origin", "*");
    reply.header("Access-Control-Expose-Headers", "Content-Length, Content-Range");

    if (chaos.delayMs > 0) await sleep(chaos.delayMs);
    if (chaos.injectedStatus) {
      const completedAtMs = Date.now();
      engine.store.recordRequest({
        workspaceSlug: params.slug,
        streamId: "proxy",
        mode: "proxy",
        kind,
        targetUrl: query.url,
        status: chaos.injectedStatus,
        durationMs: completedAtMs - startedAtMs,
        bytes: 0,
        clientIp: request.ip,
        activePreset: params.preset,
        rangeResult: "not_requested",
        startedAtMs,
        completedAtMs,
        ...(chaos.intervention ? { intervention: chaos.intervention } : {}),
        ...(chaos.delayMs > 0 ? { addedLatencyMs: chaos.delayMs } : {}),
        injectedStatus: chaos.injectedStatus,
        ...(cmcd ? { cmcd } : {}),
      });
      return reply.code(chaos.injectedStatus).send({ error: "injected_chaos_error" });
    }

    const clientRange = typeof request.headers.range === "string" ? request.headers.range : undefined;
    let byteRange: ByteRange | null = null;
    if (clientRange) {
      const m = /^bytes=(\d+)-(\d+)$/i.exec(clientRange.trim());
      if (m?.[1] && m[2]) {
        const offset = Number.parseInt(m[1], 10);
        const end = Number.parseInt(m[2], 10);
        if (end >= offset) byteRange = { offset, length: end - offset + 1 };
      }
    }

    try {
      const fetched = await safeFetch(query.url, { maxBytes: 25_000_000, byteRange });
      let outBody = fetched.body;
      const contentType = fetched.contentType ?? "application/octet-stream";

      if (
        kind === "master" ||
        kind === "variant" ||
        contentType.toLowerCase().includes("mpegurl") ||
        outBody.subarray(0, 7).toString("utf-8") === "#EXTM3U"
      ) {
        const proxyPrefix = `/mock/p/${encodeURIComponent(params.slug)}/${encodeURIComponent(params.preset)}`;
        const rewritten = rewriteHlsForProxy(outBody.toString("utf-8"), fetched.url, proxyPrefix);
        outBody = Buffer.from(rewritten, "utf-8");
      }

      const completedAtMs = Date.now();
      engine.store.recordRequest({
        workspaceSlug: params.slug,
        streamId: "proxy",
        mode: "proxy",
        kind,
        targetUrl: query.url,
        status: fetched.status,
        durationMs: completedAtMs - startedAtMs,
        bytes: outBody.byteLength,
        clientIp: request.ip,
        activePreset: params.preset,
        rangeResult: clientRange ? (fetched.status === 206 ? "satisfied" : "ignored") : "not_requested",
        startedAtMs,
        completedAtMs,
        ...(clientRange ? { clientRange } : {}),
        ...(chaos.intervention ? { intervention: chaos.intervention } : {}),
        ...(chaos.delayMs > 0 ? { addedLatencyMs: chaos.delayMs } : {}),
        ...(cmcd ? { cmcd } : {}),
      });

      reply.header("Content-Type", contentType);
      reply.header("Cache-Control", "no-store");
      return reply.code(fetched.status).send(outBody);
    } catch (error) {
      const status = error instanceof SafeFetchError ? error.status : 502;
      const completedAtMs = Date.now();
      engine.store.recordRequest({
        workspaceSlug: params.slug,
        streamId: "proxy",
        mode: "proxy",
        kind,
        targetUrl: query.url,
        status,
        durationMs: completedAtMs - startedAtMs,
        bytes: 0,
        clientIp: request.ip,
        activePreset: params.preset,
        rangeResult: clientRange ? "failed" : "not_requested",
        startedAtMs,
        completedAtMs,
        ...(cmcd ? { cmcd } : {}),
      });
      return reply.code(status).send({ error: error instanceof Error ? error.message : "proxy_error" });
    }
  });

  // 3. Playback observer event ingest: /mock/i/:ingestToken/events
  app.options("/mock/i/:ingestToken/events", async (request, reply) => {
    const origin = request.headers.origin ?? "*";
    reply.header("Access-Control-Allow-Origin", origin);
    reply.header("Access-Control-Allow-Methods", "POST, OPTIONS");
    reply.header("Access-Control-Allow-Headers", "Content-Type");
    return reply.code(204).send();
  });

  app.post("/mock/i/:ingestToken/events", async (request, reply) => {
    const { ingestToken } = request.params as { ingestToken: string };
    const session = engine.store.getPlaybackSessionByIngestToken(ingestToken);
    if (!session) return reply.code(404).send({ error: "session_not_found" });

    const origin = request.headers.origin;
    if (origin) {
      reply.header("Access-Control-Allow-Origin", origin);
    }

    const parsed = IngestBodySchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_events_payload" });

    const nowMs = Date.now();
    const events: PlaybackEvent[] = parsed.data.events.map((raw, idx) => {
      const evType = typeof raw.event_type === "string"
        ? raw.event_type
        : typeof raw.type === "string"
          ? raw.type
          : "unknown";
      const wall = typeof raw.wall_time_ms === "number"
        ? raw.wall_time_ms
        : typeof raw.wallTimeMS === "number"
          ? raw.wallTimeMS
          : nowMs;
      const mono = typeof raw.monotonic_ms === "number"
        ? raw.monotonic_ms
        : typeof raw.monotonicMS === "number"
          ? raw.monotonicMS
          : idx;
      const seq = typeof raw.sequence_number === "number"
        ? raw.sequence_number
        : typeof raw.sequenceNumber === "number"
          ? raw.sequenceNumber
          : idx;
      const mediaTime = typeof raw.media_time_ms === "number"
        ? raw.media_time_ms
        : typeof raw.mediaTimeMS === "number"
          ? raw.mediaTimeMS
          : undefined;
      const bufAhead = typeof raw.buffer_ahead_ms === "number"
        ? raw.buffer_ahead_ms
        : typeof raw.bufferAheadMS === "number"
          ? raw.bufferAheadMS
          : undefined;
      const bitrate = typeof raw.bitrate_kbps === "number"
        ? raw.bitrate_kbps
        : typeof raw.bitrateKbps === "number"
          ? raw.bitrateKbps
          : undefined;
      const throughput = typeof raw.throughput_kbps === "number"
        ? raw.throughput_kbps
        : typeof raw.throughputKbps === "number"
          ? raw.throughputKbps
          : undefined;

      return {
        id: typeof raw.id === "string" ? raw.id : randomUUID(),
        sequence_number: seq,
        event_type: evType,
        wall_time_ms: wall,
        monotonic_ms: mono,
        ...(mediaTime !== undefined ? { media_time_ms: mediaTime } : {}),
        ...(bufAhead !== undefined ? { buffer_ahead_ms: bufAhead } : {}),
        ...(bitrate !== undefined ? { bitrate_kbps: bitrate } : {}),
        ...(throughput !== undefined ? { throughput_kbps: throughput } : {}),
        payload_json: JSON.stringify(raw),
      };
    });

    engine.store.appendPlaybackEvents(session.id, events);
    return reply.code(202).send({ accepted: events.length });
  });
}
