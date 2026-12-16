import { randomBytes, randomUUID } from "node:crypto";
import type {
  ControlLiveInput,
  CreateStreamInput,
  LiveMock,
  LiveMockStatus,
  MockStream,
  MockWorkspace,
  ProxyPlayback,
  ProxyPlaybackInput,
  ProxyRequestFilters,
  WorkspaceRequests,
} from "../domain/streams.js";
import type {
  CreatePlaybackSessionInput,
  CreatedPlaybackSession,
  Finding,
  PlaybackEvent,
  PlaybackSessionFilters,
  PlaybackTimeline,
  RequestPoint,
  SessionListItem,
  SessionSummary,
  TimelineEntry,
} from "../domain/playback.js";
import { StreamMockError, StreamNotFoundError, type StreamMockEngine } from "../application/ports/stream-mock.js";
import { isHlsMaster, parseHlsMaster, parseHlsMedia } from "../inspect/hls.js";
import { safeFetch, type FetchResult, type SafeFetchOptions } from "../inspect/safe-fetch.js";
import { isValidPreset } from "./presets.js";
import { buildLiveHlsWindow } from "./rewriter.js";
import type { StreamStore } from "./store.js";

type LiveState = {
  status: LiveMockStatus;
  windowSegments: number;
  loop: boolean;
  sequence: number;
  timer?: ReturnType<typeof setInterval>;
};

export type LocalStreamMockOptions = {
  store: StreamStore;
  publicBaseUrl: string;
  quotaBytes?: number;
  cloneMaxBytes?: number;
  allowLoopback?: boolean;
  fetchFn?: (url: string, options?: SafeFetchOptions) => Promise<FetchResult>;
};

export class LocalStreamMockEngine implements StreamMockEngine {
  readonly store: StreamStore;
  private readonly publicBaseUrl: string;
  private readonly quotaBytes: number;
  private readonly cloneMaxBytes: number;
  private readonly allowLoopback: boolean;
  private readonly fetchFn: (url: string, options?: SafeFetchOptions) => Promise<FetchResult>;
  private readonly liveStates = new Map<string, LiveState>();

  constructor(options: LocalStreamMockOptions) {
    this.store = options.store;
    this.publicBaseUrl = options.publicBaseUrl.replace(/\/+$/, "");
    this.quotaBytes = options.quotaBytes ?? 5 * 1024 * 1024 * 1024;
    this.cloneMaxBytes = options.cloneMaxBytes ?? 1024 * 1024 * 1024;
    this.allowLoopback = options.allowLoopback ?? process.env.VH_ALLOW_LOOPBACK === "1";
    this.fetchFn = options.fetchFn ?? safeFetch;
  }

  async listStreams(ownerId: string): Promise<MockStream[]> {
    return this.store.listStreams(ownerId).map((row) => this.store.toMockStream(row, this.publicBaseUrl));
  }

  async getStream(ownerId: string, streamId: string): Promise<MockStream> {
    const row = this.store.getOwnedStream(ownerId, streamId);
    if (!row) throw new StreamNotFoundError(streamId);
    return this.store.toMockStream(row, this.publicBaseUrl);
  }

  async createStream(ownerId: string, input: CreateStreamInput): Promise<MockStream> {
    try {
      const parsed = new URL(input.url);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error();
    } catch {
      throw new StreamMockError(400, "URL inválida");
    }

    const id = randomBytes(6).toString("hex");
    const now = new Date().toISOString();
    const format = input.format ?? (input.url.toLowerCase().includes(".mpd") ? "dash" : "hls");
    const mode = input.mode ?? "clone";
    const durationSeconds = input.durationSeconds ?? 30;
    const label = input.label?.trim() || new URL(input.url).hostname;

    const row = {
      id,
      owner_id: ownerId,
      label,
      original_url: input.url,
      active_preset: "clean",
      format,
      protection_mode: input.protectionMode ?? "clear",
      track_selection: input.trackSelection ?? "highest",
      mode,
      capture_status: mode === "clone" ? ("queued" as const) : ("ready" as const),
      capture_progress: mode === "clone" ? 0 : 100,
      requested_duration_seconds: durationSeconds,
      duration_seconds: null,
      total_bytes: 0,
      resource_count: 0,
      video_track_count: 0,
      audio_track_count: 0,
      subtitle_track_count: 0,
      source_live: 0,
      error_code: null,
      error_message: null,
      created_at: now,
      updated_at: now,
    };

    this.store.createStream(row);

    if (mode === "clone") {
      void this.runClone(id, input.url, durationSeconds, input.trackSelection ?? "highest");
    }

    return this.store.toMockStream(row, this.publicBaseUrl);
  }

