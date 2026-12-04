import { GraphCanvasController, type CanvasNode } from './graph-canvas.js';

interface OverviewResponse {
  rootDir: string;
  stats: {
    totalFiles: number;
    totalSymbols: number;
    totalEdges: number;
    totalChunks: number;
    languages: Record<string, number>;
  };
  auditSummary: {
    healthScore: number;
    grade: string;
    summary: { errors: number; warnings: number; infos: number; cycleCount: number };
  };
  topHubs: Array<{ path: string; layer: string; pageRank: number; fanIn: number; fanOut: number }>;
  topComplex: Array<{ qualifiedName: string; filePath: string; startLine: number; complexity: number }>;
}

interface AuditResponse {
  healthScore: number;
  grade: string;
  summary: { errors: number; warnings: number; infos: number; cycleCount: number };
  diagnostics: Array<{
    ruleId: string;
    severity: 'error' | 'warning' | 'info';
    filePath: string;
    line: number;
    message: string;
    suggestion?: string;
  }>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  opts?: { className?: string; text?: string },
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (opts?.className) node.className = opts.className;
  if (opts?.text !== undefined) node.textContent = opts.text;
  return node;
}

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    throw new Error(`HTTP ${res.status}`);
  }
  return (await res.json()) as T;
}

let graphCtrl: GraphCanvasController | null = null;
let cachedAudit: AuditResponse | null = null;
let lastBundleMarkdown = '';

function setupTabs(): void {
  const buttons = document.querySelectorAll<HTMLButtonElement>('.tab-btn');
  const views = document.querySelectorAll<HTMLElement>('.view');

  for (const btn of buttons) {
    btn.addEventListener('click', () => {
      const target = btn.dataset.view;
      for (const b of buttons) b.classList.toggle('active', b === btn);
      for (const v of views) v.classList.toggle('active', v.id === `view-${target}`);
      if (target === 'graph') {
        graphCtrl?.resize();
      }
    });
  }
}

async function loadOverview(): Promise<void> {
  const data = await fetchJson<OverviewResponse>('/api/overview');
  const rootLabel = document.getElementById('repo-root-label');
  if (rootLabel) rootLabel.textContent = data.rootDir;

  const pill = document.getElementById('health-pill');
  if (pill) {
    pill.textContent = `Health ${data.auditSummary.healthScore}/100 (${data.auditSummary.grade})`;
  }

  const kpiGrid = document.getElementById('kpi-grid');
  if (kpiGrid) {
    kpiGrid.replaceChildren();
    const cards: Array<[string, string]> = [
      ['Indexed Files', String(data.stats.totalFiles)],
      ['AST Symbols', String(data.stats.totalSymbols)],
      ['Graph Edges', String(data.stats.totalEdges)],
      ['Cycles', String(data.auditSummary.summary.cycleCount)],
      ['Errors', String(data.auditSummary.summary.errors)],
      ['Health Grade', `${data.auditSummary.healthScore} (${data.auditSummary.grade})`],
    ];
    for (const [label, value] of cards) {
      const card = el('div', { className: 'kpi-card' });
      card.append(el('div', { className: 'kpi-label', text: label }));
      card.append(el('div', { className: 'kpi-value', text: value }));
      kpiGrid.append(card);
    }
  }

  const hubsWrap = document.getElementById('hubs-table');
  if (hubsWrap) {
    hubsWrap.replaceChildren();
    const tbl = el('table');
    const thead = el('thead');
    const hr = el('tr');
    for (const h of ['Module', 'Layer', 'PageRank', 'In / Out']) {
      hr.append(el('th', { text: h }));
    }
    thead.append(hr);
    const tbody = el('tbody');
    for (const hub of data.topHubs) {
      const tr = el('tr');
      tr.append(el('td', { className: 'mono', text: hub.path }));
      tr.append(el('td', { text: hub.layer }));
      tr.append(el('td', { className: 'mono', text: hub.pageRank.toFixed(3) }));
      tr.append(el('td', { className: 'mono', text: `${hub.fanIn} / ${hub.fanOut}` }));
      tbody.append(tr);
    }
    tbl.append(thead, tbody);
    hubsWrap.append(tbl);
  }

  const langWrap = document.getElementById('lang-bars');
  if (langWrap) {
    langWrap.replaceChildren();
    const entries = Object.entries(data.stats.languages).sort((a, b) => b[1] - a[1]);
    const total = Math.max(1, data.stats.totalFiles);
    for (const [lang, count] of entries) {
      const row = el('div', { className: 'lang-bar-row' });
      row.append(el('span', { text: lang }));
      const track = el('div', { className: 'lang-bar-track' });
      const fill = el('div', { className: 'lang-bar-fill' });
      fill.style.width = `${Math.round((count / total) * 100)}%`;
      track.append(fill);
      row.append(track, el('span', { className: 'mono', text: String(count) }));
      langWrap.append(row);
    }
  }

  const complexWrap = document.getElementById('complex-table');
  if (complexWrap) {
    complexWrap.replaceChildren();
    const tbl = el('table');
    const tbody = el('tbody');
    for (const sym of data.topComplex) {
      const tr = el('tr');
      tr.append(el('td', { className: 'mono', text: sym.qualifiedName }));
      tr.append(el('td', { className: 'mono', text: `${sym.filePath}:${sym.startLine}` }));
      tr.append(el('td', { className: 'mono', text: `CC ${sym.complexity}` }));
      tbody.append(tr);
    }
    tbl.append(tbody);
    complexWrap.append(tbl);
  }
}

