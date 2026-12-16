import { describe, expect, it } from "vitest";
import Fastify from "fastify";
import type { FetchResult } from "../inspect/safe-fetch.js";
import { registerLocalMockDataPlane } from "./data-plane.js";
import { LocalStreamMockEngine } from "./engine.js";
import { StreamStore } from "./store.js";

const okDelivery = {
  http_status: 200,
  ttfb_ms: 4,
  download_duration_ms: 8,
  effective_throughput_bps: 1_000_000,
  redirect_count: 0,
  cache_control: [],
  cache_max_age_seconds: null,
  cache_age_seconds: null,
  cache_etag_present: false,
  provenance: "observed (http fetch)",
};

describe("LocalStreamMockEngine + data plane", () => {
  it("clones an HLS stream, serves it with Range + CMCD, and correlates playback telemetry", async () => {
    const store = new StreamStore(":memory:");
    const responses: Record<string, { body: Buffer; contentType: string }> = {
      "https://origin.example/master.m3u8": {
        contentType: "application/vnd.apple.mpegurl",
        body: Buffer.from("#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000\nvideo.m3u8\n"),
      },
      "https://origin.example/video.m3u8": {
        contentType: "application/vnd.apple.mpegurl",
        body: Buffer.from("#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXTINF:4.0,\nseg0.ts\n#EXTINF:4.0,\nseg1.ts\n#EXT-X-ENDLIST\n"),
      },
      "https://origin.example/seg0.ts": { contentType: "video/mp2t", body: Buffer.from("0123456789abcdef") },
      "https://origin.example/seg1.ts": { contentType: "video/mp2t", body: Buffer.from("fedcba9876543210") },
    };

    const engine = new LocalStreamMockEngine({
      store,
      publicBaseUrl: "http://127.0.0.1:8080",
      fetchFn: async (url): Promise<FetchResult> => {
        const hit = responses[url];
        if (!hit) throw new Error(`Missing ${url}`);
        return { url, status: 200, body: hit.body, contentType: hit.contentType, delivery: okDelivery };
      },
    });

    const created = await engine.createStream("user-1", { url: "https://origin.example/master.m3u8", label: "Demo" });
    let stream = await engine.getStream("user-1", created.id);
    for (let i = 0; i < 30 && stream.capture_status !== "ready" && stream.capture_status !== "failed"; i++) {
      await new Promise((r) => setTimeout(r, 15));
      stream = await engine.getStream("user-1", created.id);
    }
    expect(stream.capture_status).toBe("ready");
    expect(stream.resource_count).toBeGreaterThanOrEqual(4);

    // Mount data plane in Fastify
    const app = Fastify();
    registerLocalMockDataPlane(app, engine);

    // Create playback session
    const session = await engine.createPlaybackSession("user-1", { streamId: stream.id });
    expect(session.playback_url).toContain(`/mock/s/${stream.id}/master.m3u8`);

    // Fetch cloned master & segment with Range + CMCD
    const masterRes = await app.inject({
      method: "GET",
      url: `/mock/s/${stream.id}/master.m3u8?CMCD=${encodeURIComponent(`sid="${session.cmcd_session_id}",br=1000`)}`,
    });
    expect(masterRes.statusCode).toBe(200);
    expect(masterRes.body).toContain("v0.m3u8");

    const segRes = await app.inject({
      method: "GET",
      url: `/mock/s/${stream.id}/v0_seg_0.ts?CMCD=${encodeURIComponent(`sid="${session.cmcd_session_id}",br=1000`)}`,
      headers: { range: "bytes=0-3" },
    });
    expect(segRes.statusCode).toBe(206);
    expect(segRes.body).toBe("0123");
    expect(segRes.headers["content-range"]).toBe("bytes 0-3/16");

    // Ingest observer event
    const ingestPath = new URL(session.ingest_url).pathname;
    const ingestRes = await app.inject({
      method: "POST",
      url: ingestPath,
      payload: { events: [{ event_type: "playing", wall_time_ms: Date.now(), monotonic_ms: 100 }] },
    });
    expect(ingestRes.statusCode).toBe(202);

    // Check correlated timeline
    const timeline = await engine.getPlaybackTimeline("user-1", session.session.id);
    expect(timeline.timeline.summary.request_count).toBe(2);
    expect(timeline.timeline.summary.event_count).toBe(1);
    expect(timeline.timeline.session.observer_connected).toBe(true);

    // Live mock HLS
    const live = await engine.controlLive("user-1", stream.id, { action: "start", windowSegments: 2, loop: true });
    expect(live.status).toBe("playing");
    const liveRes = await app.inject({ method: "GET", url: `/mock/s/${stream.id}/live.m3u8` });
    expect(liveRes.statusCode).toBe(200);
    expect(liveRes.body).toContain("#EXT-X-MEDIA-SEQUENCE:0");

    await app.close();
    engine.close();
  });
});
