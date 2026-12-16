import { createHash } from "node:crypto";
import type {
  DashDrmDeclaration,
  DashPsshDeclaration,
  DrmSystem,
  Representation,
  SegmentDeclaration,
  TrackGroup,
  UnifiedMedia,
} from "./types.js";

type XmlNode = {
  tag: string;
  attrs: Record<string, string>;
  text: string;
  children: XmlNode[];
};

const MAX_SEGMENTS_PER_REP = 200;

const DRM_SCHEME_NAMES: Record<string, string> = {
  "urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed": "Widevine",
  "urn:uuid:9a04f079-9840-4286-ab92-e65be0885f95": "PlayReady",
  "urn:uuid:94ce86fb-07ff-4f43-adb8-93d2fa968ca2": "FairPlay",
  "urn:uuid:e2719d58-a985-b3c9-781a-b030af78d30e": "ClearKey",
  "urn:mpeg:dash:mp4protection:2011": "CENC",
};

function decodeXmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function parseXml(xml: string): XmlNode | null {
  const cleaned = xml
    .replace(/<\?[\s\S]*?\?>/g, "")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");

  const stack: XmlNode[] = [];
  let root: XmlNode | null = null;
  const tokenRegex = /<(\/)?([A-Za-z0-9_.:-]+)([^>]*?)(\/)?>|([^<]+)/g;
  let match: RegExpExecArray | null;

  while ((match = tokenRegex.exec(cleaned)) !== null) {
    const [, isClose, rawTag, rawAttrs, isSelfClose, textChunk] = match;
    if (textChunk !== undefined) {
      const current = stack[stack.length - 1];
      if (current) current.text += decodeXmlEntities(textChunk);
      continue;
    }
    const tag = (rawTag ?? "").split(":").pop() ?? "";
    if (isClose) {
      while (stack.length > 0) {
        const popped = stack.pop();
        if (popped?.tag === tag) break;
      }
      continue;
    }

    const attrs: Record<string, string> = {};
    const attrRegex = /([A-Za-z0-9_.:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
    let attrMatch: RegExpExecArray | null;
    while ((attrMatch = attrRegex.exec(rawAttrs ?? "")) !== null) {
      const fullKey = attrMatch[1];
      const val = decodeXmlEntities(attrMatch[2] ?? attrMatch[3] ?? "");
      if (fullKey) {
        attrs[fullKey] = val;
        const shortKey = fullKey.split(":").pop();
        if (shortKey && !(shortKey in attrs)) attrs[shortKey] = val;
      }
    }

    const node: XmlNode = { tag, attrs, text: "", children: [] };
    const parent = stack[stack.length - 1];
    if (parent) parent.children.push(node);
    else root = node;

    if (!isSelfClose) stack.push(node);
  }

  return root;
}

function childrenByTag(node: XmlNode, tag: string): XmlNode[] {
  return node.children.filter((c) => c.tag === tag);
}

function firstChild(node: XmlNode, tag: string): XmlNode | undefined {
  return node.children.find((c) => c.tag === tag);
}

export function parseIsoDuration(raw: string | undefined): number | null {
  if (!raw) return null;
  const match = /^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(raw.trim());
  if (!match) return null;
  const days = match[1] ? Number.parseFloat(match[1]) : 0;
  const hours = match[2] ? Number.parseFloat(match[2]) : 0;
  const minutes = match[3] ? Number.parseFloat(match[3]) : 0;
  const seconds = match[4] ? Number.parseFloat(match[4]) : 0;
  return days * 86400 + hours * 3600 + minutes * 60 + seconds;
}

function parseFrameRate(raw: string | undefined): number | null {
  if (!raw) return null;
  if (raw.includes("/")) {
    const [num, den] = raw.split("/").map(Number);
    if (num && den && Number.isFinite(num) && Number.isFinite(den) && den > 0) {
      return Math.round((num / den) * 1000) / 1000;
    }
    return null;
  }
  const parsed = Number.parseFloat(raw);
  return Number.isFinite(parsed) ? parsed : null;
}

function resolveDashUrl(rel: string, base: string): string {
  try {
    return new URL(rel, base).toString();
  } catch {
    return rel;
  }
}

function expandTemplate(
  template: string,
  vars: { repId: string; bandwidth?: number | null; number?: number; time?: number },
): string {
  return template.replace(/\$(RepresentationID|Bandwidth|Number|Time)(?:%0(\d+)d)?\$/g, (_m, name: string, pad?: string) => {
    let val: string;
    if (name === "RepresentationID") val = vars.repId;
    else if (name === "Bandwidth") val = String(vars.bandwidth ?? 0);
    else if (name === "Number") val = String(vars.number ?? 0);
    else if (name === "Time") val = String(vars.time ?? 0);
    else val = "";
    if (pad) {
      const width = Number.parseInt(pad, 10);
      if (Number.isFinite(width)) return val.padStart(width, "0");
    }
    return val;
  });
}

function parsePsshNode(node: XmlNode): DashPsshDeclaration {
  const raw = node.text.replace(/\s+/g, "");
  if (!raw) {
    return { encoded_length: 0, decoded_size: null, sha256: null, status: "empty" };
  }
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw) || raw.length % 4 !== 0) {
    return { encoded_length: raw.length, decoded_size: null, sha256: null, status: "invalid_base64" };
  }
  const buf = Buffer.from(raw, "base64");
  return {
    encoded_length: raw.length,
    decoded_size: buf.byteLength,
    sha256: createHash("sha256").update(buf).digest("hex"),
    status: "valid",
  };
}