async function inspectNode(node: CanvasNode): Promise<void> {
  const inspector = document.getElementById('graph-inspector');
  if (!inspector) return;
  inspector.replaceChildren(el('h2', { text: node.label }));
  inspector.append(el('p', { className: 'muted-small', text: node.path }));

  const meta = el('p');
  meta.append(
    el('span', { className: 'badge', text: `Layer: ${node.layer}` }),
    document.createTextNode(' '),
    el('span', { className: 'badge', text: `PR: ${node.pageRank.toFixed(3)}` }),
    document.createTextNode(' '),
    el('span', { className: 'badge', text: `In:${node.fanIn} Out:${node.fanOut}` }),
  );
  inspector.append(meta);

  const blastBtn = el('button', { className: 'btn-primary', text: 'Simulate Blast Radius' });
  blastBtn.addEventListener('click', async () => {
    const imp = await fetchJson<{
      riskScore: number;
      riskLevel: string;
      directDependents: Array<{ filePath: string; hop: number }>;
      transitiveDependents: Array<{ filePath: string; hop: number }>;
    }>(`/api/impact?target=${encodeURIComponent(node.path)}`);
    const hopMap = new Map<string, number>([[node.path, 0]]);
    for (const d of [...imp.directDependents, ...imp.transitiveDependents]) {
      hopMap.set(d.filePath, d.hop);
    }
    graphCtrl?.setBlastHeatmap(node.path, hopMap);
  });
  inspector.append(blastBtn);

  try {
    const fileData = await fetchJson<{
      symbols: Array<{ qualifiedName: string; kind: string; startLine: number; complexity: number }>;
    }>(`/api/file?path=${encodeURIComponent(node.path)}`);
    inspector.append(el('h3', { className: 'subhead', text: `Symbols (${fileData.symbols.length})` }));
    const list = el('div', { className: 'results-list' });
    for (const s of fileData.symbols.slice(0, 30)) {
      const item = el('div', { className: 'result-item' });
      item.append(el('div', { className: 'mono', text: `${s.kind} ${s.qualifiedName}` }));
      item.append(el('div', { className: 'muted-small', text: `Line ${s.startLine} • Complexity ${s.complexity}` }));
      list.append(item);
    }
    inspector.append(list);
  } catch {
    inspector.append(el('p', { className: 'muted-small', text: 'Unable to load symbol outline.' }));
  }
}