  async deleteStream(ownerId: string, streamId: string): Promise<void> {
    this.stopLiveTimer(streamId);
    this.liveStates.delete(streamId);
    if (!this.store.deleteStream(ownerId, streamId)) {
      throw new StreamNotFoundError(streamId);
    }
  }

  async setPreset(ownerId: string, streamId: string, preset: string): Promise<MockStream> {
    if (!isValidPreset(preset)) {
      throw new StreamMockError(400, `preset inválido: ${preset}`);
    }
    const row = this.store.getOwnedStream(ownerId, streamId);
    if (!row) throw new StreamNotFoundError(streamId);
    this.store.updateStream(streamId, { active_preset: preset });
    const updated = this.store.getOwnedStream(ownerId, streamId)!;
    return this.store.toMockStream(updated, this.publicBaseUrl);
  }

  async getLive(ownerId: string, streamId: string): Promise<LiveMock> {
    const row = this.store.getOwnedStream(ownerId, streamId);
    if (!row) throw new StreamNotFoundError(streamId);
    const state = this.liveStates.get(streamId) ?? {
      status: "stopped" as const,
      windowSegments: 4,
      loop: true,
      sequence: 0,
    };
    return this.toLiveMock(streamId, state);
  }

  async controlLive(ownerId: string, streamId: string, input: ControlLiveInput): Promise<LiveMock> {
    const row = this.store.getOwnedStream(ownerId, streamId);
    if (!row) throw new StreamNotFoundError(streamId);
    const state: LiveState = this.liveStates.get(streamId) ?? {
      status: "stopped",
      windowSegments: 4,
      loop: true,
      sequence: 0,
    };
    if (input.windowSegments !== undefined) state.windowSegments = input.windowSegments;
    if (input.loop !== undefined) state.loop = input.loop;

    if (input.action === "stop") {
      this.stopLiveTimer(streamId);
      state.status = "stopped";
      state.sequence = 0;
    } else if (input.action === "pause") {
      this.stopLiveTimer(streamId);
      state.status = "paused";
    } else if (input.action === "restart" || input.action === "start" || input.action === "resume") {
      if (input.action === "restart") state.sequence = 0;
      state.status = "playing";
      this.stopLiveTimer(streamId);
      state.timer = setInterval(() => {
        state.sequence++;
      }, 4_000);
      state.timer.unref?.();
    }

    this.liveStates.set(streamId, state);
    return this.toLiveMock(streamId, state);
  }

  getLivePlaylistForStream(streamId: string): string | null {
    const media = this.store.readResource(streamId, "v0.m3u8") ?? this.store.readResource(streamId, "master.m3u8");
    if (!media) return null;
    const state = this.liveStates.get(streamId) ?? {
      status: "stopped" as const,
      windowSegments: 4,
      loop: true,
      sequence: 0,
    };
    return buildLiveHlsWindow(media.body.toString("utf-8"), {
      windowSegments: state.windowSegments,
      sequence: state.sequence,
      loop: state.loop,
      ended: state.status === "ended",
    });
  }

  async getWorkspace(ownerId: string): Promise<MockWorkspace> {
    const slug = this.store.getOrCreateWorkspaceSlug(ownerId);
    return {
      slug,
      playback_url: `${this.publicBaseUrl}/mock/p/${slug}/clean`,
      stored_bytes: this.store.getStoredBytesForOwner(ownerId),
      quota_bytes: this.quotaBytes,
      clone_ttl_hours: 0,
    };
  }

