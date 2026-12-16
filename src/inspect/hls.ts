import type { ByteRange, DrmSystem, Representation, SegmentDeclaration, TrackGroup } from "./types.js";

export type HlsMasterVariant = {
  id: string;
  uri: string;
  bandwidth: number | null;
  averageBandwidth: number | null;
  codecs: string | null;
  resolution: { width: number; height: number } | null;
  frameRate: number | null;
  audioGroup: string | null;
  subtitlesGroup: string | null;
};

export type HlsRendition = {
  id: string;
  type: "AUDIO" | "SUBTITLES" | "VIDEO" | "CLOSED-CAPTIONS";
  groupId: string;
  name: string;
  language: string | null;
  uri: string | null;
  isDefault: boolean;
  autoselect: boolean;
  forced: boolean;
};

export type HlsMasterPlaylist = {
  kind: "master";
  variants: HlsMasterVariant[];
  renditions: HlsRendition[];
  warnings: string[];
};

export type HlsMediaPlaylist = {
  kind: "media";
  isLive: boolean;
  playlistType: string | null;
  targetDuration: number | null;
  mediaSequence: number;
  initSegment: SegmentDeclaration | null;
  segments: SegmentDeclaration[];
  drmSystems: DrmSystem[];
  liveEdgeProgramDateTime: string | null;
  warnings: string[];
};

function parseAttributes(raw: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const key = match[1];
    const value = match[3] ?? match[4] ?? "";
    if (key) attrs[key] = value;
  }
  return attrs;
}

function parseByteRange(raw: string, prevEnd: number): ByteRange | null {
  const parts = raw.trim().split("@");
  const length = Number.parseInt(parts[0] ?? "", 10);
  if (!Number.isFinite(length) || length <= 0) return null;
  const offset = parts[1] !== undefined ? Number.parseInt(parts[1], 10) : prevEnd;
  if (!Number.isFinite(offset) || offset < 0) return null;
  return { offset, length };
}

function resolveUri(uri: string, baseUrl: string): string {
  try {
    return new URL(uri, baseUrl).toString();
  } catch {
    return uri;
  }
}

export function isHlsMaster(text: string): boolean {
  return text.includes("#EXT-X-STREAM-INF:");
}

export function parseHlsMaster(text: string, baseUrl: string): HlsMasterPlaylist {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  const variants: HlsMasterVariant[] = [];
  const renditions: HlsRendition[] = [];
  const warnings: string[] = [];

  let variantIdx = 0;
  let renditionIdx = 0;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      const type = (attrs.TYPE ?? "").toUpperCase();
      if (type === "AUDIO" || type === "SUBTITLES" || type === "VIDEO" || type === "CLOSED-CAPTIONS") {
        renditions.push({
          id: `${type.toLowerCase()}-${renditionIdx++}`,
          type,
          groupId: attrs["GROUP-ID"] ?? "",
          name: attrs.NAME ?? `${type.toLowerCase()}-${renditionIdx}`,
          language: attrs.LANGUAGE ?? null,
          uri: attrs.URI ? resolveUri(attrs.URI, baseUrl) : null,
          isDefault: attrs.DEFAULT === "YES",
          autoselect: attrs.AUTOSELECT === "YES",
          forced: attrs.FORCED === "YES",
        });
      }
      continue;
    }

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      let uriLine = "";
      for (let j = i + 1; j < lines.length; j++) {
        const candidate = lines[j] ?? "";
        if (!candidate || candidate.startsWith("#")) continue;
        uriLine = candidate;
        i = j;
        break;
      }
      if (!uriLine) {
        warnings.push("EXT-X-STREAM-INF sem URI subsequente");
        continue;
      }
      const resMatch = /^(\d+)x(\d+)$/.exec(attrs.RESOLUTION ?? "");
      const resolution = resMatch?.[1] && resMatch[2]
        ? { width: Number.parseInt(resMatch[1], 10), height: Number.parseInt(resMatch[2], 10) }
        : null;
      const bw = attrs.BANDWIDTH ? Number.parseInt(attrs.BANDWIDTH, 10) : null;
      const avgBw = attrs["AVERAGE-BANDWIDTH"] ? Number.parseInt(attrs["AVERAGE-BANDWIDTH"], 10) : null;
      const fps = attrs["FRAME-RATE"] ? Number.parseFloat(attrs["FRAME-RATE"]) : null;

      variants.push({
        id: `v${variantIdx++}`,
        uri: resolveUri(uriLine, baseUrl),
        bandwidth: Number.isFinite(bw) ? bw : null,
        averageBandwidth: Number.isFinite(avgBw) ? avgBw : null,
        codecs: attrs.CODECS ?? null,
        resolution,
        frameRate: Number.isFinite(fps) ? fps : null,
        audioGroup: attrs.AUDIO ?? null,
        subtitlesGroup: attrs.SUBTITLES ?? null,
      });
    }
  }

  return { kind: "master", variants, renditions, warnings };
}