async function loadGraph(): Promise<void> {
  const canvas = document.getElementById('graph-canvas') as HTMLCanvasElement | null;
  if (!canvas) return;
  if (!graphCtrl) {
    graphCtrl = new GraphCanvasController(canvas, (n) => {
      void inspectNode(n);
    });
  }
  const data = await fetchJson<{
    nodes: Array<Omit<CanvasNode, 'x' | 'y' | 'vx' | 'vy'>>;
    edges: Array<{ source: string; target: string; kind: string; inCycle: boolean }>;
    cycles: string[][];
  }>('/api/graph');

  graphCtrl.setData(data.nodes, data.edges);
  const meta = document.getElementById('graph-meta');
  if (meta) {
    meta.textContent = `${data.nodes.length} nodes • ${data.edges.length} edges • ${data.cycles.length} cycle(s)`;
  }
}

function renderAudit(sevFilter: string): void {
  if (!cachedAudit) return;
  const banner = document.getElementById('audit-summary-banner');
  if (banner) {
    banner.textContent = `Health Score: ${cachedAudit.healthScore}/100 (Grade ${cachedAudit.grade}) — ${cachedAudit.summary.errors} errors, ${cachedAudit.summary.warnings} warnings, ${cachedAudit.summary.infos} info`;
  }
  const list = document.getElementById('audit-list');
  if (!list) return;
  list.replaceChildren();

  const items = cachedAudit.diagnostics.filter((d) => sevFilter === 'all' || d.severity === sevFilter);
  if (items.length === 0) {
    list.append(el('p', { className: 'muted', text: 'No diagnostics matching current filter.' }));
    return;
  }

  for (const d of items) {
    const card = el('div', { className: 'audit-item' });
    const header = el('div');
    header.append(
      el('span', { className: `badge badge-${d.severity}`, text: d.severity.toUpperCase() }),
      document.createTextNode(' '),
      el('code', { text: `${d.ruleId}  ${d.filePath}:${d.line}` }),
    );
    card.append(header, el('div', { text: d.message }));
    if (d.suggestion) {
      card.append(el('div', { className: 'muted-small', text: d.suggestion }));
    }
    list.append(card);
  }
}

async function loadAudit(refresh = false): Promise<void> {
  cachedAudit = await fetchJson<AuditResponse>(`/api/audit${refresh ? '?refresh=true' : ''}`);
  const activeBtn = document.querySelector<HTMLButtonElement>('.sev-btn.active');
  renderAudit(activeBtn?.dataset.sev ?? 'all');
}

