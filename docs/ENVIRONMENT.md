# Variáveis de ambiente

Referência das variáveis efetivamente lidas pelo código atual (`src/infrastructure/config.ts`, `src/inspect/safe-fetch.ts`) e pelos arquivos Compose.

- Copie `.env.example` para `.env` em desenvolvimento local (nunca comite `.env`).
- A UI (Vite) lê `ui/.env*` em `npm run ui:dev`.

## 1. Backend (`src/infrastructure/config.ts`)

| Variável | Padrão | Descrição |
|---|---|---|
| `VH_APP_HOST` | `127.0.0.1` | Interface de bind. No Docker: `0.0.0.0`. |
| `VH_APP_PORT` | `3210` | Porta de escuta do Fastify. |
| `MOCK_PUBLIC_URL` | `http://127.0.0.1:3210` | Origem pública usada ao montar `playback_url` e `ingest_url` (`/mock/*`). Em produção (`compose.prod.yml`) é obrigatória. |
| `VH_DATABASE_PATH` | `.video-harness-data/history.sqlite` | Arquivo SQLite compartilhado (inspeções, tokens MCP, streams, requests e sessões de playback). No Docker: `/data/history.sqlite`. |
| `VH_UI_DIST_DIR` | ausente | Diretório do build estático da UI (`ui/dist`) servido pelo Fastify. No Docker: `/app/ui/dist`. Em dev com Vite, deixe vazio. |
| `VH_ALLOW_LOOPBACK` | `0` | Quando `1`, permite que `safeFetch` busque URLs em loopback (`127.0.0.1` / `::1`) em dev local. |
| `CLERK_SECRET_KEY` | ausente | Secret do Clerk (`@clerk/backend`). Ausente ⇒ rotas abertas em dev-mode. Obrigatória em produção. |

## 2. UI (`ui/`) e Compose

| Variável | Padrão | Descrição |
|---|---|---|
| `VITE_CLERK_PUBLISHABLE_KEY` | ausente | Chave pública do Clerk embutida no bundle em build-time (`Dockerfile` / Vite). Ausente ⇒ `DevAuthProvider`. |
| `VH_WEB_PORT` | `8080` | Porta do host publicada no `compose.yml` para o container `app`. |
| `VH_MOCK_PUBLIC_URL` | `http://127.0.0.1:8080` | Valor passado para `MOCK_PUBLIC_URL` no `compose.yml`. |
