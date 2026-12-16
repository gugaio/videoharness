import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import Fastify from "fastify";
import type { FastifyInstance } from "fastify";
import type { InspectionEngine } from "../application/ports/inspection-engine.js";
import type { InspectionRepository } from "../application/ports/inspection-repository.js";
import type { McpTokenRepository } from "../application/ports/mcp-token-repository.js";
import type { StreamMockEngine } from "../application/ports/stream-mock.js";
import { createAuthHook, registerAuthErrorHandler } from "../adapters/inbound/http/auth.js";
import { registerInspectionRoutes } from "../adapters/inbound/http/routes/inspections.js";
import { registerPlaybackRoutes } from "../adapters/inbound/http/routes/playback.js";
import { registerStreamRoutes } from "../adapters/inbound/http/routes/streams.js";
import { registerMcpTokenRoutes } from "../adapters/inbound/http/routes/mcp-tokens.js";
import { registerMcpRoutes } from "../adapters/inbound/mcp/server.js";
import { registerStaticUi } from "../adapters/inbound/http/static-ui.js";
import { McpTokenStore } from "../adapters/outbound/sqlite/mcp-token-store.js";
import { InspectionHistoryStore } from "../adapters/outbound/sqlite/inspection-history-store.js";
import { LocalInspectionEngine } from "../inspect/engine.js";
import { registerLocalMockDataPlane } from "../streams/data-plane.js";
import { LocalStreamMockEngine } from "../streams/engine.js";
import { StreamStore } from "../streams/store.js";
import type { AppConfig } from "./config.js";

export type AppDeps = {
  inspectionEngine?: InspectionEngine;
  inspectionRepository?: InspectionRepository & Partial<Pick<InspectionHistoryStore, "close">>;
  streamMock?: StreamMockEngine & { close?: () => void };
  mcpTokens?: McpTokenRepository & { close?: () => void };
};

export function buildApp(config: AppConfig, deps: AppDeps = {}): FastifyInstance {
  const app = Fastify({
    logger: { redact: ["req.headers.authorization"] },
    rewriteUrl(req) {
      const url = req.url ?? "/";
      return url.startsWith("/api/") ? url.slice(4) : url;
    },
  });

  const dbPath = config.databasePath ?? ":memory:";
  const needsSharedDb = !deps.inspectionRepository || !deps.mcpTokens || !deps.streamMock;
  let sharedDb: DatabaseSync | undefined;
  if (needsSharedDb) {
    if (dbPath !== ":memory:") mkdirSync(dirname(dbPath), { recursive: true });
    sharedDb = new DatabaseSync(dbPath);
  }

  const inspectionEngine = deps.inspectionEngine ?? new LocalInspectionEngine();
  const inspectionRepository = deps.inspectionRepository ?? new InspectionHistoryStore(sharedDb!);
  const mcpTokens = deps.mcpTokens ?? new McpTokenStore(sharedDb!);

  let localStreamMock: LocalStreamMockEngine | undefined;
  let streamMock: StreamMockEngine & { close?: () => void };
  if (deps.streamMock) {
    streamMock = deps.streamMock;
  } else {
    const storageDir = dbPath !== ":memory:" ? join(dirname(dbPath), "streams") : undefined;
    const streamStore = new StreamStore(sharedDb!, storageDir);
    localStreamMock = new LocalStreamMockEngine({
      store: streamStore,
      publicBaseUrl: config.mockPublicUrl,
    });
    streamMock = localStreamMock;
  }

  const auth = createAuthHook(config);

  registerAuthErrorHandler(app);

  app.get("/health", async () => ({ status: "ok" }));

  app.get("/v1/services", async () => ({
    inspect: { mode: "in-process" },
    streams: { mode: "in-process" },
  }));

  registerInspectionRoutes(app, { engine: inspectionEngine, auth, repository: inspectionRepository });
  registerStreamRoutes(app, { engine: streamMock, auth });
  registerPlaybackRoutes(app, { engine: streamMock, auth });
  registerMcpTokenRoutes(app, { auth, tokens: mcpTokens });
  registerMcpRoutes(app, {
    engine: inspectionEngine,
    repository: inspectionRepository,
    tokens: mcpTokens,
  });

  if (localStreamMock) {
    registerLocalMockDataPlane(app, localStreamMock);
  } else {
    app.all("/mock/api", async (_req, reply) => reply.code(404).send({ error: "not_found" }));
    app.all("/mock/api/*", async (_req, reply) => reply.code(404).send({ error: "not_found" }));
  }

  if (config.uiDistDir) {
    registerStaticUi(app, config.uiDistDir);
  }

  app.addHook("onClose", () => {
    streamMock.close?.();
    mcpTokens.close?.();
    inspectionRepository.close?.();
    sharedDb?.close();
  });

  if (!config.clerkSecretKey) {
    app.log.warn("auth disabled: CLERK_SECRET_KEY não configurada (dev-mode aberto)");
  }

  return app;
}