function wireInteractiveForms(): void {
  document.getElementById('reindex-btn')?.addEventListener('click', async () => {
    await fetchJson('/api/reindex', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await Promise.all([loadOverview(), loadGraph(), loadAudit(false)]);
  });

  document.getElementById('graph-filter')?.addEventListener('input', (ev) => {
    graphCtrl?.setFilter((ev.target as HTMLInputElement).value);
  });
  document.getElementById('graph-reset-btn')?.addEventListener('click', () => graphCtrl?.resetCamera());
  document.getElementById('graph-clear-heat-btn')?.addEventListener('click', () => graphCtrl?.clearBlastHeatmap());

  document.getElementById('search-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const q = (document.getElementById('search-input') as HTMLInputElement).value;
    const kind = (document.getElementById('search-kind') as HTMLSelectElement).value;
    const exp = (document.getElementById('search-exported') as HTMLInputElement).checked;
    const params = new URLSearchParams({ q, ...(kind ? { kind } : {}), exportedOnly: String(exp) });
    const res = await fetchJson<{
      hits: Array<{ filePath: string; qualifiedName: string; kind: string; startLine: number; endLine: number; score: number; signature: string }>;
    }>(`/api/search?${params.toString()}`);

    const resultsEl = document.getElementById('search-results')!;
    resultsEl.replaceChildren();
    for (const hit of res.hits) {
      const item = el('div', { className: 'result-item' });
      item.append(
        el('div', { className: 'mono', text: `[${hit.score.toFixed(2)}] ${hit.kind} ${hit.qualifiedName}` }),
        el('div', { className: 'muted-small', text: `${hit.filePath}:${hit.startLine}-${hit.endLine}` }),
      );
      item.addEventListener('click', async () => {
        const f = await fetchJson<{ content: string }>(`/api/file?path=${encodeURIComponent(hit.filePath)}`);
        const preview = document.getElementById('search-preview')!;
        preview.textContent = f.content;
      });
      resultsEl.append(item);
    }
  });

  document.getElementById('impact-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const target = (document.getElementById('impact-target') as HTMLInputElement).value.trim();
    if (!target) return;
    const imp = await fetchJson<{
      riskScore: number;
      riskLevel: string;
      resolvedFiles: string[];
      directDependents: Array<{ filePath: string }>;
      transitiveDependents: Array<{ filePath: string; hop: number }>;
      affectedTests: string[];
    }>(`/api/impact?target=${encodeURIComponent(target)}`);

    const out = document.getElementById('impact-output')!;
    out.replaceChildren();
    out.append(
      el('p', { text: `Risk Score: ${imp.riskScore}/100 (${imp.riskLevel.toUpperCase()})` }),
      el('p', { className: 'muted-small', text: `Direct: ${imp.directDependents.length} | Transitive: ${imp.transitiveDependents.length} | Affected Tests: ${imp.affectedTests.length}` }),
    );
    const list = el('div', { className: 'results-list' });
    for (const d of imp.directDependents) {
      list.append(el('div', { className: 'result-item mono', text: `[hop 1] ${d.filePath}` }));
    }
    for (const t of imp.transitiveDependents) {
      list.append(el('div', { className: 'result-item mono', text: `[hop ${t.hop}] ${t.filePath}` }));
    }
    out.append(list);
  });

  document.getElementById('path-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const from = (document.getElementById('path-from') as HTMLInputElement).value.trim();
    const to = (document.getElementById('path-to') as HTMLInputElement).value.trim();
    const res = await fetchJson<{ found: boolean; hops: number; nodes: string[] }>(
      `/api/path?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    );
    const out = document.getElementById('path-output')!;
    out.textContent = res.found
      ? `Shortest path (${res.hops} hops): ${res.nodes.join(' -> ')}`
      : 'No directed dependency path found.';
  });

  document.querySelectorAll<HTMLButtonElement>('.sev-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.sev-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      renderAudit(btn.dataset.sev ?? 'all');
    });
  });

  document.getElementById('refresh-audit-btn')?.addEventListener('click', () => {
    void loadAudit(true);
  });

  const slider = document.getElementById('bundle-tokens') as HTMLInputElement | null;
  const label = document.getElementById('bundle-tokens-label');
  slider?.addEventListener('input', () => {
    if (label) label.textContent = slider.value;
  });

  document.getElementById('bundle-form')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const query = (document.getElementById('bundle-query') as HTMLInputElement).value.trim();
    const maxTokens = Number(slider?.value ?? 4000);
    if (!query) return;
    const bundle = await fetchJson<{
      usedTokens: number;
      budgetTokens: number;
      omittedCount: number;
      includedItems: unknown[];
      markdown: string;
    }>('/api/bundle', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query, maxTokens }),
    });
    lastBundleMarkdown = bundle.markdown;
    const meter = document.getElementById('bundle-meter');
    if (meter) {
      meter.textContent = `Token Budget: ${bundle.usedTokens} / ${bundle.budgetTokens} used • Included: ${bundle.includedItems.length} • Omitted: ${bundle.omittedCount}`;
    }
    const out = document.getElementById('bundle-output');
    if (out) out.textContent = bundle.markdown;
  });

  document.getElementById('bundle-copy-btn')?.addEventListener('click', () => {
    if (lastBundleMarkdown && navigator.clipboard) {
      void navigator.clipboard.writeText(lastBundleMarkdown);
    }
  });
}

async function bootstrap(): Promise<void> {
  setupTabs();
  wireInteractiveForms();
  await Promise.all([loadOverview(), loadGraph(), loadAudit(false)]);
}

void bootstrap();
