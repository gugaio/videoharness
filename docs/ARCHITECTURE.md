# Arquitetura

## Visão geral

O Video Harness roda como **1 único container / processo Node.js (Fastify)** servindo:

- **Frontend SPA (`ui/dist`)** via `VH_UI_DIST_DIR` (com fallback para `index.html`).
- **API REST** (`/v1/*`, também acessível em `/api/v1/*` por rewrite interno).
- **Motor de Inspeção (`src/inspect/`)** in-process: HLS, DASH, fMP4, MPEG-TS, `ffprobe` opcional e `safeFetch` com proteção SSRF.
- **Motor de Streams & Playback Lab (`src/streams/`)** in-process: clones, proxy on-demand, presets de caos, live mock HLS, CMCD e telemetria do Playback Inspector, servindo o data plane diretamente em `/mock/*` (`/mock/s/*`, `/mock/p/*`, `/mock/i/*`) com `/mock/api/*` bloqueado (`404`).
- **MCP Streamable HTTP** (`/mcp` e `/api/mcp`) com 4 tools de inspeção e tokens pessoais SHA-256.
- **Persistência única**: uma conexão SQLite compartilhada (`VH_DATABASE_PATH`) para histórico de inspeções, tokens MCP, workspaces, streams, requests e sessões de playback, além de arquivos de clone no disco local (`<dir>/streams/`).

## Modelo de autenticação

| Plano | Quem | Mecanismo |
|---|---|---|
| Control plane (humano → API) | Clerk JWT (`@clerk/backend`) | Bearer header (dev-mode aberto sem `CLERK_SECRET_KEY`) |
| Control plane (agente → MCP) | Token pessoal (`/dashboard/mcp`) | Bearer header; hash SHA-256 em SQLite; exigido inclusive em dev |
| Data plane (player → `/mock/*`) | Capability URLs (`/mock/s/:id/*`, `/mock/p/:slug/:preset`, `/mock/i/:token/events`) | Sem header de auth — players não enviam |

## Contratos principais

- `GET /health` e `GET /v1/services` — liveness e status in-process dos motores.
- `POST/GET /v1/inspections`, `GET/DELETE /v1/inspections/:id`, `GET /v1/inspections/:id/snapshot` — inspeção e histórico.
- `GET/POST /v1/streams`, `GET/DELETE /v1/streams/:id`, `POST /v1/streams/:id/preset`, `GET/POST /v1/streams/:id/live`, `POST /v1/streams/proxy`, `GET /v1/workspace`, `GET/DELETE /v1/workspace/requests` — workspace, clones, live mock e atividade.
- `POST/GET /v1/playback/sessions`, `GET /v1/playback/sessions/:sessionId/timeline` — sessões correlacionadas (CMCD + observer).
- `GET/POST /v1/mcp/tokens`, `DELETE /v1/mcp/tokens/:id` e `POST /mcp` (`/api/mcp`) — tokens e tools MCP ([docs/MCP.md](MCP.md)).

## Decisões

| ID | Decisão |
|---|---|
| AD-0023 | Consolidação final em 1 único projeto TypeScript (1 frontend + 1 backend + 1 SQLite + 1 Dockerfile): motor `StreamMock` (cloner, proxy on-demand, presets de caos, live HLS, CMCD, sessões/telemetria e data plane `/mock/*`) portado para `src/streams/`. Removidos o diretório Go `mock/`, `MockClient`, `MOCK_URL`, `VH_SERVICE_TOKEN` e o container `mock`. |
| AD-0022 | Motor de inspeção (`StreamLens`) portado para TypeScript in-process em `src/inspect/` (HLS, DASH, fMP4, MPEG-TS, `ffprobe` opcional e `safeFetch` com proteção SSRF). Removidos o diretório Python `lens/`, `LensClient`, `LENS_URL` e o container `lens`. |
| AD-0021 | Remoção de Boards e Investigations; MCP mantido apenas com as 4 tools de Inspect. `web` (Nginx) e `app` (Fastify) unificados em um único container; SQLite compartilhado entre stores. |
| AD-0014 | MCP é adapter de entrada do app, compartilhando casos de uso de inspeção com REST e exigindo token pessoal Bearer (SHA-256). |
| AD-0005 | UI roda em dev-mode aberto sem `VITE_CLERK_PUBLISHABLE_KEY`, exibindo banner indicador. |
