import type {
  ContainerSampleDTO,
  ContainerTimingDTO,
  TimingTrackDTO,
  TsInfoDTO,
  TsPidDTO,
} from "./types.js";

const TS_PACKET_SIZE = 188;
const TS_SYNC_BYTE = 0x47;
const TS_TIMESCALE = 90_000;
const MAX_SAMPLES = 512;

const STREAM_TYPE_NAMES: Record<number, string> = {
  0x01: "MPEG-1 Video",
  0x02: "MPEG-2 Video",
  0x03: "MPEG-1 Audio",
  0x04: "MPEG-2 Audio",
  0x0f: "AAC (ADTS)",
  0x11: "AAC (LATM)",
  0x1b: "H.264 / AVC",
  0x24: "H.265 / HEVC",
  0x81: "AC-3",
  0x87: "E-AC-3",
};

export function isMpegTsBuffer(buf: Buffer): boolean {
  if (buf.byteLength < TS_PACKET_SIZE) return false;
  if (buf[0] !== TS_SYNC_BYTE) return false;
  if (buf.byteLength >= TS_PACKET_SIZE * 2 && buf[TS_PACKET_SIZE] !== TS_SYNC_BYTE) return false;
  return true;
}

function readPtsOrDts(buf: Buffer, offset: number): number | null {
  if (offset + 5 > buf.byteLength) return null;
  const b0 = buf[offset]!;
  const b1 = buf[offset + 1]!;
  const b2 = buf[offset + 2]!;
  const b3 = buf[offset + 3]!;
  const b4 = buf[offset + 4]!;
  const high = (b0 >> 1) & 0x07;
  const mid = (b1 << 7) | (b2 >> 1);
  const low = (b3 << 7) | (b4 >> 1);
  return high * 0x40000000 + mid * 0x8000 + low;
}

export type MpegTsAnalysisResult = {
  ts: TsInfoDTO;
  samples: ContainerSampleDTO[];
  samples_truncated: boolean;
  timing: ContainerTimingDTO | null;
};