  async createProxyPlayback(ownerId: string, input: ProxyPlaybackInput): Promise<ProxyPlayback> {
    const preset = input.preset ?? "clean";
    if (!isValidPreset(preset)) {
      throw new StreamMockError(400, `preset inválido: ${preset}`);
    }
    const slug = this.store.getOrCreateWorkspaceSlug(ownerId);
    const format = input.format ?? (input.url.toLowerCase().includes(".mpd") ? "dash" : "hls");
    const playbackUrl = `${this.publicBaseUrl}/mock/p/${slug}/${encodeURIComponent(preset)}?url=${encodeURIComponent(input.url)}`;
    return { playback_url: playbackUrl, slug, preset, format };
  }

  async listWorkspaceRequests(ownerId: string, filters: ProxyRequestFilters): Promise<WorkspaceRequests> {
    const slug = this.store.getOrCreateWorkspaceSlug(ownerId);
    const requests = this.store.listRequests(slug, filters);
    let requested = 0;
    let satisfied = 0;
    let issues = 0;
    for (const r of requests) {
      if (r.range_result !== "not_requested") {
        requested++;
        if (r.range_result === "satisfied") satisfied++;
        else issues++;
      }
    }
    return { requests, range_summary: { requested, satisfied, issues } };
  }

  async clearWorkspaceRequests(ownerId: string, filters: ProxyRequestFilters): Promise<void> {
    const slug = this.store.getOrCreateWorkspaceSlug(ownerId);
    this.store.clearRequests(slug, filters);
  }

  async createPlaybackSession(
    ownerId: string,
    input: CreatePlaybackSessionInput,
  ): Promise<CreatedPlaybackSession> {
    const slug = this.store.getOrCreateWorkspaceSlug(ownerId);
    const sessionId = randomUUID();
    const cmcdSessionId = randomUUID();
    const ingestToken = randomBytes(16).toString("hex");
    const nowMs = Date.now();
    const preset = input.preset ?? "clean";
    const contentId = input.contentId ?? input.streamId ?? "stream";

    let playbackUrl: string;
    let streamId = input.streamId ?? "proxy";
    let protectionMode: "clear" | "clearkey" = "clear";

    if (input.streamId) {
      const stream = this.store.getOwnedStream(ownerId, input.streamId);
      if (!stream) throw new StreamNotFoundError(input.streamId);
      protectionMode = stream.protection_mode;
      const path = input.live
        ? `/mock/s/${stream.id}/live.m3u8`
        : `/mock/s/${stream.id}/${stream.format === "dash" ? "manifest.mpd" : "master.m3u8"}`;
      playbackUrl = `${this.publicBaseUrl}${path}`;
    } else if (input.source) {
      playbackUrl = `${this.publicBaseUrl}/mock/p/${slug}/${encodeURIComponent(preset)}?url=${encodeURIComponent(input.source)}`;
      streamId = "proxy";
    } else {
      throw new StreamMockError(400, "source ou stream_id é obrigatório");
    }

    const row = {
      id: sessionId,
      owner_id: ownerId,
      workspace_slug: slug,
      stream_id: streamId,
      cmcd_session_id: cmcdSessionId,
      ingest_token: ingestToken,
      initial_preset: preset,
      content_id: contentId,
      allowed_origin: input.allowedOrigin ?? null,
      observer_connected: 0,
      started_at_ms: nowMs,
      last_seen_at_ms: nowMs,
      created_at_ms: nowMs,
    };
    this.store.createPlaybackSession(row);

    return {
      session: this.store.toPlaybackSession(row),
      cmcd_session_id: cmcdSessionId,
      content_id: contentId,
      playback_url: playbackUrl,
      ingest_url: `${this.publicBaseUrl}/mock/i/${ingestToken}/events`,
      ingest_expires_at_ms: nowMs + 2 * 60 * 60 * 1000,
      protection_mode: protectionMode,
    };
  }

  async listPlaybackSessions(ownerId: string, filters: PlaybackSessionFilters): Promise<SessionListItem[]> {
    const rows = this.store.listPlaybackSessions(ownerId, filters.streamId, filters.preset);
    return rows.map((row) => {
      const requests = this.store.listRequestsByCmcdSession(row.cmcd_session_id);
      const events = this.store.listPlaybackEvents(row.id);
      const session = this.store.toPlaybackSession(row);
      return { session, summary: this.summarizeSession(session, requests, events) };
    });
  }

