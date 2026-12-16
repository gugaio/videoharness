import { describe, expect, it } from "vitest";
import { LocalInspectionEngine } from "./engine.js";
import { analyzeFmp4 } from "./fmp4.js";
import { analyzeMpegTs } from "./mpegts.js";
import { parseDashMpd } from "./dash.js";
import type { FetchResult } from "./safe-fetch.js";

function makeBox(type: string, payload: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + payload.byteLength, 0);
  header.write(type, 4, 4, "ascii");
  return Buffer.concat([header, payload]);
}

function makeMinimalFmp4Init(): Buffer {
  const ftyp = makeBox("ftyp", Buffer.from("isom\x00\x00\x02\x00iso6mp41", "binary"));
  const tkhdPayload = Buffer.alloc(24);
  tkhdPayload.writeUInt32BE(1, 12); // track_id = 1
  const mdhdPayload = Buffer.alloc(20);
  mdhdPayload.writeUInt32BE(90_000, 12); // timescale = 90000
  const moov = makeBox("moov", makeBox("trak", Buffer.concat([
    makeBox("tkhd", tkhdPayload),
    makeBox("mdia", makeBox("mdhd", mdhdPayload)),
  ])));
  return Buffer.concat([ftyp, moov]);
}

function makeMinimalFmp4Media(): Buffer {
  const mfhdPayload = Buffer.alloc(8);
  mfhdPayload.writeUInt32BE(1, 4);
  const tfhdPayload = Buffer.alloc(12);
  tfhdPayload.writeUInt32BE(0x000008, 0); // default-sample-duration-present
  tfhdPayload.writeUInt32BE(1, 4); // track_id = 1
  tfhdPayload.writeUInt32BE(3_000, 8); // default duration = 3000 ticks
  const tfdtPayload = Buffer.alloc(8);
  tfdtPayload.writeUInt32BE(0, 4);
  const trunPayload = Buffer.alloc(16);
  trunPayload.writeUInt32BE(0x000200, 0); // sample-size-present
  trunPayload.writeUInt32BE(2, 4); // 2 samples
  trunPayload.writeUInt32BE(1200, 8);
  trunPayload.writeUInt32BE(800, 12);
  const moof = makeBox("moof", Buffer.concat([
    makeBox("mfhd", mfhdPayload),
    makeBox("traf", Buffer.concat([
      makeBox("tfhd", tfhdPayload),
      makeBox("tfdt", tfdtPayload),
      makeBox("trun", trunPayload),
    ])),
  ]));
  return Buffer.concat([moof, makeBox("mdat", Buffer.alloc(16))]);
}

function makeMinimalTsPacket(): Buffer {
  const pkt = Buffer.alloc(188, 0xff);
  pkt[0] = 0x47; // sync
  pkt[1] = 0x41; // PUSI + PID high (0x0100)
  pkt[2] = 0x00; // PID = 256
  pkt[3] = 0x10; // payload only, cc=0
  // PES start code + stream id + PTS
  pkt[4] = 0x00;
  pkt[5] = 0x00;
  pkt[6] = 0x01;
  pkt[7] = 0xe0;
  pkt[11] = 0x80; // PTS only
  pkt[12] = 0x05;
  pkt[13] = 0x21;
  pkt[14] = 0x00;
  pkt[15] = 0x01;
  pkt[16] = 0x00;
  pkt[17] = 0x01;
  return pkt;
}

const okDelivery = {
  http_status: 200,
  ttfb_ms: 5,
  download_duration_ms: 10,
  effective_throughput_bps: 1_000_000,
  redirect_count: 0,
  cache_control: [],
  cache_max_age_seconds: null,
  cache_age_seconds: null,
  cache_etag_present: false,
  provenance: "observed (http fetch)",
};

