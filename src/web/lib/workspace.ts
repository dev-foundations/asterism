// The workspace is a list of tabs; each tab holds a tree of split panes, and each pane
// shows at most one session. Pure functions only: the store applies them.

export interface SessionRef {
  machineId: string;
  sessionId: string;
}

/** A file shown in a pane: a file on a machine, usually opened from a session's terminal. */
export interface PreviewRef {
  machineId: string;
  path: string;
  /** The session it was opened from: its next file replaces this one instead of opening another pane. */
  forSession?: SessionRef;
}

export interface PaneLeaf {
  type: 'pane';
  id: string;
  /** A pane shows a session, a file, or nothing. */
  ref?: SessionRef;
  preview?: PreviewRef;
}

export interface PaneSplit {
  type: 'split';
  id: string;
  dir: 'row' | 'column';
  sizes: number[];
  children: PaneNode[];
}

export type PaneNode = PaneLeaf | PaneSplit;

export interface Tab {
  id: string;
  root: PaneNode;
  activePaneId: string;
  maximizedPaneId?: string;
}

export interface WorkspaceData {
  version: 1;
  tabs: Tab[];
  activeTabId?: string;
}

export const uid = () => Math.random().toString(36).slice(2, 10);

export const refKey = (r: SessionRef) => `${r.machineId}/${r.sessionId}`;

export const sameRef = (a?: SessionRef, b?: SessionRef) => !!a && !!b && a.machineId === b.machineId && a.sessionId === b.sessionId;

export function newPane(ref?: SessionRef): PaneLeaf {
  return { type: 'pane', id: uid(), ref };
}

export function newPreviewPane(preview: PreviewRef): PaneLeaf {
  return { type: 'pane', id: uid(), preview };
}

export function previewKey(p: Pick<PreviewRef, 'machineId' | 'path'>): string {
  return `${p.machineId}|${p.path}`;
}

export function newTab(ref?: SessionRef): Tab {
  const pane = newPane(ref);
  return { id: uid(), root: pane, activePaneId: pane.id };
}

export function leaves(node: PaneNode): PaneLeaf[] {
  return node.type === 'pane' ? [node] : node.children.flatMap(leaves);
}

export function findLeaf(node: PaneNode, id: string): PaneLeaf | undefined {
  return leaves(node).find((l) => l.id === id);
}

export function mapLeaf(node: PaneNode, id: string, fn: (leaf: PaneLeaf) => PaneLeaf): PaneNode {
  if (node.type === 'pane') return node.id === id ? fn(node) : node;
  return { ...node, children: node.children.map((c) => mapLeaf(c, id, fn)) };
}

/** Split `paneId` and put `added` after (right of / below) it. */
export function splitLeaf(root: PaneNode, paneId: string, dir: 'row' | 'column', added: PaneLeaf): PaneNode {
  const visit = (node: PaneNode): PaneNode => {
    if (node.type === 'pane') {
      if (node.id !== paneId) return node;
      return { type: 'split', id: uid(), dir, sizes: [50, 50], children: [node, added] };
    }
    const idx = node.children.findIndex((c) => c.type === 'pane' && c.id === paneId);
    if (idx >= 0 && node.dir === dir) {
      const children = [...node.children];
      children.splice(idx + 1, 0, added);
      const half = node.sizes[idx]! / 2;
      const sizes = [...node.sizes];
      sizes.splice(idx, 1, half, half);
      return { ...node, children, sizes };
    }
    return { ...node, children: node.children.map(visit) };
  };
  return visit(root);
}

/** Remove a pane; splits left with one child collapse into it. */
export function removeLeaf(root: PaneNode, paneId: string): PaneNode | null {
  const visit = (node: PaneNode): PaneNode | null => {
    if (node.type === 'pane') return node.id === paneId ? null : node;
    const kept: { child: PaneNode; size: number }[] = [];
    node.children.forEach((c, i) => {
      const v = visit(c);
      if (v) kept.push({ child: v, size: node.sizes[i] ?? 0 });
    });
    if (kept.length === 0) return null;
    if (kept.length === 1) return kept[0]!.child;
    const total = kept.reduce((a, k) => a + k.size, 0) || 1;
    return { ...node, children: kept.map((k) => k.child), sizes: kept.map((k) => (k.size / total) * 100) };
  };
  return visit(root);
}

