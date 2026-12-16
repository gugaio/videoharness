# AGENTS.md — Video Harness

Instruções obrigatórias para qualquer agente que atuar neste repositório.

## Missão

O Video Harness é uma aplicação fullstack TypeScript (1 frontend React + 1
backend Fastify + 1 SQLite + `ffprobe` opcional) para investigação, clone,
proxy de caos e playback observado de video streaming.

```text
[Browser / Player / MCP] → App (Fastify: UI + API + Inspect + Streams/Mock + MCP)
                                         ↓
                               SQLite + disco local
```

## Estrutura do repositório

- **`src/`** — Backend Fastify em TypeScript:
  - `src/inspect/` — Motor de inspeção in-process (`LocalInspectionEngine`: HLS, DASH, fMP4, MPEG-TS, `ffprobe` opcional, proteção SSRF).
  - `src/streams/` — Motor de clone, proxy on-demand, presets de caos, live mock HLS, CMCD e telemetria do Playback Lab (`LocalStreamMockEngine` + data plane `/mock/*`).
  - `src/domain/`, `src/application/`, `src/adapters/`, `src/infrastructure/` — Rotas HTTP, auth Clerk, histórico SQLite, MCP Streamable HTTP e static UI.
- **`ui/`** — Frontend React + Vite (servido em produção diretamente pelo Fastify via `VH_UI_DIST_DIR`).

## Escopo atual

1. **Home + Login** ✅: rotas `/` (home pública com CTA) e `/dashboard`
   (protegida); Clerk `@clerk/react` v6 com **fallback dev-mode** sem
   publishable key (banner amarelo).
2. **Inspect** ✅: `LocalInspectionEngine` in-process (`POST/GET/DELETE /v1/inspections[/:id][/snapshot]`),
   polling por estágio, saúde/cobertura, `TimelineView`, `DrmOverview`,
   `ContainersView` e histórico/snapshots arquivados em SQLite.
3. **Streams & Playback Lab** ✅: `LocalStreamMockEngine` in-process (`/v1/streams*`,
   `/v1/workspace*`, `/v1/playback/sessions*`) + data plane `/mock/*` (`/mock/s/*`,
   `/mock/p/*`, `/mock/i/*`) no próprio Fastify. Clones, presets de caos, live
   mock HLS, proxy on-demand, atividade e Playback Lab (hls.js + shaka +
   Playback Inspector).
4. **MCP** ✅: `/dashboard/mcp` gerencia tokens pessoais (SHA-256 em SQLite);
   `/mcp` (e `/api/mcp`) expõe as 4 tools de inspeção (`create_inspection`,
   `list_inspections`, `get_inspection`, `get_inspection_snapshot`) via
   Streamable HTTP, sempre exigindo Bearer MCP.

## Regras de arquitetura

1. Todo o produto roda em **1 único processo Node/Fastify** e **1 único SQLite** (`VH_DATABASE_PATH`).
2. `exactOptionalPropertyTypes` e `noUncheckedIndexedAccess` ligados: campos
   opcionais usam `...(condicao ? { campo: valor } : {})`; acesso por índice
   exige guard.
3. TypeScript `module: NodeNext`: imports relativos com extensão `.js`.
4. Validar entradas/respostas externas com Zod nas fronteiras.
5. Segurança (SSRF em `safe-fetch.ts`, limites, redaction) é comportamento funcional.
6. Sem segredos, `.env` ou dados locais no Git.

## Desenvolvimento local

```bash
npm install && npm install --prefix ui
npm run dev        # backend em http://127.0.0.1:3210
npm run ui:dev     # frontend em http://127.0.0.1:5173 (proxia /api e /mock -> 3210)
make up            # container único em http://127.0.0.1:8080
```

## Validação mínima

```bash
npm run check
npm test
npm --prefix ui run check
npm --prefix ui run build
git diff --check
```

## Documentação

- Alterou arquitetura/contratos → atualizar `docs/ARCHITECTURE.md` e a tabela de decisões.
- Alterou escopo → atualizar este arquivo.
- Criou, renomeou, removeu ou alterou variável de ambiente → atualizar `docs/ENVIRONMENT.md`.
- Nenhum documento pode alegar capacidade que o código não implementa.
