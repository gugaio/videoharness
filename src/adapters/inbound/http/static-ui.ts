import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, resolve, sep } from "node:path";
import type { FastifyInstance } from "fastify";

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

/**
 * Serves the built SPA (`ui/dist`) directly from Fastify with SPA fallback to
 * `index.html`.
 */
export function registerStaticUi(app: FastifyInstance, uiDistDir: string): void {
  const root = resolve(uiDistDir);
  const indexPath = resolve(root, "index.html");
  if (!existsSync(indexPath)) return;

  app.setNotFoundHandler((request, reply) => {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return reply.code(404).send({ error: "not_found" });
    }
    const pathname = (request.url.split("?")[0] ?? "/").replace(/^\/+/, "");
    if (
      pathname.startsWith("v1/") ||
      pathname === "mcp" ||
      pathname.startsWith("mcp/") ||
      pathname === "mock" ||
      pathname.startsWith("mock/")
    ) {
      return reply.code(404).send({ error: "not_found" });
    }

    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      return reply.code(400).send({ error: "invalid_path" });
    }

    const candidate = decoded ? resolve(root, decoded) : indexPath;
    if (candidate !== indexPath && !candidate.startsWith(root + sep)) {
      return reply.code(403).send({ error: "forbidden" });
    }

    const filePath = existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : extname(decoded)
        ? undefined
        : indexPath;

    if (!filePath) {
      return reply.code(404).send({ error: "not_found" });
    }

    const mime = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
    reply.header("content-type", mime);
    reply.header(
      "cache-control",
      filePath.startsWith(resolve(root, "assets") + sep)
        ? "public, max-age=31536000, immutable"
        : "no-cache",
    );
    if (request.method === "HEAD") {
      return reply.code(200).send();
    }
    return reply.code(200).send(createReadStream(filePath));
  });
}