  async getPlaybackTimeline(
    ownerId: string,
    sessionId: string,
  ): Promise<{ timeline: PlaybackTimeline; findings: Finding[] }> {
    const row = this.store.getPlaybackSessionById(ownerId, sessionId);
    if (!row) throw new StreamNotFoundError(sessionId);

    const session = this.store.toPlaybackSession(row);
    const requests = this.store.listRequestsByCmcdSession(row.cmcd_session_id);
    const events = this.store.listPlaybackEvents(row.id);

    const entries: TimelineEntry[] = [
      ...requests.map((r): TimelineEntry => {
        const point: RequestPoint = {
          request_id: r.id,
          started_at_ms: r.started_at_ms,
          completed_at_ms: r.completed_at_ms,
          duration_ms: r.duration_ms,
          status: r.status,
          bytes: r.bytes,
          kind: r.kind,
          target_url: r.target_url,
          active_preset: r.active_preset,
          ...(r.intervention ? { intervention: r.intervention } : {}),
          ...(r.added_latency_ms !== undefined ? { added_latency_ms: r.added_latency_ms } : {}),
          ...(r.injected_status !== undefined ? { injected_status: r.injected_status } : {}),
          ...(r.cmcd ? { cmcd: r.cmcd } : {}),
        };
        return { kind: "request", at_ms: r.started_at_ms, request: point };
      }),
      ...events.map((event): TimelineEntry => ({ kind: "event", at_ms: event.wall_time_ms, event })),
    ].sort((a, b) => a.at_ms - b.at_ms);

    const summary = this.summarizeSession(session, requests, events);
    const findings = this.buildFindings(requests, events);

    return { timeline: { session, summary, entries }, findings };
  }

  close(): void {
    for (const id of this.liveStates.keys()) this.stopLiveTimer(id);
    this.store.close();
  }

  private stopLiveTimer(streamId: string): void {
    const state = this.liveStates.get(streamId);
    if (state?.timer) {
      clearInterval(state.timer);
      delete state.timer;
    }
  }

  private toLiveMock(streamId: string, state: LiveState): LiveMock {
    const path = `/mock/s/${streamId}/live.m3u8`;
    return {
      status: state.status,
      window_segments: state.windowSegments,
      loop: state.loop,
      playback_path: path,
      playback_url: `${this.publicBaseUrl}${path}`,
      sequence: state.sequence,
    };
  }

  private summarizeSession(
    session: ReturnType<StreamStore["toPlaybackSession"]>,
    requests: ReturnType<StreamStore["listRequestsByCmcdSession"]>,
    events: PlaybackEvent[],
  ): SessionSummary {
    let bytes = 0;
    let errorCount = 0;
    let starvationCount = 0;
    let interventionCount = 0;
    const bitrates: number[] = [];

    for (const r of requests) {
      bytes += r.bytes;
      if (r.status >= 400) errorCount++;
      if (r.intervention) interventionCount++;
      if (r.cmcd?.buffer_starvation) starvationCount++;
      if (r.cmcd?.br_kbps) bitrates.push(r.cmcd.br_kbps);
    }

    let rebufferCount = 0;
    for (const ev of events) {
      if (ev.event_type === "waiting" || ev.event_type === "rebuffer_start") rebufferCount++;
      if (ev.bitrate_kbps) bitrates.push(ev.bitrate_kbps);
    }

    const durationMs = Math.max(0, session.last_seen_at_ms - session.started_at_ms);
    return {
      observed_duration_ms: durationMs,
      request_count: requests.length,
      bytes,
      error_count: errorCount,
      urgent_request_count: 0,
      starvation_count: starvationCount,
      deadline_miss_count: 0,
      intervention_count: interventionCount,
      event_count: events.length,
      rebuffer_count: rebufferCount,
      rebuffer_duration_ms: 0,
      dropped_frames: 0,
      ...(bitrates.length > 0
        ? {
            minimum_bitrate_kbps: Math.min(...bitrates),
            maximum_bitrate_kbps: Math.max(...bitrates),
            average_bitrate_kbps: Math.round(bitrates.reduce((a, b) => a + b, 0) / bitrates.length),
          }
        : {}),
    };
  }