function classifyHlsDrm(method: string, keyFormat: string | null): DrmSystem | null {
  if (!method || method === "NONE") return null;
  const fmt = (keyFormat ?? "").toLowerCase();
  if (fmt.includes("fairplay") || fmt.includes("com.apple.streamingkeydelivery")) {
    return { system: "FairPlay", details: `${method} (${keyFormat})` };
  }
  if (fmt.includes("edef8ba9-79d6-4ace-a3c8-27dcd51d21ed")) {
    return { system: "Widevine", details: `${method} (${keyFormat})` };
  }
  if (fmt.includes("9a04f079-9840-4286-ab92-e65be0885f95") || fmt.includes("microsoft.playready")) {
    return { system: "PlayReady", details: `${method} (${keyFormat})` };
  }
  return { system: method, details: keyFormat ?? null };
}

export function parseHlsMedia(text: string, baseUrl: string): HlsMediaPlaylist {
  const lines = text.split(/\r?\n/).map((line) => line.trim());
  let mediaSequence = 0;
  let targetDuration: number | null = null;
  let playlistType: string | null = null;
  let hasEndlist = false;
  let initSegment: SegmentDeclaration | null = null;
  const segments: SegmentDeclaration[] = [];
  const drmMap = new Map<string, DrmSystem>();
  const warnings: string[] = [];

  let pendingDuration: number | null = null;
  let pendingByteRange: ByteRange | null = null;
  let pendingDiscontinuity = false;
  let prevByteRangeEnd = 0;
  let elapsed = 0;
  let lastProgramDateTime: string | null = null;

  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      const val = Number.parseFloat(line.slice("#EXT-X-TARGETDURATION:".length));
      if (Number.isFinite(val)) targetDuration = val;
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      const val = Number.parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10);
      if (Number.isFinite(val)) mediaSequence = val;
    } else if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      playlistType = line.slice("#EXT-X-PLAYLIST-TYPE:".length).trim().toUpperCase();
    } else if (line === "#EXT-X-ENDLIST") {
      hasEndlist = true;
    } else if (line === "#EXT-X-DISCONTINUITY") {
      pendingDiscontinuity = true;
    } else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
      lastProgramDateTime = line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim();
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
      const drm = classifyHlsDrm(attrs.METHOD ?? "", attrs.KEYFORMAT ?? null);
      if (drm) drmMap.set(`${drm.system}:${drm.details ?? ""}`, drm);
    } else if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MAP:".length));
      if (attrs.URI && !initSegment) {
        const range = attrs.BYTERANGE ? parseByteRange(attrs.BYTERANGE, 0) : null;
        initSegment = {
          uri: resolveUri(attrs.URI, baseUrl),
          duration_seconds: null,
          template: null,
          timescale: null,
          template_duration: null,
          start_number: null,
          byte_range: range,
        };
      }
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      pendingByteRange = parseByteRange(line.slice("#EXT-X-BYTERANGE:".length), prevByteRangeEnd);
      if (pendingByteRange) prevByteRangeEnd = pendingByteRange.offset + pendingByteRange.length;
    } else if (line.startsWith("#EXTINF:")) {
      const raw = line.slice("#EXTINF:".length).split(",")[0] ?? "";
      const val = Number.parseFloat(raw);
      pendingDuration = Number.isFinite(val) ? val : null;
    } else if (!line.startsWith("#")) {
      const segIndex = segments.length;
      const startSeconds = Math.round(elapsed * 1000) / 1000;
      if (pendingDuration !== null) elapsed += pendingDuration;
      segments.push({
        uri: resolveUri(line, baseUrl),
        duration_seconds: pendingDuration,
        template: null,
        timescale: null,
        template_duration: null,
        start_number: null,
        byte_range: pendingByteRange,
        discontinuity: pendingDiscontinuity,
        sequence: mediaSequence + segIndex,
        start_seconds: startSeconds,
      });
      pendingDuration = null;
      pendingByteRange = null;
      pendingDiscontinuity = false;
    }
  }

  return {
    kind: "media",
    isLive: !hasEndlist && playlistType !== "VOD",
    playlistType,
    targetDuration,
    mediaSequence,
    initSegment,
    segments,
    drmSystems: [...drmMap.values()],
    liveEdgeProgramDateTime: lastProgramDateTime,
    warnings,
  };
}

