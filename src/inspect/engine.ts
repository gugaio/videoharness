import { createHash, randomUUID } from "node:crypto";
import { InspectionEngineError, type InspectionEngine } from "../application/ports/inspection-engine.js";
import type { InspectionCreated, InspectionDetail, ManifestSummary } from "../domain/inspections.js";
import { parseDashMpd } from "./dash.js";
import { probeSegmentBuffer } from "./ffprobe.js";
import { analyzeFmp4, isFmp4Buffer } from "./fmp4.js";
import { buildHlsTrackGroups, isHlsMaster, parseHlsMaster, parseHlsMedia, type HlsMediaPlaylist } from "./hls.js";
import { analyzeMpegTs, isMpegTsBuffer } from "./mpegts.js";
import { safeFetch, SafeFetchError, type FetchResult, type SafeFetchOptions } from "./safe-fetch.js";
import {
  redactUrl,
  type CaptureCoverageEntry,
  type CapturedSegment,
  type ContainerDTO,
  type DeliveryObservation,
  type LivePlaylistObservation,
  type Representation,
  type RepresentationBitrate,
  type RepresentationTimeline,
  type SegmentBitrate,
  type Snapshot,
  type TimelineEntry,
  type UnifiedMedia,
} from "./types.js";

export type LocalEngineOptions = {
  ttlSeconds?: number;
  maxConcurrency?: number;
  windowSeconds?: number;
  maxTotalBytes?: number;
  maxSegmentBytes?: number;
  allowLoopback?: boolean;
  fetchFn?: (url: string, options?: SafeFetchOptions) => Promise<FetchResult>;
};

type JobState = {
  detail: InspectionDetail;
  snapshot: Snapshot | null;
  expiresAtMs: number;
};

type PlannedItem = {
  rep: Representation;
  groupKind: string;
  uri: string;
  index: number;
  isInit: boolean;
  sequence: number | null;
  durationSeconds: number | null;
  startSeconds: number | null;
  byteRange: { offset: number; length: number } | null;
  segmentRef: string;
};

function makeSegmentRef(repId: string, isInit: boolean, index: number, uri: string): string {
  const hash = createHash("sha256")
    .update(`${repId}|${isInit ? "init" : index}|${uri}`)
    .digest("hex")
    .slice(0, 24);
  return `seg_${hash}`;
}

function detectProtocol(url: string, contentType: string | null, text: string): "HLS" | "DASH" {
  const trimmed = text.trimStart();
  if (trimmed.startsWith("#EXTM3U")) return "HLS";
  if (trimmed.startsWith("<?xml") || trimmed.includes("<MPD")) return "DASH";
  const lowerUrl = url.toLowerCase();
  const lowerCt = (contentType ?? "").toLowerCase();
  if (lowerUrl.includes(".m3u8") || lowerCt.includes("mpegurl")) return "HLS";
  if (lowerUrl.includes(".mpd") || lowerCt.includes("dash+xml")) return "DASH";
  throw new SafeFetchError(422, "Formato de manifesto não reconhecido (esperado HLS .m3u8 ou DASH .mpd)");
}

export class LocalInspectionEngine implements InspectionEngine {
  private readonly jobs = new Map<string, JobState>();
  private readonly ttlSeconds: number;
  private readonly maxConcurrency: number;
  private readonly windowSeconds: number;
  private readonly maxTotalBytes: number;
  private readonly maxSegmentBytes: number;
  private readonly allowLoopback: boolean;
  private readonly fetchFn: (url: string, options?: SafeFetchOptions) => Promise<FetchResult>;
  private activeCount = 0;
  private readonly queue: Array<() => void> = [];