export function analyzeMpegTs(
  buf: Buffer,
  options: { declaredDurationSeconds?: number | null } = {},
): MpegTsAnalysisResult {
  const pids = new Map<number, TsPidDTO & { lastCc: number | null }>();
  const programs: Record<string, number> = {};
  const pmtPids = new Set<number>();
  const streamTypes = new Map<number, number>();
  const samples: ContainerSampleDTO[] = [];
  let samplesTruncated = false;
  let packetCount = 0;
  let syncErrors = 0;

  function getPid(pid: number) {
    let entry = pids.get(pid);
    if (!entry) {
      entry = {
        pid,
        stream_type: streamTypes.get(pid) ?? null,
        stream_kind: streamTypes.has(pid) ? (STREAM_TYPE_NAMES[streamTypes.get(pid)!] ?? null) : null,
        packet_count: 0,
        continuity_errors: 0,
        pes_count: 0,
        first_pts: null,
        last_pts: null,
        first_dts: null,
        pcr_count: 0,
        last_pcr: null,
        lastCc: null,
      };
      pids.set(pid, entry);
    }
    return entry;
  }

  for (let offset = 0; offset + TS_PACKET_SIZE <= buf.byteLength; offset += TS_PACKET_SIZE) {
    if (buf[offset] !== TS_SYNC_BYTE) {
      syncErrors++;
      continue;
    }
    packetCount++;

    const b1 = buf[offset + 1]!;
    const b2 = buf[offset + 2]!;
    const b3 = buf[offset + 3]!;
    const pusi = (b1 & 0x40) !== 0;
    const pid = ((b1 & 0x1f) << 8) | b2;
    const afc = (b3 >> 4) & 0x03;
    const cc = b3 & 0x0f;
    const hasPayload = (afc & 0x01) !== 0;
    const hasAdaptation = (afc & 0x02) !== 0;

    const entry = getPid(pid);
    entry.packet_count++;

    if (hasPayload && pid !== 0x1fff && entry.lastCc !== null) {
      const expected = (entry.lastCc + 1) & 0x0f;
      if (cc !== expected && cc !== entry.lastCc) {
        entry.continuity_errors++;
      }
    }
    if (hasPayload) entry.lastCc = cc;

    let payloadOffset = offset + 4;
    if (hasAdaptation) {
      const afLen = buf[payloadOffset]!;
      if (afLen >= 7 && payloadOffset + 7 <= offset + TS_PACKET_SIZE) {
        const afFlags = buf[payloadOffset + 1]!;
        if ((afFlags & 0x10) !== 0) {
          const pcrBase =
            buf[payloadOffset + 2]! * 0x2000000 +
            buf[payloadOffset + 3]! * 0x20000 +
            buf[payloadOffset + 4]! * 0x200 +
            buf[payloadOffset + 5]! * 2 +
            ((buf[payloadOffset + 6]! >> 7) & 1);
          entry.pcr_count++;
          entry.last_pcr = pcrBase;
        }
      }
      payloadOffset += 1 + afLen;
    }

    if (!hasPayload || payloadOffset >= offset + TS_PACKET_SIZE) continue;

    // PAT (PID 0)
    if (pid === 0 && pusi) {
      const pointer = buf[payloadOffset]!;
      const secStart = payloadOffset + 1 + pointer;
      if (secStart + 8 <= offset + TS_PACKET_SIZE && buf[secStart] === 0x00) {
        const secLen = ((buf[secStart + 1]! & 0x0f) << 8) | buf[secStart + 2]!;
        const secEnd = Math.min(offset + TS_PACKET_SIZE, secStart + 3 + secLen - 4);
        for (let p = secStart + 8; p + 4 <= secEnd; p += 4) {
          const progNum = (buf[p]! << 8) | buf[p + 1]!;
          const pmtPid = ((buf[p + 2]! & 0x1f) << 8) | buf[p + 3]!;
          if (progNum !== 0) {
            programs[String(progNum)] = pmtPid;
            pmtPids.add(pmtPid);
          }
        }
      }
      continue;
    }

    // PMT
    if (pmtPids.has(pid) && pusi) {
      const pointer = buf[payloadOffset]!;
      const secStart = payloadOffset + 1 + pointer;
      if (secStart + 12 <= offset + TS_PACKET_SIZE && buf[secStart] === 0x02) {
        const secLen = ((buf[secStart + 1]! & 0x0f) << 8) | buf[secStart + 2]!;
        const progInfoLen = ((buf[secStart + 10]! & 0x0f) << 8) | buf[secStart + 11]!;
        const secEnd = Math.min(offset + TS_PACKET_SIZE, secStart + 3 + secLen - 4);
        let p = secStart + 12 + progInfoLen;
        while (p + 5 <= secEnd) {
          const st = buf[p]!;
          const esPid = ((buf[p + 1]! & 0x1f) << 8) | buf[p + 2]!;
          const esInfoLen = ((buf[p + 3]! & 0x0f) << 8) | buf[p + 4]!;
          streamTypes.set(esPid, st);
          const esEntry = pids.get(esPid);
          if (esEntry) {
            esEntry.stream_type = st;
            esEntry.stream_kind = STREAM_TYPE_NAMES[st] ?? null;
          }
          p += 5 + esInfoLen;
        }
      }
      continue;
    }

    // PES header
    if (
      pusi &&
      payloadOffset + 9 <= offset + TS_PACKET_SIZE &&
      buf[payloadOffset] === 0x00 &&
      buf[payloadOffset + 1] === 0x00 &&
      buf[payloadOffset + 2] === 0x01
    ) {
      entry.pes_count++;
      const ptsDtsFlags = (buf[payloadOffset + 7]! >> 6) & 0x03;
      let pts: number | null = null;
      let dts: number | null = null;
      if (ptsDtsFlags === 0x02) {
        pts = readPtsOrDts(buf, payloadOffset + 9);
        dts = pts;
      } else if (ptsDtsFlags === 0x03) {
        pts = readPtsOrDts(buf, payloadOffset + 9);
        dts = readPtsOrDts(buf, payloadOffset + 14);
      }

      if (pts !== null) {
        if (entry.first_pts === null) entry.first_pts = pts;
        entry.last_pts = pts;
      }
      if (dts !== null && entry.first_dts === null) {
        entry.first_dts = dts;
      }

      if (samples.length < MAX_SAMPLES) {
        samples.push({
          index: samples.length,
          unit_type: "pes",
          byte_size: null,
          track_id: null,
          pid,
          duration: null,
          dts,
          pts,
          composition_offset: pts !== null && dts !== null ? pts - dts : null,
          timescale: TS_TIMESCALE,
          is_sync: null,
        });
      } else {
        samplesTruncated = true;
      }
    }
  }

  const pidList: TsPidDTO[] = [...pids.values()]
    .sort((a, b) => a.pid - b.pid)
    .map(({ lastCc: _ignored, ...rest }) => rest);

  const timingTracks: TimingTrackDTO[] = pidList
    .filter((p) => p.first_pts !== null && p.last_pts !== null)
    .map((p) => {
      const span = p.last_pts! - p.first_pts!;
      const observedSec = span >= 0 ? Math.round((span / TS_TIMESCALE) * 10000) / 10000 : null;
      const declared = options.declaredDurationSeconds ?? null;
      const delta = observedSec !== null && declared !== null
        ? Math.round((observedSec - declared) * 10000) / 10000
        : null;
      return {
        track_id: null,
        pid: p.pid,
        timescale: TS_TIMESCALE,
        start_dts: p.first_dts,
        end_dts: null,
        start_pts: p.first_pts,
        end_pts: p.last_pts,
        observed_duration_seconds: observedSec,
        boundary_delta_seconds: delta,
        boundary_basis: delta !== null ? "pes_pts_span_vs_declared" : null,
      };
    });

  const timing: ContainerTimingDTO | null = timingTracks.length > 0
    ? {
        declared_duration_seconds: options.declaredDurationSeconds ?? null,
        tracks: timingTracks,
        provenance: "container (MPEG-TS PES)",
      }
    : null;

  return {
    ts: {
      packet_count: packetCount,
      sync_errors: syncErrors,
      pids: pidList,
      programs,
      provenance: "container (MPEG-TS parser)",
    },
    samples,
    samples_truncated: samplesTruncated,
    timing,
  };
}