export function setSplitSizes(root: PaneNode, splitId: string, sizes: number[]): PaneNode {
  if (root.type === 'pane') return root;
  if (root.id === splitId) return { ...root, sizes };
  return { ...root, children: root.children.map((c) => setSplitSizes(c, splitId, sizes)) };
}

export function locate(tabs: Tab[], ref: SessionRef): { tab: Tab; pane: PaneLeaf } | undefined {
  for (const tab of tabs) {
    const pane = leaves(tab.root).find((l) => sameRef(l.ref, ref));
    if (pane) return { tab, pane };
  }
  return undefined;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function rects(node: PaneNode, r: Rect, out: Map<string, Rect>): void {
  if (node.type === 'pane') {
    out.set(node.id, r);
    return;
  }
  const total = node.sizes.reduce((a, b) => a + b, 0) || 1;
  let offset = 0;
  node.children.forEach((c, i) => {
    const frac = (node.sizes[i] ?? 0) / total;
    const child = node.dir === 'row' ? { x: r.x + offset * r.w, y: r.y, w: frac * r.w, h: r.h } : { x: r.x, y: r.y + offset * r.h, w: r.w, h: frac * r.h };
    offset += frac;
    rects(c, child, out);
  });
}

/** The pane next to `paneId` in a direction (Alt+Arrow navigation). */
export function neighbor(root: PaneNode, paneId: string, dir: 'left' | 'right' | 'up' | 'down'): string | undefined {
  const all = new Map<string, Rect>();
  rects(root, { x: 0, y: 0, w: 1, h: 1 }, all);
  const from = all.get(paneId);
  if (!from) return undefined;
  const cx = from.x + from.w / 2;
  const cy = from.y + from.h / 2;
  let best: { id: string; d: number } | undefined;
  for (const [id, r] of all) {
    if (id === paneId) continue;
    const ok =
      (dir === 'left' && r.x + r.w <= from.x + 1e-6) ||
      (dir === 'right' && r.x >= from.x + from.w - 1e-6) ||
      (dir === 'up' && r.y + r.h <= from.y + 1e-6) ||
      (dir === 'down' && r.y >= from.y + from.h - 1e-6);
    if (!ok) continue;
    const d = Math.hypot(r.x + r.w / 2 - cx, r.y + r.h / 2 - cy);
    if (!best || d < best.d) best = { id, d };
  }
  return best?.id;
}

/** Validate a workspace loaded from the server (it may be old or hand-edited). */
export function sanitizeWorkspace(raw: unknown): WorkspaceData {
  const empty: WorkspaceData = { version: 1, tabs: [] };
  const data = raw as Partial<WorkspaceData>;
  if (!data || data.version !== 1 || !Array.isArray(data.tabs)) return empty;
  const okNode = (n: unknown, depth: number): n is PaneNode => {
    const node = n as PaneNode;
    if (!node || typeof node.id !== 'string' || depth > 8) return false;
    if (node.type === 'pane') {
      const okRef = (r: SessionRef | undefined) => !r || (typeof r.machineId === 'string' && typeof r.sessionId === 'string');
      const p = node.preview;
      const okPreview = !p || (typeof p.machineId === 'string' && typeof p.path === 'string' && p.path.length <= 4096 && okRef(p.forSession));
      // One thing per pane: a session wins over a file.
      if (node.ref && p) delete node.preview;
      return okRef(node.ref) && okPreview;
    }
    return (
      node.type === 'split' &&
      (node.dir === 'row' || node.dir === 'column') &&
      Array.isArray(node.children) &&
      node.children.length >= 2 &&
      Array.isArray(node.sizes) &&
      node.sizes.length === node.children.length &&
      node.children.every((c) => okNode(c, depth + 1))
    );
  };
  const tabs = data.tabs.filter((t) => t && typeof t.id === 'string' && okNode(t.root, 0)).slice(0, 40);
  for (const t of tabs) if (!findLeaf(t.root, t.activePaneId)) t.activePaneId = leaves(t.root)[0]!.id;
  return { version: 1, tabs, activeTabId: tabs.some((t) => t.id === data.activeTabId) ? data.activeTabId : tabs[0]?.id };
}
