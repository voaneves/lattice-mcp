# LatticeMCP — Configuração em Clientes MCP

O LatticeMCP expõe um servidor MCP completo via `stdio` (JSON-RPC 2.0) com **10 tools**, **4 resources** e **3 prompts**.

> Pré-requisito: execute `npm run build` na raiz de `c:\dev\voaneves\lattice-mcp`.

---

## 1. Antigravity / Gemini CLI (`mcp_config.json`)

```json
{
  "mcpServers": {
    "lattice-mcp": {
      "command": "node",
      "args": [
        "c:/dev/voaneves/lattice-mcp/dist/cli.js",
        "mcp",
        "--root",
        "${workspaceFolder}"
      ]
    }
  }
}
```

## 2. Claude Code (`.mcp.json`)

```json
{
  "mcpServers": {
    "lattice": {
      "type": "stdio",
      "command": "node",
      "args": [
        "c:/dev/voaneves/lattice-mcp/dist/cli.js",
        "mcp",
        "--root",
        "."
      ]
    }
  }
}
```

## 3. Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "lattice": {
      "command": "node",
      "args": [
        "c:/dev/voaneves/lattice-mcp/dist/cli.js",
        "mcp",
        "--root",
        "${workspaceFolder}"
      ]
    }
  }
}
```

## 4. Verificação Rápida

```powershell
node c:\dev\voaneves\lattice-mcp\dist\cli.js doctor --root .
```