  private buildFindings(
    requests: ReturnType<StreamStore["listRequestsByCmcdSession"]>,
    events: PlaybackEvent[],
  ): Finding[] {
    const findings: Finding[] = [];
    const errors = requests.filter((r) => r.status >= 400);
    if (errors.length > 0) {
      findings.push({
        rule_id: "http_errors",
        rule_version: 1,
        severity: "error",
        confidence: "high",
        message: `${errors.length} requisição(ões) retornaram erro HTTP (>= 400).`,
        occurrences: errors.length,
      });
    }
    const interventions = requests.filter((r) => Boolean(r.intervention));
    if (interventions.length > 0) {
      findings.push({
        rule_id: "preset_interventions",
        rule_version: 1,
        severity: "info",
        confidence: "high",
        message: `${interventions.length} requisição(ões) receberam intervenção de preset de caos.`,
        occurrences: interventions.length,
      });
    }
    const rebuffers = events.filter((e) => e.event_type === "waiting" || e.event_type === "rebuffer_start");
    if (rebuffers.length > 0) {
      findings.push({
        rule_id: "rebuffer_detected",
        rule_version: 1,
        severity: "warning",
        confidence: "medium",
        message: `${rebuffers.length} evento(s) de rebuffer observado(s) no player.`,
        occurrences: rebuffers.length,
      });
    }
    return findings;
  }