describe("LocalInspectionEngine and parsers", () => {
  it("parses fMP4 init and media boxes and computes timing", () => {
    const init = analyzeFmp4(makeMinimalFmp4Init());
    expect(init.fmp4.is_init).toBe(true);
    expect(init.fmp4.brands).toContain("isom");
    expect(init.fmp4.timescales["1"]).toBe(90_000);

    const media = analyzeFmp4(makeMinimalFmp4Media(), {
      knownTimescales: init.fmp4.timescales,
      declaredDurationSeconds: 0.0667,
    });
    expect(media.fmp4.sequence_number).toBe(1);
    expect(media.samples).toHaveLength(2);
    expect(media.samples[0]?.byte_size).toBe(1200);
    expect(media.timing?.tracks[0]?.observed_duration_seconds).toBeCloseTo(0.0667, 3);
  });

  it("parses MPEG-TS packets and PES timestamps", () => {
    const res = analyzeMpegTs(Buffer.concat([makeMinimalTsPacket(), makeMinimalTsPacket()]));
    expect(res.ts.packet_count).toBe(2);
    expect(res.ts.sync_errors).toBe(0);
    expect(res.ts.pids[0]?.pid).toBe(256);
    expect(res.samples).toHaveLength(2);
  });

  it("parses DASH MPD with SegmentTemplate and ContentProtection", () => {
    const mpd = `<?xml version="1.0"?>
      <MPD type="static" mediaPresentationDuration="PT12S">
        <Period id="p0">
          <AdaptationSet id="0" contentType="video" mimeType="video/mp4">
            <ContentProtection schemeIdUri="urn:uuid:edef8ba9-79d6-4ace-a3c8-27dcd51d21ed" cenc:default_KID="1234">
              <cenc:pssh>AAAA</cenc:pssh>
            </ContentProtection>
            <SegmentTemplate timescale="1000" duration="4000" startNumber="1" initialization="$RepresentationID$/init.mp4" media="$RepresentationID$/seg_$Number$.m4s"/>
            <Representation id="v720" bandwidth="2500000" width="1280" height="720" codecs="avc1.64001f"/>
          </AdaptationSet>
        </Period>
      </MPD>`;
    const media = parseDashMpd(mpd, "https://cdn.example.com/live/manifest.mpd");
    expect(media.protocol).toBe("DASH");
    expect(media.track_groups).toHaveLength(1);
    expect(media.track_groups[0]?.representations[0]?.segments).toHaveLength(3);
    expect(media.track_groups[0]?.representations[0]?.init_segment?.uri).toBe("https://cdn.example.com/live/v720/init.mp4");
    expect(media.dash_drm).toHaveLength(1);
    expect(media.dash_drm?.[0]?.system).toBe("Widevine");
    expect(media.dash_drm?.[0]?.pssh[0]?.status).toBe("valid");
  });

  it("runs a full HLS inspection end-to-end and builds a canonical snapshot", async () => {
    const initBytes = makeMinimalFmp4Init();
    const segBytes = makeMinimalFmp4Media();
    const responses: Record<string, { body: Buffer; contentType: string }> = {
      "https://cdn.example.com/master.m3u8": {
        contentType: "application/vnd.apple.mpegurl",
        body: Buffer.from(
          "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1500000,RESOLUTION=1280x720,CODECS=\"avc1.64001f\"\nvideo.m3u8\n",
        ),
      },
      "https://cdn.example.com/video.m3u8": {
        contentType: "application/vnd.apple.mpegurl",
        body: Buffer.from(
          "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MAP:URI=\"init.mp4\"\n#EXTINF:4.0,\nseg1.m4s\n#EXTINF:4.0,\nseg2.m4s\n#EXT-X-ENDLIST\n",
        ),
      },
      "https://cdn.example.com/init.mp4": { contentType: "video/mp4", body: initBytes },
      "https://cdn.example.com/seg1.m4s": { contentType: "video/mp4", body: segBytes },
      "https://cdn.example.com/seg2.m4s": { contentType: "video/mp4", body: segBytes },
    };

    const fetchFn = async (url: string): Promise<FetchResult> => {
      const entry = responses[url.split("?")[0] ?? url];
      if (!entry) throw new Error(`Unexpected URL ${url}`);
      return { url, status: 200, body: entry.body, contentType: entry.contentType, delivery: okDelivery };
    };

    const engine = new LocalInspectionEngine({ fetchFn, allowLoopback: true });
    const created = await engine.createInspection("https://cdn.example.com/master.m3u8?token=secret");
    expect(created.inspection_id).toBeTruthy();

    // Wait for async in-process job to finish
    let detail = await engine.getInspection(created.inspection_id);
    for (let i = 0; i < 40 && detail.status !== "completed" && detail.status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 15));
      detail = await engine.getInspection(created.inspection_id);
    }

    expect(detail.status).toBe("completed");
    expect(detail.protocol).toBe("HLS");
    expect(detail.segments_captured).toBe(3);

    const snapshot = await engine.getSnapshot(created.inspection_id);
    expect(snapshot.source.display_url).toBe("https://cdn.example.com/master.m3u8?token=REDACTED");
    expect(snapshot.media?.track_groups[0]?.representations[0]?.resolution).toEqual({ width: 1280, height: 720 });
    expect(snapshot.containers).toHaveLength(3);
    expect(snapshot.containers[0]?.analysis.kind).toBe("fmp4");
    expect(snapshot.bitrate_observations).toHaveLength(1);
  });
});