  constructor(options: LocalEngineOptions = {}) {
    this.ttlSeconds = options.ttlSeconds ?? 3600;
    this.maxConcurrency = options.maxConcurrency ?? 4;
    this.windowSeconds = options.windowSeconds ?? 10;
    this.maxTotalBytes = options.maxTotalBytes ?? 100_000_000;
    this.maxSegmentBytes = options.maxSegmentBytes ?? 20_000_000;
    this.allowLoopback = options.allowLoopback ?? process.env.VH_ALLOW_LOOPBACK === "1";
    this.fetchFn = options.fetchFn ?? safeFetch;
  }

  async createInspection(url: string): Promise<InspectionCreated> {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new InspectionEngineError(400, "URL inválida");
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new InspectionEngineError(400, "Apenas URLs http/https são suportadas");
    }

    this.pruneExpired();
    const id = randomUUID();
    const now = Date.now();
    const createdAt = new Date(now).toISOString();
    const expiresAt = new Date(now + this.ttlSeconds * 1000).toISOString();

    const detail: InspectionDetail = {
      inspection_id: id,
      status: "queued",
      created_at: createdAt,
      expires_at: expiresAt,
      protocol: null,
      manifest: null,
      error_stage: null,
      error_message: null,
      segments_planned: null,
      segments_captured: null,
      segments_failed: null,
      snapshot_url: null,
    };

    const job: JobState = { detail, snapshot: null, expiresAtMs: now + this.ttlSeconds * 1000 };
    this.jobs.set(id, job);
    this.enqueue(() => this.runInspection(job, url));

