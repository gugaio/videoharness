import type {
  BoxNodeDTO,
  ContainerSampleDTO,
  ContainerTimingDTO,
  Fmp4InfoDTO,
  HdrInfoDTO,
  TimingTrackDTO,
} from "./types.js";

const CONTAINER_BOXES = new Set([
  "moov",
  "trak",
  "mdia",
  "minf",
  "stbl",
  "edts",
  "mvex",
  "moof",
  "traf",
  "dinf",
]);

const MAX_BOXES = 200;
const MAX_SAMPLES = 512;

const COLOR_PRIMARIES: Record<number, string> = {
  1: "BT.709",
  9: "BT.2020",
  12: "Display P3",
};

const TRANSFER_CHARS: Record<number, string> = {
  1: "BT.709",
  13: "sRGB",
  14: "BT.2020 10-bit",
  16: "SMPTE ST 2084 (PQ)",
  18: "ARIB STD-B67 (HLG)",
};

const MATRIX_COEFFS: Record<number, string> = {
  1: "BT.709",
  9: "BT.2020 NCL",
  10: "BT.2020 CL",
};

function readUInt64(buf: Buffer, offset: number): number {
  return Number(buf.readBigUInt64BE(offset));
}

export function isFmp4Buffer(buf: Buffer): boolean {
  if (buf.byteLength < 8) return false;
  const type = buf.subarray(4, 8).toString("ascii");
  return type === "ftyp" || type === "styp" || type === "moov" || type === "moof" || type === "sidx" || type === "emsg";
}

export type Fmp4AnalysisResult = {
  fmp4: Fmp4InfoDTO;
  samples: ContainerSampleDTO[];
  samples_truncated: boolean;
  timing: ContainerTimingDTO | null;
};