export function buildHlsTrackGroups(
  variants: Array<{ variant: HlsMasterVariant; media: HlsMediaPlaylist | null }>,
  renditions: Array<{ rendition: HlsRendition; media: HlsMediaPlaylist | null }>,
): TrackGroup[] {
  const groups: TrackGroup[] = [];

  if (variants.length > 0) {
    const reps: Representation[] = variants.map(({ variant, media }) => {
      const segs = media?.segments ?? [];
      const totalDuration = segs.reduce((sum, s) => sum + (s.duration_seconds ?? 0), 0);
      return {
        id: variant.id,
        uri: variant.uri,
        codecs: variant.codecs,
        bandwidth_bps: variant.bandwidth,
        average_bandwidth_bps: variant.averageBandwidth,
        resolution: variant.resolution,
        frame_rate: variant.frameRate,
        audio_sampling_rate: null,
        language: null,
        roles: [],
        init_segment: media?.initSegment ?? null,
        segments: segs,
        segment_count_declared: segs.length,
        total_duration_seconds: segs.length > 0 ? Math.round(totalDuration * 1000) / 1000 : null,
      };
    });
    groups.push({ kind: "video", name: "video", language: null, representations: reps });
  }

  for (const kind of ["audio", "subtitles"] as const) {
    const matching = renditions.filter((r) => r.rendition.type.toLowerCase() === kind);
    if (matching.length === 0) continue;
    const reps: Representation[] = matching.map(({ rendition, media }) => {
      const segs = media?.segments ?? [];
      const totalDuration = segs.reduce((sum, s) => sum + (s.duration_seconds ?? 0), 0);
      const roles: string[] = [];
      if (rendition.isDefault) roles.push("default");
      if (rendition.forced) roles.push("forced");
      return {
        id: rendition.id,
        uri: rendition.uri,
        codecs: null,
        bandwidth_bps: null,
        average_bandwidth_bps: null,
        resolution: null,
        frame_rate: null,
        audio_sampling_rate: null,
        language: rendition.language,
        roles,
        init_segment: media?.initSegment ?? null,
        segments: segs,
        segment_count_declared: segs.length,
        total_duration_seconds: segs.length > 0 ? Math.round(totalDuration * 1000) / 1000 : null,
      };
    });
    groups.push({ kind, name: kind, language: null, representations: reps });
  }

  return groups;
}
