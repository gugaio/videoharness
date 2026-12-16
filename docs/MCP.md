# MCP para agentes

1. Entre no Video Harness e abra **MCP** no dashboard (`/dashboard/mcp`).
2. Escolha um nome para identificar o agente e uma validade. Gere o token e
   copie-o: o segredo só é exibido após a criação, até fechar/sair da página.
3. No cliente MCP, configure transporte **Streamable HTTP**, a URL exibida
   (`https://seu-dominio/api/mcp`) e `Authorization: Bearer SEU_TOKEN`.

Em dev com Vite, o endpoint é `http://127.0.0.1:5173/api/mcp`; direto no app,
`http://127.0.0.1:3210/mcp` (ou `http://127.0.0.1:3210/api/mcp`).

## Ferramentas

| Tool | Função |
|---|---|
| `create_inspection` | Inicia uma inspeção determinística na Lens e retorna `inspection_id` |
| `list_inspections` | Lista o histórico de inspeções do dono do token (paginado) |
| `get_inspection` | Consulta status e progresso de uma inspeção do dono |
| `get_inspection_snapshot` | Lê o snapshot canônico (opcionalmente filtrando `sections`) |

## Tokens e limites

- Tokens pessoais com 256 bits aleatórios; apenas SHA-256, prefixo e metadados
  ficam em `mcp_tokens` no SQLite (`VH_DATABASE_PATH`).
- Validade de 1 a 365 dias (UI: 7, 30, 90, 365); até 20 tokens por usuário.
- Gerenciamento exige sessão Clerk (ou fallback `dev-user` em dev); o endpoint
  MCP **sempre** exige Bearer MCP, inclusive em dev.
- Limites: 60 POST/min e até 4 simultâneas por owner; corpo até 32 KiB; resposta
  até 256 KiB; `GET`/`DELETE` retornam 405; respostas com `Cache-Control: no-store`.