export function analyzeFmp4(
  buf: Buffer,
  options: { declaredDurationSeconds?: number | null; knownTimescales?: Record<string, number> } = {},
): Fmp4AnalysisResult {
  const brands: string[] = [];
  const trackIds = new Set<number>();
  const timescales: Record<string, number> = { ...(options.knownTimescales ?? {}) };
  const sampleCounts: Record<string, number> = {};
  const samples: ContainerSampleDTO[] = [];
  let samplesTruncated = false;
  let boxCount = 0;
  let truncated = false;
  let isInit = false;
  let sequenceNumber: number | null = null;
  let baseMediaDecodeTime: number | null = null;
  let hdr: HdrInfoDTO | null = null;

  let currentTrakId: number | null = null;
  let currentTrafTrackId: number | null = null;
  let currentDefaultSampleDuration: number | null = null;
  let currentDefaultSampleSize: number | null = null;
  let currentDefaultSampleFlags: number | null = null;
  let currentBaseDecodeTime: number | null = null;

  function parseBoxes(start: number, end: number, depth: number): BoxNodeDTO[] {
    const nodes: BoxNodeDTO[] = [];
    let offset = start;
    while (offset + 8 <= end) {
      if (boxCount >= MAX_BOXES) {
        truncated = true;
        break;
      }
      let size = buf.readUInt32BE(offset);
      const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
      let headerSize = 8;

      if (size === 1) {
        if (offset + 16 > end) break;
        size = readUInt64(buf, offset + 8);
        headerSize = 16;
      } else if (size === 0) {
        size = end - offset;
      }

      if (size < headerSize || offset + size > end) break;
      boxCount++;

      const payloadStart = offset + headerSize;
      const payloadEnd = offset + size;
      const fields: Record<string, unknown> = {};
      let children: BoxNodeDTO[] = [];

      if (type === "ftyp" && payloadEnd - payloadStart >= 8) {
        const major = buf.subarray(payloadStart, payloadStart + 4).toString("ascii").trim();
        if (major) brands.push(major);
        for (let p = payloadStart + 8; p + 4 <= payloadEnd; p += 4) {
          const compat = buf.subarray(p, p + 4).toString("ascii").trim();
          if (compat && !brands.includes(compat)) brands.push(compat);
        }
        fields.brands = [...brands];
      } else if (type === "moov") {
        isInit = true;
      } else if (type === "tkhd" && payloadEnd - payloadStart >= 24) {
        const version = buf.readUInt8(payloadStart);
        const tid = version === 1
          ? (payloadEnd - payloadStart >= 28 ? buf.readUInt32BE(payloadStart + 20) : null)
          : buf.readUInt32BE(payloadStart + 12);
        if (tid !== null) {
          currentTrakId = tid;
          trackIds.add(tid);
          fields.track_id = tid;
        }
      } else if (type === "mdhd" && payloadEnd - payloadStart >= 20) {
        const version = buf.readUInt8(payloadStart);
        const ts = version === 1
          ? (payloadEnd - payloadStart >= 24 ? buf.readUInt32BE(payloadStart + 20) : null)
          : buf.readUInt32BE(payloadStart + 12);
        if (ts !== null && ts > 0) {
          fields.timescale = ts;
          if (currentTrakId !== null) timescales[String(currentTrakId)] = ts;
        }
      } else if (type === "mfhd" && payloadEnd - payloadStart >= 8) {
        sequenceNumber = buf.readUInt32BE(payloadStart + 4);
        fields.sequence_number = sequenceNumber;
      } else if (type === "tfhd" && payloadEnd - payloadStart >= 8) {
        const flags = (buf.readUInt8(payloadStart + 1) << 16)
          | (buf.readUInt8(payloadStart + 2) << 8)
          | buf.readUInt8(payloadStart + 3);
        currentTrafTrackId = buf.readUInt32BE(payloadStart + 4);
        trackIds.add(currentTrafTrackId);
        fields.track_id = currentTrafTrackId;
        let cursor = payloadStart + 8;
        if (flags & 0x000001) cursor += 8; // base-data-offset
        if (flags & 0x000002) cursor += 4; // sample-description-index
        if (flags & 0x000008 && cursor + 4 <= payloadEnd) {
          currentDefaultSampleDuration = buf.readUInt32BE(cursor);
          cursor += 4;
        }
        if (flags & 0x000010 && cursor + 4 <= payloadEnd) {
          currentDefaultSampleSize = buf.readUInt32BE(cursor);
          cursor += 4;
        }
        if (flags & 0x000020 && cursor + 4 <= payloadEnd) {
          currentDefaultSampleFlags = buf.readUInt32BE(cursor);
        }
      } else if (type === "tfdt" && payloadEnd - payloadStart >= 8) {
        const version = buf.readUInt8(payloadStart);
        const bmdt = version === 1
          ? (payloadEnd - payloadStart >= 12 ? readUInt64(buf, payloadStart + 4) : null)
          : buf.readUInt32BE(payloadStart + 4);
        if (bmdt !== null) {
          currentBaseDecodeTime = bmdt;
          if (baseMediaDecodeTime === null) baseMediaDecodeTime = bmdt;
          fields.base_media_decode_time = bmdt;
        }
      } else if (type === "trun" && payloadEnd - payloadStart >= 8) {
        const version = buf.readUInt8(payloadStart);
        const flags = (buf.readUInt8(payloadStart + 1) << 16)
          | (buf.readUInt8(payloadStart + 2) << 8)
          | buf.readUInt8(payloadStart + 3);
        const count = buf.readUInt32BE(payloadStart + 4);
        fields.sample_count = count;
        const tid = currentTrafTrackId ?? 1;
        sampleCounts[String(tid)] = (sampleCounts[String(tid)] ?? 0) + count;

        let cursor = payloadStart + 8;
        if (flags & 0x000001) cursor += 4; // data-offset
        let firstSampleFlags: number | null = null;
        if (flags & 0x000004 && cursor + 4 <= payloadEnd) {
          firstSampleFlags = buf.readUInt32BE(cursor);
          cursor += 4;
        }

        const ts = timescales[String(tid)] ?? null;
        let runningDts = currentBaseDecodeTime ?? 0;

        for (let i = 0; i < count; i++) {
          let dur = currentDefaultSampleDuration;
          let sampleSize = currentDefaultSampleSize;
          let sampleFlags = i === 0 && firstSampleFlags !== null ? firstSampleFlags : currentDefaultSampleFlags;
          let cto: number | null = null;

          if (flags & 0x000100 && cursor + 4 <= payloadEnd) {
            dur = buf.readUInt32BE(cursor);
            cursor += 4;
          }
          if (flags & 0x000200 && cursor + 4 <= payloadEnd) {
            sampleSize = buf.readUInt32BE(cursor);
            cursor += 4;
          }
          if (flags & 0x000400 && cursor + 4 <= payloadEnd) {
            sampleFlags = buf.readUInt32BE(cursor);
            cursor += 4;
          }
          if (flags & 0x000800 && cursor + 4 <= payloadEnd) {
            cto = version === 0 ? buf.readUInt32BE(cursor) : buf.readInt32BE(cursor);
            cursor += 4;
          }

          const isSync = sampleFlags !== null ? ((sampleFlags >> 16) & 0x01) === 0 : null;
          const dts = currentBaseDecodeTime !== null ? runningDts : null;
          const pts = dts !== null ? dts + (cto ?? 0) : null;

          if (samples.length < MAX_SAMPLES) {
            samples.push({
              index: samples.length,
              unit_type: "sample",
              byte_size: sampleSize,
              track_id: tid,
              pid: null,
              duration: dur,
              dts,
              pts,
              composition_offset: cto,
              timescale: ts,
              is_sync: isSync,
            });
          } else {
            samplesTruncated = true;
          }

          if (dur !== null) runningDts += dur;
        }
      } else if (type === "colr" && payloadEnd - payloadStart >= 11) {
        const colourType = buf.subarray(payloadStart, payloadStart + 4).toString("ascii");
        if (colourType === "nclx" || colourType === "nclc") {
          const primaries = buf.readUInt16BE(payloadStart + 4);
          const transfer = buf.readUInt16BE(payloadStart + 6);
          const matrix = buf.readUInt16BE(payloadStart + 8);
          const fullRange = payloadEnd - payloadStart >= 11 ? (buf.readUInt8(payloadStart + 10) & 0x80) !== 0 : null;
          hdr = {
            color_primaries: COLOR_PRIMARIES[primaries] ?? String(primaries),
            transfer_characteristics: TRANSFER_CHARS[transfer] ?? String(transfer),
            matrix_coefficients: MATRIX_COEFFS[matrix] ?? String(matrix),
            full_range: fullRange,
            static_metadata: hdr?.static_metadata ?? {},
            dynamic_metadata: hdr?.dynamic_metadata ?? [],
            provenance: "container (colr box)",
          };
        }
      } else if ((type === "dvcC" || type === "dvvC") && hdr) {
        if (!hdr.dynamic_metadata.includes("Dolby Vision")) {
          hdr.dynamic_metadata.push("Dolby Vision");
        }
      }

      if (CONTAINER_BOXES.has(type) && depth < 8) {
        if (type === "traf") {
          currentTrafTrackId = null;
          currentDefaultSampleDuration = null;
          currentDefaultSampleSize = null;
          currentDefaultSampleFlags = null;
          currentBaseDecodeTime = null;
        }
        children = parseBoxes(payloadStart, payloadEnd, depth + 1);
      }

      nodes.push({ type, offset, size, fields, children });
      offset = payloadEnd;
    }
    return nodes;
  }

  const boxes = parseBoxes(0, buf.byteLength, 0);

  // Build container timing per track
  const trackMap = new Map<number, ContainerSampleDTO[]>();
  for (const s of samples) {
    if (s.track_id === null) continue;
    const list = trackMap.get(s.track_id) ?? [];
    list.push(s);
    trackMap.set(s.track_id, list);
  }

  const timingTracks: TimingTrackDTO[] = [];
  for (const [tid, list] of trackMap) {
    const ts = timescales[String(tid)] ?? null;
    const first = list[0];
    const last = list[list.length - 1];
    const totalTicks = list.reduce((sum, item) => sum + (item.duration ?? 0), 0);
    const observedSec = ts && ts > 0 && totalTicks > 0 ? Math.round((totalTicks / ts) * 10000) / 10000 : null;
    const declared = options.declaredDurationSeconds ?? null;
    const delta = observedSec !== null && declared !== null
      ? Math.round((observedSec - declared) * 10000) / 10000
      : null;

    timingTracks.push({
      track_id: tid,
      pid: null,
      timescale: ts,
      start_dts: first?.dts ?? null,
      end_dts: last?.dts !== null && last?.dts !== undefined ? last.dts + (last.duration ?? 0) : null,
      start_pts: first?.pts ?? null,
      end_pts: last?.pts !== null && last?.pts !== undefined ? last.pts + (last.duration ?? 0) : null,
      observed_duration_seconds: observedSec,
      boundary_delta_seconds: delta,
      boundary_basis: delta !== null ? "trun_duration_vs_declared" : null,
    });
  }

  const timing: ContainerTimingDTO | null = timingTracks.length > 0
    ? {
        declared_duration_seconds: options.declaredDurationSeconds ?? null,
        tracks: timingTracks,
        provenance: "container (fMP4 trun/tfdt)",
      }
    : null;

  return {
    fmp4: {
      is_init: isInit,
      brands,
      boxes,
      track_ids: [...trackIds],
      timescales,
      sequence_number: sequenceNumber,
      base_media_decode_time: baseMediaDecodeTime,
      sample_counts: sampleCounts,
      hdr,
      truncated,
      provenance: "container (ISO BMFF parser)",
    },
    samples,
    samples_truncated: samplesTruncated,
    timing,
  };
}