    return {
      inspection_id: id,
      status: "queued",
      status_url: `/v1/inspections/${id}`,
      view_url: `/dashboard/inspect/${id}`,
      expires_at: expiresAt,
    };
  }

  async getInspection(inspectionId: string): Promise<InspectionDetail> {
    this.pruneExpired();
    const job = this.jobs.get(inspectionId);
    if (!job) throw new InspectionEngineError(404, "inspeção não encontrada");
    return { ...job.detail };
  }

  async getSnapshot(inspectionId: string): Promise<Snapshot> {
    this.pruneExpired();
    const job = this.jobs.get(inspectionId);
    if (!job) throw new InspectionEngineError(404, "inspeção não encontrada");
    if (!job.snapshot) {
      if (job.detail.status === "failed") {
        throw new InspectionEngineError(409, job.detail.error_message ?? "inspeção falhou");
      }
      throw new InspectionEngineError(409, "snapshot ainda não disponível");
    }
    return job.snapshot;
  }

  private pruneExpired(): void {
    const now = Date.now();
    for (const [id, job] of this.jobs) {
      if (job.expiresAtMs <= now) this.jobs.delete(id);
    }
  }

  private enqueue(task: () => Promise<void>): void {
    const run = () => {
      this.activeCount++;
      task()
        .catch(() => {})
        .finally(() => {
          this.activeCount--;
          const next = this.queue.shift();
          if (next) next();
        });
    };
    if (this.activeCount < this.maxConcurrency) run();
    else this.queue.push(run);
  }

  private async runInspection(job: JobState, url: string): Promise<void> {
    const manifestRequests: { url: string; delivery: DeliveryObservation | null }[] = [];
    const livePlaylists: LivePlaylistObservation[] = [];
    const warnings: string[] = [];
    let stage = "fetching_manifest";

    try {
      job.detail.status = "fetching_manifest";
      const rootFetch = await this.fetchFn(url, {
        maxBytes: 10_000_000,
        allowLoopback: this.allowLoopback,
      });
      manifestRequests.push({ url: redactUrl(rootFetch.url), delivery: rootFetch.delivery });
      if (rootFetch.status >= 400) {
        throw new SafeFetchError(rootFetch.status, `Manifesto retornou HTTP ${rootFetch.status}`);
      }

      stage = "parsing_manifest";
      job.detail.status = "parsing_manifest";
      const manifestText = rootFetch.body.toString("utf-8");
      const protocol = detectProtocol(rootFetch.url, rootFetch.contentType, manifestText);
      job.detail.protocol = protocol;

      let media: UnifiedMedia;
      let summary: ManifestSummary;
      let playlistsFollowed = 0;

      if (protocol === "DASH") {
        media = parseDashMpd(manifestText, rootFetch.url);
        const totalReps = media.track_groups.reduce((n, g) => n + g.representations.length, 0);
        const totalSegs = media.track_groups.reduce(
          (n, g) => n + g.representations.reduce((m, r) => m + r.segments.length, 0),
          0,
        );
        summary = {
          protocol: "DASH",
          kind: "mpd",
          is_live: media.is_live,
          variant_count: totalReps,
          segment_count: totalSegs,
          rendition_count: media.track_groups.length,
        };
      } else if (isHlsMaster(manifestText)) {
        const master = parseHlsMaster(manifestText, rootFetch.url);
        warnings.push(...master.warnings);

        const variantResults: Array<{ variant: (typeof master.variants)[number]; media: HlsMediaPlaylist | null }> = [];
        const renditionResults: Array<{ rendition: (typeof master.renditions)[number]; media: HlsMediaPlaylist | null }> = [];
        const drmMap = new Map<string, { system: string; details: string | null }>();
        let anyLive = false;

        for (const variant of master.variants) {
          try {
            const fetched = await this.fetchFn(variant.uri, {
              maxBytes: 5_000_000,
              allowLoopback: this.allowLoopback,
            });
            playlistsFollowed++;
            manifestRequests.push({ url: redactUrl(fetched.url), delivery: fetched.delivery });
            if (fetched.status >= 400) {
              warnings.push(`Playlist ${variant.id} retornou HTTP ${fetched.status}`);
              variantResults.push({ variant, media: null });
              continue;
            }
            const parsed = parseHlsMedia(fetched.body.toString("utf-8"), fetched.url);
            if (parsed.isLive) anyLive = true;
            for (const d of parsed.drmSystems) drmMap.set(`${d.system}:${d.details ?? ""}`, d);
            if (parsed.isLive) {
              livePlaylists.push(this.buildLiveObservation(variant.id, fetched.url, parsed, fetched.delivery));
            }
            variantResults.push({ variant, media: parsed });
          } catch (err) {
            warnings.push(`Falha ao buscar playlist ${variant.id}: ${err instanceof Error ? err.message : String(err)}`);
            variantResults.push({ variant, media: null });
          }
        }

        for (const rendition of master.renditions) {
          if (!rendition.uri) {
            renditionResults.push({ rendition, media: null });
            continue;
          }
          try {
            const fetched = await this.fetchFn(rendition.uri, {
              maxBytes: 5_000_000,
              allowLoopback: this.allowLoopback,
            });
            playlistsFollowed++;
            manifestRequests.push({ url: redactUrl(fetched.url), delivery: fetched.delivery });
            if (fetched.status >= 400) {
              warnings.push(`Rendition ${rendition.id} retornou HTTP ${fetched.status}`);
              renditionResults.push({ rendition, media: null });
              continue;
            }
            const parsed = parseHlsMedia(fetched.body.toString("utf-8"), fetched.url);
            if (parsed.isLive) anyLive = true;
            for (const d of parsed.drmSystems) drmMap.set(`${d.system}:${d.details ?? ""}`, d);
            renditionResults.push({ rendition, media: parsed });
          } catch (err) {
            warnings.push(`Falha ao buscar rendition ${rendition.id}: ${err instanceof Error ? err.message : String(err)}`);
            renditionResults.push({ rendition, media: null });
          }
        }

        const trackGroups = buildHlsTrackGroups(variantResults, renditionResults);
        media = {
          protocol: "HLS",
          kind: "master",
          is_live: anyLive,
          track_groups: trackGroups,
          drm_systems: [...drmMap.values()],
          protocol_specific: {
            hls: {
              variant_count: master.variants.length,
              rendition_count: master.renditions.length,
            },
          },
          capabilities: {
            manifest_parsing: { status: "supported", reason: null },
            segment_capture: { status: "supported", reason: null },
            container_inspection: { status: "supported", reason: null },
          },
          warnings,
        };
        summary = {
          protocol: "HLS",
          kind: "master",
          is_live: anyLive,
          variant_count: master.variants.length,
          segment_count: trackGroups.reduce((n, g) => n + g.representations.reduce((m, r) => m + r.segments.length, 0), 0),
          rendition_count: master.renditions.length,
        };
      } else {
        const parsed = parseHlsMedia(manifestText, rootFetch.url);
        warnings.push(...parsed.warnings);
        if (parsed.isLive) {
          livePlaylists.push(this.buildLiveObservation("media-0", rootFetch.url, parsed, rootFetch.delivery));
        }
        const totalDur = parsed.segments.reduce((s, seg) => s + (seg.duration_seconds ?? 0), 0);
        const rep: Representation = {
          id: "media-0",
          uri: rootFetch.url,
          codecs: null,
          bandwidth_bps: null,
          average_bandwidth_bps: null,
          resolution: null,
          frame_rate: null,
          audio_sampling_rate: null,
          language: null,
          roles: [],
          init_segment: parsed.initSegment,
          segments: parsed.segments,
          segment_count_declared: parsed.segments.length,
          total_duration_seconds: parsed.segments.length > 0 ? Math.round(totalDur * 1000) / 1000 : null,
        };
        media = {
          protocol: "HLS",
          kind: "media",
          is_live: parsed.isLive,
          track_groups: [{ kind: "video", name: "media", language: null, representations: [rep] }],
          drm_systems: parsed.drmSystems,
          protocol_specific: {
            hls: {
              target_duration: parsed.targetDuration,
              media_sequence: parsed.mediaSequence,
              playlist_type: parsed.playlistType,
            },
          },
          capabilities: {
            manifest_parsing: { status: "supported", reason: null },
            segment_capture: { status: "supported", reason: null },
            container_inspection: { status: "supported", reason: null },
          },
          warnings,
        };
        summary = {
          protocol: "HLS",
          kind: "media",
          is_live: parsed.isLive,
          variant_count: 1,
          segment_count: parsed.segments.length,
          rendition_count: 0,
        };
      }

      job.detail.manifest = summary;

      // Plan segment capture (init + at least 2 segments per rep up to windowSeconds)
      stage = "capturing_segments";
      job.detail.status = "capturing_segments";
      const plan = this.buildCapturePlan(media);
      job.detail.segments_planned = plan.length;
      job.detail.segments_captured = 0;
      job.detail.segments_failed = 0;

      const capturedSegments: CapturedSegment[] = [];
      const capturedBuffers = new Map<string, Buffer>();
      const initBuffersByRep = new Map<string, Buffer>();
      const initTimescalesByRep = new Map<string, Record<string, number>>();
      let totalBytes = 0;

      for (const item of plan) {
        if (totalBytes >= this.maxTotalBytes) {
          warnings.push(`Orçamento de captura atingido (${this.maxTotalBytes} bytes)`);
          break;
        }
        const remaining = Math.min(this.maxSegmentBytes, this.maxTotalBytes - totalBytes);
        const fileName = `${item.rep.id}_${item.isInit ? "init" : `seg_${item.index}`}.bin`;
        try {
          const fetched = await this.fetchFn(item.uri, {
            maxBytes: remaining,
            byteRange: item.byteRange,
            allowLoopback: this.allowLoopback,
          });
          if (fetched.status >= 400) {
            throw new SafeFetchError(fetched.status, `HTTP ${fetched.status}`);
          }
          totalBytes += fetched.body.byteLength;
          const sha256 = createHash("sha256").update(fetched.body).digest("hex");
          capturedBuffers.set(item.segmentRef, fetched.body);
          if (item.isInit) initBuffersByRep.set(item.rep.id, fetched.body);

          capturedSegments.push({
            rep_id: item.rep.id,
            group_kind: item.groupKind,
            uri: redactUrl(item.uri),
            index: item.index,
            is_init: item.isInit,
            segment_ref: item.segmentRef,
            segment_sequence: item.sequence,
            declared_duration_seconds: item.durationSeconds,
            byte_range: item.byteRange,
            byte_size: fetched.body.byteLength,
            bytes_received: fetched.body.byteLength,
            sha256,
            http_status: fetched.status,
            fetched_at: new Date().toISOString(),
            file: fileName,
            error: null,
            delivery: fetched.delivery,
          });
          job.detail.segments_captured = (job.detail.segments_captured ?? 0) + 1;
        } catch (err) {
          capturedSegments.push({
            rep_id: item.rep.id,
            group_kind: item.groupKind,
            uri: redactUrl(item.uri),
            index: item.index,
            is_init: item.isInit,
            segment_ref: item.segmentRef,
            segment_sequence: item.sequence,
            declared_duration_seconds: item.durationSeconds,
            byte_range: item.byteRange,
            byte_size: null,
            bytes_received: 0,
            sha256: null,
            http_status: err instanceof SafeFetchError ? err.status : null,
            fetched_at: new Date().toISOString(),
            file: null,
            error: err instanceof Error ? err.message : String(err),
            delivery: null,
          });
          job.detail.segments_failed = (job.detail.segments_failed ?? 0) + 1;
        }
      }

      // Analyze containers
      stage = "analyzing_containers";
      job.detail.status = "analyzing_containers";
      const containers: ContainerDTO[] = [];

      for (const seg of capturedSegments) {
        if (seg.error || !seg.file) continue;
        const bytes = capturedBuffers.get(seg.segment_ref);
        if (!bytes) continue;

        let kind = "unknown";
        let fmp4 = null;
        let ts = null;
        let samples: ContainerDTO["analysis"]["samples"] = [];
        let samplesTruncated = false;
        let timing = null;
        let analysisError: string | null = null;

        try {
          if (isFmp4Buffer(bytes)) {
            kind = "fmp4";
            const knownTimescales = initTimescalesByRep.get(seg.rep_id);
            const result = analyzeFmp4(bytes, {
              declaredDurationSeconds: seg.declared_duration_seconds,
              ...(knownTimescales ? { knownTimescales } : {}),
            });
            fmp4 = result.fmp4;
            samples = result.samples;
            samplesTruncated = result.samples_truncated;
            timing = result.timing;
            if (seg.is_init && Object.keys(result.fmp4.timescales).length > 0) {
              initTimescalesByRep.set(seg.rep_id, result.fmp4.timescales);
            }
          } else if (isMpegTsBuffer(bytes)) {
            kind = "mpegts";
            const result = analyzeMpegTs(bytes, {
              declaredDurationSeconds: seg.declared_duration_seconds,
            });
            ts = result.ts;
            samples = result.samples;
            samplesTruncated = result.samples_truncated;
            timing = result.timing;
          }
        } catch (err) {
          analysisError = err instanceof Error ? err.message : String(err);
        }

        const probe = !seg.is_init && (kind === "fmp4" || kind === "mpegts")
          ? await probeSegmentBuffer(bytes, kind === "fmp4" ? initBuffersByRep.get(seg.rep_id) : null)
          : null;

        containers.push({
          rep_id: seg.rep_id,
          group_kind: seg.group_kind,
          index: seg.index,
          is_init: seg.is_init,
          file: seg.file,
          byte_size: bytes.byteLength,
          analysis: {
            kind,
            fmp4,
            ts,
            samples,
            samples_truncated: samplesTruncated,
            timing,
            error: analysisError,
          },
          probe,
        });
      }

      // Build timeline, coverage, and bitrate observations
      const segByRef = new Map(capturedSegments.map((s) => [s.segment_ref, s]));
      const timeline: RepresentationTimeline[] = [];
      const coverage: CaptureCoverageEntry[] = [];
      const bitrateObservations: RepresentationBitrate[] = [];

      for (const group of media.track_groups) {
        for (const rep of group.representations) {
          const entries: TimelineEntry[] = [];
          const segBitrates: SegmentBitrate[] = [];

          if (rep.init_segment?.uri) {
            const ref = makeSegmentRef(rep.id, true, -1, rep.init_segment.uri);
            const cap = segByRef.get(ref);
            coverage.push({
              segment_ref: ref,
              rep_id: rep.id,
              group_kind: group.kind,
              index: -1,
              segment_sequence: null,
              start_seconds: null,
              duration_seconds: null,
              status: cap ? (cap.error ? "failed" : "captured") : "available",
              is_init: true,
            });
          }

          rep.segments.forEach((seg, index) => {
            const ref = seg.uri ? makeSegmentRef(rep.id, false, index, seg.uri) : null;
            const cap = ref ? segByRef.get(ref) : undefined;
            const status: TimelineEntry["status"] = cap
              ? cap.error
                ? "failed"
                : "captured"
              : "planned";

            entries.push({
              index,
              segment_sequence: seg.sequence ?? index,
              start_seconds: seg.start_seconds ?? null,
              duration_seconds: seg.duration_seconds,
              status,
              discontinuity: Boolean(seg.discontinuity),
              segment_ref: ref,
            });

            if (ref) {
              coverage.push({
                segment_ref: ref,
                rep_id: rep.id,
                group_kind: group.kind,
                index,
                segment_sequence: seg.sequence ?? index,
                start_seconds: seg.start_seconds ?? null,
                duration_seconds: seg.duration_seconds,
                status: cap ? (cap.error ? "failed" : "captured") : "available",
                is_init: false,
              });
            }

            if (cap && !cap.error && cap.byte_size !== null) {
              const dur = seg.duration_seconds;
              const bitrate = dur && dur > 0 ? Math.round((cap.byte_size * 8) / dur) : null;
              const ratio = bitrate !== null && rep.bandwidth_bps && rep.bandwidth_bps > 0
                ? Math.round((bitrate / rep.bandwidth_bps) * 1000) / 1000
                : null;
              segBitrates.push({
                index,
                byte_size: cap.byte_size,
                duration_seconds: dur,
                duration_provenance: dur !== null ? "declared (manifest)" : "unavailable",
                bitrate_bps: bitrate,
                bitrate_ratio_to_declared: ratio,
                unit_count: 0,
                average_unit_bytes: null,
                largest_unit_bytes: null,
              });
            }
          });

          timeline.push({ rep_id: rep.id, group_kind: group.kind, entries });

          if (segBitrates.length > 0) {
            const validRates = segBitrates.map((s) => s.bitrate_bps).filter((v): v is number => v !== null);
            bitrateObservations.push({
              group_kind: group.kind,
              rep_id: rep.id,
              declared_bandwidth_bps: rep.bandwidth_bps,
              average_bitrate_bps: validRates.length > 0
                ? Math.round(validRates.reduce((a, b) => a + b, 0) / validRates.length)
                : null,
              peak_bitrate_bps: validRates.length > 0 ? Math.max(...validRates) : null,
              lowest_bitrate_bps: validRates.length > 0 ? Math.min(...validRates) : null,
              segments: segBitrates,
            });
          }
        }
      }

      const failedCount = job.detail.segments_failed ?? 0;
      const capturedCount = job.detail.segments_captured ?? 0;
      const terminalStatus = failedCount > 0 && capturedCount > 0
        ? "partial"
        : failedCount > 0 && capturedCount === 0 && plan.length > 0
          ? "partial"
          : "completed";

      const snapshot: Snapshot = {
        schema_version: "1.5",
        analyzer_version: "2.0.0-ts",
        inspection_id: job.detail.inspection_id,
        created_at: job.detail.created_at,
        expires_at: job.detail.expires_at,
        source: {
          display_url: redactUrl(url),
          protocol,
          is_live: media.is_live,
        },
        manifest: summary,
        media,
        capture: {
          window_seconds: this.windowSeconds,
          max_total_bytes: this.maxTotalBytes,
          max_segment_bytes: this.maxSegmentBytes,
          max_playlists_followed: playlistsFollowed,
          planned: plan.length,
          captured: capturedCount,
          failed: failedCount,
          total_bytes: totalBytes,
          coverage,
        },
        segments: capturedSegments,
        timeline,
        containers,
        bitrate_observations: bitrateObservations,
        delivery: {
          manifest_requests: manifestRequests,
          live_playlists: livePlaylists,
          live_note: media.is_live ? "Snapshot pontual de stream ao vivo." : null,
        },
        warnings,
      };

      job.snapshot = snapshot;
      job.detail.status = terminalStatus;
      job.detail.snapshot_url = `/v1/inspections/${job.detail.inspection_id}/snapshot`;
    } catch (error) {
      job.detail.status = "failed";
      job.detail.error_stage = stage;
      job.detail.error_message = error instanceof Error ? error.message : String(error);
    }
  }

  private buildCapturePlan(media: UnifiedMedia): PlannedItem[] {
    const plan: PlannedItem[] = [];
    for (const group of media.track_groups) {
      for (const rep of group.representations) {
        if (rep.init_segment?.uri) {
          plan.push({
            rep,
            groupKind: group.kind,
            uri: rep.init_segment.uri,
            index: -1,
            isInit: true,
            sequence: null,
            durationSeconds: null,
            startSeconds: null,
            byteRange: rep.init_segment.byte_range ?? null,
            segmentRef: makeSegmentRef(rep.id, true, -1, rep.init_segment.uri),
          });
        }

        let accumulated = 0;
        let selected = 0;
        for (let i = 0; i < rep.segments.length; i++) {
          const seg = rep.segments[i]!;
          if (!seg.uri) continue;
          const dur = seg.duration_seconds ?? 0;
          // Always pick at least 2 segments per representation if available, then stop at windowSeconds
          if (selected >= 2 && accumulated >= this.windowSeconds) break;
          plan.push({
            rep,
            groupKind: group.kind,
            uri: seg.uri,
            index: i,
            isInit: false,
            sequence: seg.sequence ?? i,
            durationSeconds: seg.duration_seconds,
            startSeconds: seg.start_seconds ?? null,
            byteRange: seg.byte_range ?? null,
            segmentRef: makeSegmentRef(rep.id, false, i, seg.uri),
          });
          accumulated += dur;
          selected++;
        }
      }
    }
    return plan;
  }

  private buildLiveObservation(
    repId: string | null,
    playlistUrl: string,
    parsed: HlsMediaPlaylist,
    delivery: DeliveryObservation,
  ): LivePlaylistObservation {
    const windowDuration = parsed.segments.reduce((s, seg) => s + (seg.duration_seconds ?? 0), 0);
    const lastSeq = parsed.segments.length > 0 ? parsed.mediaSequence + parsed.segments.length - 1 : null;
    return {
      rep_id: repId,
      playlist_url: redactUrl(playlistUrl),
      observed_at: new Date().toISOString(),
      media_sequence: parsed.mediaSequence,
      last_segment_sequence: lastSeq,
      target_duration_seconds: parsed.targetDuration,
      playlist_window_duration_seconds: Math.round(windowDuration * 1000) / 1000,
      live_edge_program_date_time: parsed.liveEdgeProgramDateTime,
      live_edge_distance_seconds: null,
      delivery,
      advancement: "single_observation",
      provenance: "observed (hls playlist)",
    };
  }
}
