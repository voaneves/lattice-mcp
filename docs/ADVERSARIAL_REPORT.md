# LatticeMCP — Relatório de Revisão & Testes Adversariais por Fase

---

## Fase 1 (A001–A025): Limpeza, Fundação, Configuração & Segurança Core
- **Revisão de código**:
  - `c:\dev\voaneves\snake-on-pygame` removido localmente e confirmado ausente.
  - `src/core/security.ts` implementa path-jail com verificação realpath case-insensitive no Windows, bloqueio de UNC/null-byte/drive-relative, e `matchGlob` linear-time sem backtracking regex.
  - `src/core/config.ts` filtra chaves proibidas (`__proto__`, `constructor`, `prototype`) e valida limites numéricos e padrões.
  - `src/core/logger.ts` escreve exclusivamente em `stderr`.
- **Vetores adversariais testados** (`tests/adversarial/phase1-security.test.ts`):
  - Traversal `../../etc/passwd`, `..\..\Windows\System32`, UNC `\\evil-server\share`, `D:relative`, null byte `\0`.
  - Escape via junction/symlink apontando para diretório externo.
  - Prototype pollution em JSON config, JSON malformado, arrays gigantes, `dbPath` escapando da raiz.
  - Glob ReDoS (`a*a*a*a*a*a*a*a*b` contra 40KB de `a`s) validado < 50ms.
- **Resultado**: `tsc --noEmit` limpo; 11/11 testes (6 unitários + 5 adversariais) aprovados.

## Fase 2 (A026–A050): Motor SQLite (`node:sqlite`), FTS5 & Indexador Incremental
- **Revisão & Melhoria encontrada durante os testes**:
  - O tokenizador padrão `unicode61` do FTS5 tratava `computeTarjanScc` como um único token, fazendo buscas por `Tarjan` falharem.
  - **Correção aplicada**: criado `expandIdentifierTokens()` em `src/storage/fts.ts` e coluna `search_tokens` em `fts_symbols` e `fts_chunks` para indexar subpalavras camelCase/PascalCase/snake_case junto ao identificador original.
- **Vetores adversariais testados** (`tests/adversarial/phase2-storage.test.ts`):
  - Payloads de SQL Injection e FTS5 syntax bombs (`NOT`, `NEAR/5`, `foo:bar`, `"""`, `***`, `(((`, string de 10KB, `\0`).
  - Rollback transacional em violação de constraint `NOT NULL` sem deixar linhas órfãs.
  - Upsert em lote de 2.000 símbolos unicode/emoji com verificação `PRAGMA integrity_check === "ok"`.
- **Resultado**: `tsc --noEmit` limpo; 17/17 testes aprovados.

## Fase 3 (A051–A075): Parsers Estruturais Multi-Linguagem
- **Revisão & Melhoria encontrada durante os testes**:
  - O parser Python usava `[A-Za-z_][A-Za-z0-9_]*`, ignorando identificadores Unicode válidos pela PEP 3131 (`hello_café`). Atualizado para `[\p{L}_][\p{L}\p{N}_]*` com flag `/u`.
  - O caminhamento AST de TypeScript e o cálculo de complexidade ciclomática usam pilhas iterativas explícitas para evitar stack overflow em expressões profundamente aninhadas.
- **Vetores adversariais testados** (`tests/adversarial/phase3-parsers.test.ts`):
  - Sintaxe TS severamente quebrada + aninhamento de 200 níveis.
  - Bundle JS minificado de 50KB em 1 linha (< 200ms).
  - Python com tabs/spaces mistos, triple-quotes não fechadas, UTF-8 BOM + CRLF + identificadores Unicode/inválidos.
  - JSON inválido em `package.json`, binário PNG disfarçado de `.ts` e arquivo acima de `maxFileSizeBytes`.
- **Resultado**: `tsc --noEmit` limpo; 26/26 testes aprovados.

## Fase 4 (A076–A100): Grafo de Dependências, PageRank, Tarjan SCC, Impacto & Context Bundler
- **Revisão de código**:
  - `src/graph/resolver.ts` resolve ESM `.js -> .ts`/`.tsx`, aliases `tsconfig.json` (`baseUrl` + `paths`), Python relativo (`.`/`..`/`__init__.py`) e `doc_link` de Markdown.
  - `src/graph/graph-engine.ts` implementa Tarjan SCC iterativo e PageRank amortecido (`d = 0.85`).
  - `src/graph/bundle.ts` garante orçamento estrito `usedTokens <= budgetTokens`.
- **Vetores adversariais testados** (`tests/adversarial/phase4-graph.test.ts`):
  - Cadeia linear de 2.500 nós + ciclo de 200 nós + self-loop (`self.ts -> self.ts`) sem `RangeError: Maximum call stack size exceeded`.
  - Budgets extremos (`-50`, `0`, `5`) e alvos inexistentes sem loop infinito ou estouro de orçamento.
- **Resultado**: `tsc --noEmit` limpo; 31/31 testes aprovados.

## Fase 5 (A101–A125): Guardrails Determinísticos & SARIF 2.1.0
- **Revisão & Melhoria encontrada durante os testes**:
  - `PLACEHOLDER_RE` usava word-boundary `\b`, que não casava entre letras e `_` em placeholders `snake_case` (`example_placeholder_token_123456`). Removido `\b` da expressão de filtro para eliminar falsos positivos em fixtures.
  - Desacoplado `ParsedDocument` para `src/core/types.ts` garantindo zero import entre `parsers` e `indexer`.
  - Implementadas todas as 6 regras (`cycles`, `layers`, `complexity`, `dead-exports`, `secrets`, `docs-drift`), runner com score 0–100 + conceito `A+`..`F` e formatador SARIF 2.1.0.