  private async runClone(
    streamId: string,
    sourceUrl: string,
    targetDurationSeconds: number,
    trackSelection: "highest" | "all",
  ): Promise<void> {
    try {
      this.store.updateStream(streamId, { capture_status: "capturing", capture_progress: 5 });
      const root = await this.fetchFn(sourceUrl, { maxBytes: 10_000_000, allowLoopback: this.allowLoopback });
      if (root.status >= 400) throw new Error(`Manifesto retornou HTTP ${root.status}`);
      const text = root.body.toString("utf-8");

      if (!text.trimStart().startsWith("#EXTM3U")) {
        // DASH MPD: store manifest directly for POC playback
        this.store.saveResource(streamId, "manifest.mpd", "application/dash+xml", root.body);
        this.store.updateStream(streamId, {
          capture_status: "ready",
          capture_progress: 100,
          format: "dash",
          total_bytes: root.body.byteLength,
          resource_count: 1,
          video_track_count: 1,
        });
        return;
      }

      let totalBytes = 0;
      let resourceCount = 0;
      let videoTracks = 0;
      let capturedDuration = 0;

      const cloneMediaPlaylist = async (playlistUrl: string, localName: string): Promise<{ duration: number; isLive: boolean }> => {
        const fetched = await this.fetchFn(playlistUrl, { maxBytes: 5_000_000, allowLoopback: this.allowLoopback });
        if (fetched.status >= 400) throw new Error(`Playlist retornou HTTP ${fetched.status}`);
        const media = parseHlsMedia(fetched.body.toString("utf-8"), fetched.url);
        const outLines: string[] = [
          "#EXTM3U",
          "#EXT-X-VERSION:6",
          `#EXT-X-TARGETDURATION:${Math.ceil(media.targetDuration ?? 6)}`,
          "#EXT-X-MEDIA-SEQUENCE:0",
          "#EXT-X-PLAYLIST-TYPE:VOD",
        ];

        const prefix = localName.replace(/\.m3u8$/, "");
        if (media.initSegment?.uri) {
          const initRes = await this.fetchFn(media.initSegment.uri, {
            maxBytes: 10_000_000,
            byteRange: media.initSegment.byte_range ?? null,
            allowLoopback: this.allowLoopback,
          });
          if (initRes.status < 400) {
            const initName = `${prefix}_init.mp4`;
            this.store.saveResource(streamId, initName, initRes.contentType ?? "video/mp4", initRes.body);
            totalBytes += initRes.body.byteLength;
            resourceCount++;
            outLines.push(`#EXT-X-MAP:URI="${initName}"`);
          }
        }

        let accDur = 0;
        let segIdx = 0;
        for (const seg of media.segments) {
          if (!seg.uri) continue;
          if (accDur >= targetDurationSeconds && segIdx >= 2) break;
          if (totalBytes >= this.cloneMaxBytes) break;
          const segRes = await this.fetchFn(seg.uri, {
            maxBytes: Math.min(20_000_000, this.cloneMaxBytes - totalBytes),
            byteRange: seg.byte_range ?? null,
            allowLoopback: this.allowLoopback,
          });
          if (segRes.status >= 400) continue;
          const ext = seg.uri.includes(".m4s") ? "m4s" : seg.uri.includes(".mp4") ? "mp4" : "ts";
          const segName = `${prefix}_seg_${segIdx}.${ext}`;
          this.store.saveResource(streamId, segName, segRes.contentType ?? "video/mp2t", segRes.body);
          totalBytes += segRes.body.byteLength;
          resourceCount++;
          const dur = seg.duration_seconds ?? 4;
          accDur += dur;
          outLines.push(`#EXTINF:${dur.toFixed(3)},`, segName);
          segIdx++;
        }
        outLines.push("#EXT-X-ENDLIST");

        const playlistBuf = Buffer.from(`${outLines.join("\n")}\n`, "utf-8");
        this.store.saveResource(streamId, localName, "application/vnd.apple.mpegurl", playlistBuf);
        totalBytes += playlistBuf.byteLength;
        resourceCount++;
        return { duration: accDur, isLive: media.isLive };
      };

      if (isHlsMaster(text)) {
        const master = parseHlsMaster(text, root.url);
        const sorted = [...master.variants].sort((a, b) => (b.bandwidth ?? 0) - (a.bandwidth ?? 0));
        const selected = trackSelection === "highest" ? sorted.slice(0, 1) : sorted.slice(0, 4);
        const masterLines: string[] = ["#EXTM3U", "#EXT-X-VERSION:6"];
        let anyLive = false;

        for (let i = 0; i < selected.length; i++) {
          const variant = selected[i]!;
          const localName = `v${i}.m3u8`;
          const res = await cloneMediaPlaylist(variant.uri, localName);
          if (res.isLive) anyLive = true;
          capturedDuration = Math.max(capturedDuration, res.duration);
          videoTracks++;

          const attrs: string[] = [];
          if (variant.bandwidth) attrs.push(`BANDWIDTH=${variant.bandwidth}`);
          if (variant.resolution) attrs.push(`RESOLUTION=${variant.resolution.width}x${variant.resolution.height}`);
          if (variant.codecs) attrs.push(`CODECS="${variant.codecs}"`);
          masterLines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, localName);
          this.store.updateStream(streamId, {
            capture_progress: Math.min(95, Math.round(((i + 1) / selected.length) * 90)),
          });
        }

        const masterBuf = Buffer.from(`${masterLines.join("\n")}\n`, "utf-8");
        this.store.saveResource(streamId, "master.m3u8", "application/vnd.apple.mpegurl", masterBuf);
        totalBytes += masterBuf.byteLength;
        resourceCount++;

        this.store.updateStream(streamId, {
          capture_status: "ready",
          capture_progress: 100,
          duration_seconds: Math.round(capturedDuration * 100) / 100,
          total_bytes: totalBytes,
          resource_count: resourceCount,
          video_track_count: videoTracks,
          source_live: anyLive ? 1 : 0,
        });
      } else {
        const res = await cloneMediaPlaylist(root.url, "master.m3u8");
        this.store.updateStream(streamId, {
          capture_status: "ready",
          capture_progress: 100,
          duration_seconds: Math.round(res.duration * 100) / 100,
          total_bytes: totalBytes,
          resource_count: resourceCount,
          video_track_count: 1,
          source_live: res.isLive ? 1 : 0,
        });
      }
    } catch (error) {
      this.store.updateStream(streamId, {
        capture_status: "failed",
        error_code: "clone_failed",
        error_message: error instanceof Error ? error.message : String(error),
      });
    }
  }
}
