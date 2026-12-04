# LatticeMCP — Arquitetura e Seleção de Tópicos

## 1. Os 5 Tópicos Mais em Alta (GitHub & Engenharia de Software)

1. **Model Context Protocol (MCP) & Agent-Native Tool Servers**: Servidores estruturados locais que fornecem contexto cirúrgico a agentes via JSON-RPC sobre `stdio`.
2. **Vectorless RAG & Indexação Estrutural de Código**: Substituição/complemento a embeddings genéricos por AST parsing, grafos de dependência e ranking determinístico (BM25 + centralidade estrutural).
3. **Hybrid Deterministic + Agentic Guardrails**: Uso de analisadores determinísticos (ciclos, camadas, complexidade, segredos, SARIF) para eliminar alucinações e fadiga de falsos positivos.
4. **Local-First Multi-Agent Harnesses**: Ferramentas locais zero-cloud, reproduzíveis e baseadas em SQLite embarcado para estado e auditoria.
5. **Visualização Interativa Orientada a Dados**: Dashboards Canvas 2D / Web locais sem dependência de CDNs para explorar grafos de acoplamento e impacto.

## 2. Escolha: **LatticeMCP**

O **LatticeMCP** une os tópicos **1, 2 e 3** (apoiado pelos tópicos **4 e 5**) em uma ferramenta única, leve e 100% local:
- **Zero C++ nativo / zero API keys**: roda sobre Node.js >= 22.13 (`node:sqlite` com FTS5 + `bm25()`) e usa apenas `typescript` em produção.
- **Pipeline incremental via SHA-256**: reindexa apenas arquivos modificados e remove órfãos em cascata.
- **Motor de Grafo**: Tarjan SCC iterativo, PageRank amortecido, BFS shortest-path e análise de blast-radius.
- **Guardrails Determinísticos + SARIF 2.1.0**: ciclos, camadas, complexidade, exports mortos, segredos/entropia e drift de Markdown.
- **3 Interfaces**: CLI (`lattice`), Servidor MCP (`stdio` JSON-RPC 2.0 com 10 tools, 4 resources, 3 prompts) e Dashboard Web local (`127.0.0.1`).

## 3. Diagrama de Camadas

```mermaid
flowchart TD
    CLI["cli.ts"] --> MCP["mcp/*"]
    CLI --> Server["server/*"]
    CLI --> Indexer["indexer/*"]
    CLI --> Guardrails["guardrails/*"]
    MCP --> Indexer
    MCP --> Graph["graph/*"]
    MCP --> Guardrails
    Server --> Indexer
    Server --> Graph
    Server --> Guardrails
    Guardrails --> Graph
    Guardrails --> Storage["storage/*"]
    Graph --> Storage
    Indexer --> Parsers["parsers/*"]
    Indexer --> Storage
    Parsers --> Core["core/*"]
    Storage --> Core
    Graph --> Core
    Guardrails --> Core
    Indexer --> Core
    MCP --> Core
    Server --> Core
```
