import { execFile } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type {
  ProbeDTO,
  ProbeFrameDTO,
  ProbeGopDTO,
  ProbeGopIntervalDTO,
  ProbeStreamDTO,
} from "./types.js";

const execFileAsync = promisify(execFile);
const MAX_FRAMES = 300;
const FFPROBE_TIMEOUT_MS = 10_000;

let ffprobeAvailable: boolean | null = null;

type RawFfprobeOutput = {
  format?: {
    format_name?: string;
    duration?: string;
    size?: string;
    bit_rate?: string;
  };
  streams?: Array<Record<string, unknown>>;
  frames?: Array<Record<string, unknown>>;
  packets?: Array<Record<string, unknown>>;
};

function toNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toStringOrNull(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function buildGopSummary(frames: ProbeFrameDTO[], truncated: boolean): ProbeGopDTO | null {
  if (frames.length === 0) return null;
  let iCount = 0;
  let pCount = 0;
  let bCount = 0;
  let unknownCount = 0;
  const keyIndices: number[] = [];

  for (const frame of frames) {
    if (frame.pict_type === "I") iCount++;
    else if (frame.pict_type === "P") pCount++;
    else if (frame.pict_type === "B") bCount++;
    else unknownCount++;
    if (frame.key_frame) keyIndices.push(frame.index);
  }

  const intervals: ProbeGopIntervalDTO[] = [];
  for (let i = 0; i + 1 < keyIndices.length; i++) {
    const startIdx = keyIndices[i]!;
    const nextIdx = keyIndices[i + 1]!;
    const startFrame = frames[startIdx];
    const nextFrame = frames[nextIdx];
    const t0 = startFrame?.pts_time ? Number.parseFloat(startFrame.pts_time) : null;
    const t1 = nextFrame?.pts_time ? Number.parseFloat(nextFrame.pts_time) : null;
    const dur = t0 !== null && t1 !== null && Number.isFinite(t0) && Number.isFinite(t1)
      ? Math.round((t1 - t0) * 10000) / 10000
      : null;
    intervals.push({
      start_frame_index: startIdx,
      next_key_frame_index: nextIdx,
      frame_count: nextIdx - startIdx,
      duration_seconds: dur,
    });
  }

  const lastKey = keyIndices[keyIndices.length - 1];
  const trailingGop = lastKey !== undefined
    ? {
        start_frame_index: lastKey,
        observed_frame_count: frames.length - lastKey,
        observed_duration_seconds: null,
      }
    : null;

  return {
    starts_with_key_frame: frames[0]?.key_frame ?? null,
    first_key_frame_index: keyIndices[0] ?? null,
    key_frame_count: keyIndices.length,
    i_frame_count: iCount,
    p_frame_count: pCount,
    b_frame_count: bCount,
    unknown_frame_count: unknownCount,
    intervals,
    trailing_gop: trailingGop,
    truncated,
  };
}

export async function probeSegmentBuffer(
  mediaBytes: Buffer,
  initBytes?: Buffer | null,
): Promise<ProbeDTO | null> {
  if (ffprobeAvailable === false) return null;

  const dir = mkdtempSync(join(tmpdir(), "vh-probe-"));
  const filePath = join(dir, "segment.bin");
  try {
    const combined = initBytes ? Buffer.concat([initBytes, mediaBytes]) : mediaBytes;
    writeFileSync(filePath, combined);

    const { stdout } = await execFileAsync(
      "ffprobe",
      [
        "-v",
        "quiet",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        "-show_frames",
        "-show_packets",
        filePath,
      ],
      { timeout: FFPROBE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
    );
    ffprobeAvailable = true;

    const raw = JSON.parse(stdout) as RawFfprobeOutput;
    const streams: ProbeStreamDTO[] = (raw.streams ?? []).map((s) => ({
      index: toNumber(s.index),
      codec_name: toStringOrNull(s.codec_name),
      codec_type: toStringOrNull(s.codec_type),
      profile: toStringOrNull(s.profile),
      level: toNumber(s.level),
      pix_fmt: toStringOrNull(s.pix_fmt),
      width: toNumber(s.width),
      height: toNumber(s.height),
      r_frame_rate: toStringOrNull(s.r_frame_rate),
      sample_rate: toStringOrNull(s.sample_rate),
      channels: toNumber(s.channels),
      channel_layout: toStringOrNull(s.channel_layout),
      start_time: toStringOrNull(s.start_time),
      color_range: toStringOrNull(s.color_range),
      color_space: toStringOrNull(s.color_space),
      color_transfer: toStringOrNull(s.color_transfer),
      color_primaries: toStringOrNull(s.color_primaries),
      bits_per_raw_sample: toStringOrNull(s.bits_per_raw_sample),
      hdr_side_data: [],
    }));

    // Index video packets by (stream_index, pos) for verified DTS matching
    const packetMap = new Map<string, { dts: number | null; dts_time: string | null; pts: number | null; size: number | null }>();
    for (const pkt of raw.packets ?? []) {
      const sIdx = toNumber(pkt.stream_index);
      const pos = toNumber(pkt.pos);
      if (sIdx === null || pos === null) continue;
      const key = `${sIdx}:${pos}`;
      if (!packetMap.has(key)) {
        packetMap.set(key, {
          dts: toNumber(pkt.dts),
          dts_time: toStringOrNull(pkt.dts_time),
          pts: toNumber(pkt.pts),
          size: toNumber(pkt.size),
        });
      }
    }

    const videoFrames = (raw.frames ?? []).filter((f) => f.media_type === "video");
    const framesTruncated = videoFrames.length > MAX_FRAMES;
    const frames: ProbeFrameDTO[] = videoFrames.slice(0, MAX_FRAMES).map((f, index) => {
      const sIdx = toNumber(f.stream_index);
      const pos = toNumber(f.pkt_pos);
      const pts = toNumber(f.pts);
      const size = toNumber(f.pkt_size);
      const pictRaw = toStringOrNull(f.pict_type);
      const pictType = pictRaw === "I" || pictRaw === "P" || pictRaw === "B" ? pictRaw : null;

      let dts: number | null = null;
      let dtsTime: string | null = null;
      let dtsProvenance: string | null = null;
      let packetPts: number | null = null;

      if (sIdx !== null && pos !== null) {
        const matched = packetMap.get(`${sIdx}:${pos}`);
        if (matched && matched.pts === pts && matched.size === size && matched.dts !== null) {
          dts = matched.dts;
          dtsTime = matched.dts_time;
          dtsProvenance = "derived (ffprobe packet)";
          packetPts = matched.pts;
        }
      }

      return {
        index,
        stream_index: sIdx,
        pict_type: pictType,
        key_frame: f.key_frame === 1 || f.key_frame === true,
        byte_size: size,
        pts,
        pts_time: toStringOrNull(f.pts_time),
        dts,
        dts_time: dtsTime,
        dts_provenance: dtsProvenance,
        packet_position: pos,
        packet_pts: packetPts,
        duration: toNumber(f.duration),
        duration_time: toStringOrNull(f.duration_time),
      };
    });

    return {
      provenance: "derived (ffprobe)",
      format_name: toStringOrNull(raw.format?.format_name),
      duration: toStringOrNull(raw.format?.duration),
      size: toStringOrNull(raw.format?.size),
      bit_rate: toStringOrNull(raw.format?.bit_rate),
      streams,
      frames,
      frames_truncated: framesTruncated,
      frame_collection: {
        status: framesTruncated ? "partial" : "completed",
        reason: framesTruncated ? `truncated at ${MAX_FRAMES} frames` : null,
        frames_observed: frames.length,
      },
      gop: buildGopSummary(frames, framesTruncated),
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
      ffprobeAvailable = false;
    }
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
