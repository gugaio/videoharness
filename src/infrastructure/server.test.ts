import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildApp } from "./server.js";

const config = {
  host: "127.0.0.1",
  port: 0,
  mockPublicUrl: "http://127.0.0.1:3210",
};

describe("server", () => {
  it("reports health on both /health and /api/health", async () => {
    const app = buildApp(config);
    for (const url of ["/health", "/api/health"]) {
      const response = await app.inject({ method: "GET", url });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ status: "ok" });
    }
    await app.close();
  });

  it("exposes configured service URLs", async () => {
    const app = buildApp(config);
    const response = await app.inject({ method: "GET", url: "/v1/services" });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      inspect: { mode: "in-process" },
      streams: { mode: "in-process" },
    });
    await app.close();
  });

  it("blocks /mock/api control-plane routes", async () => {
    const app = buildApp(config);
    const response = await app.inject({ method: "GET", url: "/mock/api/streams" });
    expect(response.statusCode).toBe(404);
    await app.close();
  });

  it("serves static UI assets and SPA fallback when uiDistDir is configured", async () => {
    const dir = mkdtempSync(join(tmpdir(), "vh-ui-test-"));
    try {
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(join(dir, "index.html"), "<!doctype html><html><body>VH</body></html>");
      writeFileSync(join(dir, "assets", "app.js"), "console.log('ok');");

      const app = buildApp({ ...config, uiDistDir: dir });
      const index = await app.inject({ method: "GET", url: "/dashboard/inspect" });
      expect(index.statusCode).toBe(200);
      expect(index.headers["content-type"]).toContain("text/html");
      expect(index.body).toContain("VH");

      const asset = await app.inject({ method: "GET", url: "/assets/app.js" });
      expect(asset.statusCode).toBe(200);
      expect(asset.headers["cache-control"]).toContain("immutable");
      expect(asset.body).toContain("console.log");

      const missingAsset = await app.inject({ method: "GET", url: "/assets/missing.js" });
      expect(missingAsset.statusCode).toBe(404);

      await app.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