function extractContentProtections(
  node: XmlNode,
  ctx: {
    scope: "period" | "adaptation_set" | "representation";
    periodIndex: number;
    periodId: string | null;
    adaptationSetId: string | null;
    representationId: string | null;
    groupKind: string | null;
  },
): DashDrmDeclaration[] {
  const results: DashDrmDeclaration[] = [];
  for (const cp of childrenByTag(node, "ContentProtection")) {
    const schemeIdUri = (cp.attrs.schemeIdUri ?? "").trim();
    if (!schemeIdUri) continue;
    const system = DRM_SCHEME_NAMES[schemeIdUri.toLowerCase()] ?? schemeIdUri;
    const defaultKid = cp.attrs.default_KID ?? cp.attrs["cenc:default_KID"];
    const psshNodes = childrenByTag(cp, "pssh").map(parsePsshNode);
    results.push({
      scope: ctx.scope,
      period_index: ctx.periodIndex,
      period_id: ctx.periodId,
      adaptation_set_id: ctx.adaptationSetId,
      representation_id: ctx.representationId,
      group_kind: ctx.groupKind,
      system,
      scheme_id_uri: schemeIdUri,
      value: cp.attrs.value ?? null,
      default_kids: defaultKid ? [defaultKid] : [],
      pssh: psshNodes,
      provenance: "declared (mpd ContentProtection)",
    });
  }
  return results;
}

function inferGroupKind(asNode: XmlNode, firstRep?: XmlNode): string {
  const ct = (asNode.attrs.contentType ?? "").toLowerCase();
  if (ct === "video" || ct === "audio" || ct === "text") return ct === "text" ? "subtitles" : ct;
  const mime = (asNode.attrs.mimeType ?? firstRep?.attrs.mimeType ?? "").toLowerCase();
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("text/") || mime.includes("ttml") || mime.includes("vtt")) return "subtitles";
  return "other";
}

function materializeTemplateSegments(
  tpl: XmlNode,
  baseUrl: string,
  repId: string,
  bandwidth: number | null,
  periodDurationSeconds: number | null,
): { initSegment: SegmentDeclaration | null; segments: SegmentDeclaration[] } {
  const timescale = Number.parseInt(tpl.attrs.timescale ?? "1", 10) || 1;
  const startNumber = Number.parseInt(tpl.attrs.startNumber ?? "1", 10);
  const effectiveStart = Number.isFinite(startNumber) ? startNumber : 1;
  const initTpl = tpl.attrs.initialization;
  const mediaTpl = tpl.attrs.media;

  const initSegment: SegmentDeclaration | null = initTpl
    ? {
        uri: resolveDashUrl(expandTemplate(initTpl, { repId, bandwidth }), baseUrl),
        duration_seconds: null,
        template: initTpl,
        timescale,
        template_duration: null,
        start_number: effectiveStart,
      }
    : null;

  const segments: SegmentDeclaration[] = [];
  if (!mediaTpl) return { initSegment, segments };

  const timeline = firstChild(tpl, "SegmentTimeline");
  if (timeline) {
    let currentTime = 0;
    let currentNumber = effectiveStart;
    for (const sNode of childrenByTag(timeline, "S")) {
      if (sNode.attrs.t !== undefined) {
        const t = Number.parseInt(sNode.attrs.t, 10);
        if (Number.isFinite(t)) currentTime = t;
      }
      const d = Number.parseInt(sNode.attrs.d ?? "0", 10);
      const r = Number.parseInt(sNode.attrs.r ?? "0", 10);
      if (!Number.isFinite(d) || d <= 0) continue;
      const count = r < 0 ? 1 : r + 1;
      for (let k = 0; k < count && segments.length < MAX_SEGMENTS_PER_REP; k++) {
        const uri = resolveDashUrl(
          expandTemplate(mediaTpl, { repId, bandwidth, number: currentNumber, time: currentTime }),
          baseUrl,
        );
        segments.push({
          uri,
          duration_seconds: Math.round((d / timescale) * 1000) / 1000,
          template: mediaTpl,
          timescale,
          template_duration: d,
          start_number: effectiveStart,
          sequence: currentNumber,
          start_seconds: Math.round((currentTime / timescale) * 1000) / 1000,
        });
        currentTime += d;
        currentNumber++;
      }
    }
  } else if (tpl.attrs.duration) {
    const dur = Number.parseInt(tpl.attrs.duration, 10);
    if (Number.isFinite(dur) && dur > 0) {
      const segSec = dur / timescale;
      const count = periodDurationSeconds
        ? Math.min(MAX_SEGMENTS_PER_REP, Math.max(1, Math.ceil(periodDurationSeconds / segSec)))
        : 10;
      for (let k = 0; k < count; k++) {
        const num = effectiveStart + k;
        const uri = resolveDashUrl(expandTemplate(mediaTpl, { repId, bandwidth, number: num }), baseUrl);
        segments.push({
          uri,
          duration_seconds: Math.round(segSec * 1000) / 1000,
          template: mediaTpl,
          timescale,
          template_duration: dur,
          start_number: effectiveStart,
          sequence: num,
          start_seconds: Math.round(k * segSec * 1000) / 1000,
        });
      }
    }
  }

  return { initSegment, segments };
}