- **Vetores adversariais testados** (`tests/adversarial/phase5-guardrails.test.ts`):
  - Linha única de 50KB simulando ReDoS analisada em < 50ms.
  - Placeholders (`example`, `dummy`, `xxxx`) ignorados sem falso positivo; tokens sintéticos de alta entropia (> 3.8) e formato `ghp_`/`AKIA` detectados; `lattice-ignore-next-line` respeitado.
  - Links Markdown tentando traversal (`../../../../etc/passwd`) marcados como `error` sem leitura externa.
  - Validação estrita do JSON SARIF 2.1.0 (`$schema`, `version`, `uri` codificada e `startLine >= 1`).
- **Resultado**: `tsc --noEmit` limpo; 37/37 testes aprovados.

## Fase 6 (A126–A150): Servidor MCP JSON-RPC 2.0 sobre stdio
- **Revisão & Bug crítico corrigido durante o teste adversarial**:
  - Erros síncronos de parse/frame oversized no `StdioJsonRpcTransport` escreviam direto no `stdout` sem passar pela fila `this.queue`, podendo reordenar respostas quando misturados com requisições assíncronas em rajada.
  - **Correção aplicada**: criado `enqueueSend()` garantindo ordenação FIFO estrita entre respostas de erro e respostas de handlers assíncronos.
- **Vetores adversariais testados** (`tests/adversarial/phase6-mcp.test.ts` + `tests/unit/mcp.test.ts`):
  - Handshake real via `child_process.spawn` falando JSON-RPC sobre `stdio`.
  - Todas as 10 tools, 4 resources e 3 prompts validados.
  - JSON quebrado, frames não-objeto, ausência de `jsonrpc: "2.0"`, métodos/tools desconhecidos, parâmetros inválidos (`maxTokens: "DROP"`, `limit: -999`), path traversal em `lattice_file_outline` e `lattice://file/../../package.json`, frame excedendo limite e recuperação limpa, burst de 50 requests sequenciais com 100% pureza em `stdout`.
- **Resultado**: `tsc --noEmit` + `tsc` limpos; 44/44 testes aprovados.

## Fase 7 (A151–A175): CLI, Servidor HTTP Local & Dashboard Web Interativo
- **Revisão & Bugs corrigidos durante os testes**:
  - `resolveDefaultWebDir()` em `src/server/http-server.ts` verificava `index.html` em `src/web/` antes de procurar `app.js` compilado em `dist/web/`, retornando 404 para `/app.js` quando executado direto do código TS. Corrigido para priorizar diretórios com `app.js` compilado.
  - `readJsonBody()` chamava `req.destroy()` antes do envio da resposta `413 Payload Too Large`, derrubando o socket (`socket hang up`) antes do cliente receber o status `413`. Corrigido drenando `req.resume()` e enviando `413` com `Connection: close`.
- **Vetores adversariais testados** (`tests/adversarial/phase7-cli-http.test.ts`):
  - Traversal em assets estáticos (`/../../package.json`, `/%2e%2e/%2e%2e/package.json`) e `/api/file?path=../../Windows/win.ini`.
  - Verificação automática de ausência de `innerHTML` no bundle `dist/web/app.js` e segurança XSS com símbolos contendo `<script>` / `<img onerror>`.
  - POST > 1MB (`413`), JSON malformado (`400`), método HTTP não permitido (`405`), `Origin: https://evil.example.com` bloqueado em CORS, headers `CSP`/`nosniff`/`DENY`, CLI com flags/argumentos inválidos retornando exit code `2`.
- **Resultado**: `tsc --noEmit` + `tsc -p tsconfig.web.json --noEmit` + `npm run build` limpos; 50/50 testes aprovados.

## Fase 8 (A176–A200): Dogfooding, Benchmark, E2E Stress & Auditoria Final
- **Dogfooding Self-Audit (`lattice.config.json`)**:
  - Primeira execução sobre o próprio LatticeMCP revelou 2 erros reais de complexidade (`runCli` CC 54, `handleApiRequest` CC 61), 3 warnings (`src/index.ts` fan-out 19, `parsePythonFile` CC 36, `parseTypeScriptFile` CC 46) e 4 exports não utilizados.
  - Todos os hotspots foram refatorados em helpers coesos e o self-audit final atingiu **Grau A+ (0 erros, 0 ciclos, 0 violações de camadas, 0 segredos, 0 links quebrados)**.
- **Benchmark Sintético (`scripts/benchmark.mjs`) — 500 arquivos / 5.005 símbolos / 993 arestas**:
  - Cold index: `2823 ms` | Warm incremental (0 alterações): `1125.99 ms` | Warm (5 alterados): `1197.96 ms`
  - Hybrid search p95: `25.52 ms` | Blast radius: `23.99 ms` | Context bundle: `79.13 ms`
- **E2E Stress (`tests/adversarial/phase8-e2e-stress.test.ts`)**:
  - Fluxo completo encadeado: CLI `index` -> CLI `audit --format sarif` -> subprocesso MCP `stdio` (4 chamadas sequenciais) -> 10 requisições HTTP concorrentes (`/`, `/api/overview`, `/api/graph`, `/api/search`, `/api/impact`, `/api/audit?format=sarif`, `/api/bundle`, `/api/reindex`) + verificação final `PRAGMA integrity_check === "ok"`.
