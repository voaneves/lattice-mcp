export interface CanvasNode {
  id: string;
  label: string;
  path: string;
  language: string;
  lineCount: number;
  fanIn: number;
  fanOut: number;
  pageRank: number;
  layer: string;
  inCycle: boolean;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

export interface CanvasEdge {
  source: string;
  target: string;
  kind: string;
  inCycle: boolean;
}

export class GraphCanvasController {
  private readonly canvas: HTMLCanvasElement;
  private readonly ctx: CanvasRenderingContext2D;
  private nodes: CanvasNode[] = [];
  private nodeMap = new Map<string, CanvasNode>();
  private edges: CanvasEdge[] = [];
  private filterText = '';
  private selectedId: string | null = null;
  private hoveredId: string | null = null;
  private blastHops = new Map<string, number>();

  private offsetX = 0;
  private offsetY = 0;
  private scale = 1;
  private draggingNode: CanvasNode | null = null;
  private panning = false;
  private lastMouse = { x: 0, y: 0 };
  private animId = 0;
  private onSelect: (node: CanvasNode) => void;

  constructor(canvas: HTMLCanvasElement, onSelect: (node: CanvasNode) => void) {
    this.canvas = canvas;
    const context = canvas.getContext('2d');
    if (!context) {
      throw new Error('Canvas 2D context unavailable.');
    }
    this.ctx = context;
    this.onSelect = onSelect;
    this.bindEvents();
    this.resize();
    this.startLoop();
  }

  setData(nodes: Omit<CanvasNode, 'x' | 'y' | 'vx' | 'vy'>[], edges: CanvasEdge[]): void {
    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 540;
    const nLen = Math.max(1, nodes.length);

    this.nodes = nodes.map((n, idx) => {
      const angle = (idx / nLen) * Math.PI * 2;
      const radius = Math.min(w, h) * 0.34;
      return {
        ...n,
        x: Math.cos(angle) * radius,
        y: Math.sin(angle) * radius,
        vx: 0,
        vy: 0,
      };
    });
    this.nodeMap = new Map(this.nodes.map((n) => [n.id, n]));
    this.edges = edges.filter((e) => this.nodeMap.has(e.source) && this.nodeMap.has(e.target));
    this.resetCamera();
  }

  setFilter(text: string): void {
    this.filterText = text.trim().toLowerCase();
  }

  setBlastHeatmap(seedPath: string, hopsByFile: Map<string, number>): void {
    this.selectedId = seedPath;
    this.blastHops = hopsByFile;
  }

  clearBlastHeatmap(): void {
    this.blastHops = new Map();
  }

  resetCamera(): void {
    this.offsetX = (this.canvas.clientWidth || 800) / 2;
    this.offsetY = (this.canvas.clientHeight || 540) / 2;
    this.scale = 1;
  }

  resize(): void {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(300, rect.width || 800);
    const h = Math.max(300, rect.height || 540);
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (this.offsetX === 0 && this.offsetY === 0) {
      this.offsetX = w / 2;
      this.offsetY = h / 2;
    }
  }

  private screenToWorld(sx: number, sy: number): { x: number; y: number } {
    return {
      x: (sx - this.offsetX) / this.scale,
      y: (sy - this.offsetY) / this.scale,
    };
  }

  private hitTest(wx: number, wy: number): CanvasNode | null {
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i]!;
      const r = 6 + n.pageRank * 10;
      const dx = wx - n.x;
      const dy = wy - n.y;
      if (dx * dx + dy * dy <= (r + 4) * (r + 4)) {
        return n;
      }
    }
    return null;
  }

  private bindEvents(): void {
    window.addEventListener('resize', () => this.resize());

    this.canvas.addEventListener('mousedown', (ev) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;
      this.lastMouse = { x: sx, y: sy };
      const w = this.screenToWorld(sx, sy);
      const hit = this.hitTest(w.x, w.y);
      if (hit) {
        this.draggingNode = hit;
        this.selectedId = hit.id;
        this.onSelect(hit);
      } else {
        this.panning = true;
      }
    });

    window.addEventListener('mousemove', (ev) => {
      const rect = this.canvas.getBoundingClientRect();
      const sx = ev.clientX - rect.left;
      const sy = ev.clientY - rect.top;

      if (this.draggingNode) {
        const w = this.screenToWorld(sx, sy);
        this.draggingNode.x = w.x;
        this.draggingNode.y = w.y;
        this.draggingNode.vx = 0;
        this.draggingNode.vy = 0;
      } else if (this.panning) {
        this.offsetX += sx - this.lastMouse.x;
        this.offsetY += sy - this.lastMouse.y;
      } else {
        const w = this.screenToWorld(sx, sy);
        const hit = this.hitTest(w.x, w.y);
        this.hoveredId = hit ? hit.id : null;
      }
      this.lastMouse = { x: sx, y: sy };
    });

    window.addEventListener('mouseup', () => {
      this.draggingNode = null;
      this.panning = false;
    });

    this.canvas.addEventListener(
      'wheel',
      (ev) => {
        ev.preventDefault();
        const rect = this.canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        const factor = ev.deltaY < 0 ? 1.12 : 0.89;
        const nextScale = Math.max(0.25, Math.min(3.5, this.scale * factor));
        this.offsetX = sx - ((sx - this.offsetX) / this.scale) * nextScale;
        this.offsetY = sy - ((sy - this.offsetY) / this.scale) * nextScale;
        this.scale = nextScale;
      },
      { passive: false },
    );
  }

  private stepPhysics(): void {
    const nLen = this.nodes.length;
    if (nLen === 0) return;

    // Pairwise repulsion (capped cleanly for fast rendering)
    for (let i = 0; i < nLen; i++) {
      const a = this.nodes[i]!;
      // Weak centering gravity
      a.vx -= a.x * 0.0022;
      a.vy -= a.y * 0.0022;
      for (let j = i + 1; j < nLen; j++) {
        const b = this.nodes[j]!;
        let dx = a.x - b.x;
        let dy = a.y - b.y;
        let d2 = dx * dx + dy * dy;
        if (d2 < 1) {
          dx = 1;
          dy = 1;
          d2 = 2;
        }
        if (d2 > 90000) continue;
        const force = 1200 / d2;
        const dist = Math.sqrt(d2);
        const fx = (dx / dist) * force;
        const fy = (dy / dist) * force;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }
    }

    // Spring attraction along dependency edges
    for (const e of this.edges) {
      const s = this.nodeMap.get(e.source);
      const t = this.nodeMap.get(e.target);
      if (!s || !t) continue;
      const dx = t.x - s.x;
      const dy = t.y - s.y;
      const dist = Math.max(1, Math.sqrt(dx * dx + dy * dy));
      const targetLen = 115;
      const pull = (dist - targetLen) * 0.012;
      const fx = (dx / dist) * pull;
      const fy = (dy / dist) * pull;
      s.vx += fx;
      s.vy += fy;
      t.vx -= fx;
      t.vy -= fy;
    }

    for (const n of this.nodes) {
      if (n === this.draggingNode) continue;
      n.vx *= 0.85;
      n.vy *= 0.85;
      n.x += Math.max(-8, Math.min(8, n.vx));
      n.y += Math.max(-8, Math.min(8, n.vy));
    }
  }

  private draw(): void {
    const w = this.canvas.clientWidth || 800;
    const h = this.canvas.clientHeight || 540;
    this.ctx.clearRect(0, 0, w, h);

    this.ctx.save();
    this.ctx.translate(this.offsetX, this.offsetY);
    this.ctx.scale(this.scale, this.scale);

    const activeFocus = this.hoveredId ?? this.selectedId;

    // Draw edges
    for (const e of this.edges) {
      const s = this.nodeMap.get(e.source);
      const t = this.nodeMap.get(e.target);
      if (!s || !t) continue;
      const isHighlighted = activeFocus && (e.source === activeFocus || e.target === activeFocus);

      this.ctx.beginPath();
      this.ctx.moveTo(s.x, s.y);
      this.ctx.lineTo(t.x, t.y);
      if (e.inCycle) {
        this.ctx.strokeStyle = 'rgba(248, 113, 113, 0.85)';
        this.ctx.lineWidth = 2;
      } else if (isHighlighted) {
        this.ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
        this.ctx.lineWidth = 1.8;
      } else {
        this.ctx.strokeStyle = 'rgba(143, 163, 196, 0.22)';
        this.ctx.lineWidth = 1;
      }
      this.ctx.stroke();
    }

    // Draw nodes
    for (const n of this.nodes) {
      const matchesFilter = !this.filterText || n.path.toLowerCase().includes(this.filterText);
      const hop = this.blastHops.get(n.path);
      const r = 6 + n.pageRank * 10;

      let fill = '#38bdf8';
      if (n.inCycle) fill = '#f87171';
      if (hop === 0) fill = '#22d3ee';
      else if (hop === 1) fill = '#fb7185';
      else if (hop !== undefined && hop >= 2) fill = '#fbbf24';

      this.ctx.globalAlpha = matchesFilter ? 1 : 0.18;
      this.ctx.beginPath();
      this.ctx.arc(n.x, n.y, r, 0, Math.PI * 2);
      this.ctx.fillStyle = fill;
      this.ctx.fill();

      if (n.id === this.selectedId || n.id === this.hoveredId) {
        this.ctx.lineWidth = 2.5;
        this.ctx.strokeStyle = '#ffffff';
        this.ctx.stroke();
      }

      if (this.scale > 0.65 || n.id === this.hoveredId || n.id === this.selectedId || n.pageRank > 0.45) {
        this.ctx.font = '11px ui-monospace, monospace';
        this.ctx.fillStyle = '#e6edf7';
        this.ctx.fillText(n.label, n.x + r + 4, n.y + 3);
      }
      this.ctx.globalAlpha = 1;
    }

    this.ctx.restore();
  }

  private startLoop(): void {
    const tick = () => {
      this.stepPhysics();
      this.draw();
      this.animId = requestAnimationFrame(tick);
    };
    this.animId = requestAnimationFrame(tick);
  }

  destroy(): void {
    cancelAnimationFrame(this.animId);
  }
}