export function parseDashMpd(xml: string, manifestUrl: string): UnifiedMedia {
  const mpd = parseXml(xml);
  const warnings: string[] = [];
  if (!mpd || mpd.tag !== "MPD") {
    throw new Error("Manifesto DASH inválido: elemento raiz <MPD> não encontrado");
  }

  const isLive = (mpd.attrs.type ?? "static").toLowerCase() === "dynamic";
  const mpdDuration = parseIsoDuration(mpd.attrs.mediaPresentationDuration);
  const mpdBase = firstChild(mpd, "BaseURL")?.text.trim();
  const rootBase = mpdBase ? resolveDashUrl(mpdBase, manifestUrl) : manifestUrl;

  const trackGroups: TrackGroup[] = [];
  const dashDrm: DashDrmDeclaration[] = [];
  const drmSystemsMap = new Map<string, DrmSystem>();

  const periods = childrenByTag(mpd, "Period");
  periods.forEach((period, periodIndex) => {
    const periodId = period.attrs.id ?? null;
    const periodDuration = parseIsoDuration(period.attrs.duration) ?? mpdDuration;
    const periodBaseRaw = firstChild(period, "BaseURL")?.text.trim();
    const periodBase = periodBaseRaw ? resolveDashUrl(periodBaseRaw, rootBase) : rootBase;

    for (const drm of extractContentProtections(period, {
      scope: "period",
      periodIndex,
      periodId,
      adaptationSetId: null,
      representationId: null,
      groupKind: null,
    })) {
      dashDrm.push(drm);
      drmSystemsMap.set(drm.system, { system: drm.system, details: drm.scheme_id_uri });
    }

    for (const asNode of childrenByTag(period, "AdaptationSet")) {
      const repNodes = childrenByTag(asNode, "Representation");
      const groupKind = inferGroupKind(asNode, repNodes[0]);
      const asId = asNode.attrs.id ?? null;
      const asBaseRaw = firstChild(asNode, "BaseURL")?.text.trim();
      const asBase = asBaseRaw ? resolveDashUrl(asBaseRaw, periodBase) : periodBase;
      const asTpl = firstChild(asNode, "SegmentTemplate");
      const asRoles = childrenByTag(asNode, "Role").map((r) => r.attrs.value).filter((v): v is string => Boolean(v));

      for (const drm of extractContentProtections(asNode, {
        scope: "adaptation_set",
        periodIndex,
        periodId,
        adaptationSetId: asId,
        representationId: null,
        groupKind,
      })) {
        dashDrm.push(drm);
        drmSystemsMap.set(drm.system, { system: drm.system, details: drm.scheme_id_uri });
      }

      const representations: Representation[] = repNodes.map((repNode, repIdx) => {
        const repId = repNode.attrs.id ?? `${groupKind}-${repIdx}`;
        const repBaseRaw = firstChild(repNode, "BaseURL")?.text.trim();
        const repBase = repBaseRaw ? resolveDashUrl(repBaseRaw, asBase) : asBase;
        const bw = repNode.attrs.bandwidth ? Number.parseInt(repNode.attrs.bandwidth, 10) : null;
        const width = repNode.attrs.width ? Number.parseInt(repNode.attrs.width, 10) : null;
        const height = repNode.attrs.height ? Number.parseInt(repNode.attrs.height, 10) : null;
        const codecs = repNode.attrs.codecs ?? asNode.attrs.codecs ?? null;
        const fps = parseFrameRate(repNode.attrs.frameRate ?? asNode.attrs.frameRate);
        const audioRate = repNode.attrs.audioSamplingRate ? Number.parseInt(repNode.attrs.audioSamplingRate, 10) : null;

        for (const drm of extractContentProtections(repNode, {
          scope: "representation",
          periodIndex,
          periodId,
          adaptationSetId: asId,
          representationId: repId,
          groupKind,
        })) {
          dashDrm.push(drm);
          drmSystemsMap.set(drm.system, { system: drm.system, details: drm.scheme_id_uri });
        }

        const repTpl = firstChild(repNode, "SegmentTemplate") ?? asTpl;
        let initSegment: SegmentDeclaration | null = null;
        let segments: SegmentDeclaration[] = [];

        if (repTpl) {
          const materialized = materializeTemplateSegments(repTpl, repBase, repId, bw, periodDuration);
          initSegment = materialized.initSegment;
          segments = materialized.segments;
        } else {
          const segList = firstChild(repNode, "SegmentList") ?? firstChild(asNode, "SegmentList");
          if (segList) {
            const initEl = firstChild(segList, "Initialization");
            if (initEl?.attrs.sourceURL) {
              initSegment = {
                uri: resolveDashUrl(initEl.attrs.sourceURL, repBase),
                duration_seconds: null,
                template: null,
                timescale: null,
                template_duration: null,
                start_number: null,
              };
            }
            const ts = Number.parseInt(segList.attrs.timescale ?? "1", 10) || 1;
            const dur = segList.attrs.duration ? Number.parseInt(segList.attrs.duration, 10) / ts : null;
            let elapsed = 0;
            segments = childrenByTag(segList, "SegmentURL")
              .slice(0, MAX_SEGMENTS_PER_REP)
              .map((su, idx) => {
                const start = Math.round(elapsed * 1000) / 1000;
                if (dur) elapsed += dur;
                return {
                  uri: su.attrs.media ? resolveDashUrl(su.attrs.media, repBase) : null,
                  duration_seconds: dur ? Math.round(dur * 1000) / 1000 : null,
                  template: null,
                  timescale: ts,
                  template_duration: null,
                  start_number: null,
                  sequence: idx,
                  start_seconds: start,
                };
              });
          } else if (repBaseRaw) {
            segments = [{
              uri: repBase,
              duration_seconds: periodDuration,
              template: null,
              timescale: null,
              template_duration: null,
              start_number: null,
              sequence: 0,
              start_seconds: 0,
            }];
          }
        }

        const totalDur = segments.reduce((sum, s) => sum + (s.duration_seconds ?? 0), 0);
        return {
          id: repId,
          uri: repBase,
          codecs,
          bandwidth_bps: Number.isFinite(bw) ? bw : null,
          average_bandwidth_bps: null,
          resolution: width && height ? { width, height } : null,
          frame_rate: fps,
          audio_sampling_rate: Number.isFinite(audioRate) ? audioRate : null,
          language: asNode.attrs.lang ?? null,
          roles: asRoles,
          init_segment: initSegment,
          segments,
          segment_count_declared: segments.length,
          total_duration_seconds: segments.length > 0 ? Math.round(totalDur * 1000) / 1000 : periodDuration,
        };
      });

      trackGroups.push({
        kind: groupKind,
        name: asId ?? groupKind,
        language: asNode.attrs.lang ?? null,
        representations,
      });
    }
  });

  return {
    protocol: "DASH",
    kind: "mpd",
    is_live: isLive,
    track_groups: trackGroups,
    drm_systems: [...drmSystemsMap.values()],
    dash_drm: dashDrm,
    protocol_specific: {
      dash: {
        profiles: mpd.attrs.profiles ?? null,
        media_presentation_duration_seconds: mpdDuration,
        min_buffer_time_seconds: parseIsoDuration(mpd.attrs.minBufferTime),
        period_count: periods.length,
      },
    },
    capabilities: {
      manifest_parsing: { status: "supported", reason: null },
      segment_capture: { status: "supported", reason: null },
      container_inspection: { status: "supported", reason: null },
    },
    warnings,
  };
}
