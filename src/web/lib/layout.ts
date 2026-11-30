// Panel layout of this window: which side panels are open, their widths, and how the
// session list is grouped. Kept apart from the settings (every settings change re-applies
// terminal options to all terminals) and from the workspace saved by the service (another
// window may be much narrower), in this window's own storage.
import { useSyncExternalStore } from 'react';
import { create } from 'zustand';

export type PanelSide = 'left' | 'right';
export type Grouping = 'machine' | 'project';

export interface PanelState {
  open: boolean;
  width: number;
}

export interface LayoutState {
  left: PanelState;
  right: PanelState;
  grouping: Grouping;
  /** Narrow window: the panel shown over the workspace, if any. Not saved. */
  overlay?: PanelSide;
}

export const PANEL_WIDTH: Record<PanelSide, { min: number; max: number; initial: number }> = {
  left: { min: 200, max: 480, initial: 260 },
  right: { min: 240, max: 480, initial: 300 },
};

/** The workspace keeps at least this much width when panels are opened or widened. */
export const MIN_WORKSPACE = 420;
/** Width of the icon bar on the left edge. */
export const RAIL_WIDTH = 48;

/** Below this width the panels float over the workspace instead of taking room from it. */
const NARROW_QUERY = '(max-width: 1099px)';

const KEY = 'asterism.layout.v1';

const DEFAULTS: LayoutState = {
  left: { open: true, width: PANEL_WIDTH.left.initial },
  right: { open: false, width: PANEL_WIDTH.right.initial },
  grouping: 'machine',
};

export function clampWidth(side: PanelSide, width: number): number {
  const { min, max } = PANEL_WIDTH[side];
  return Math.round(Math.min(max, Math.max(min, Number.isFinite(width) ? width : PANEL_WIDTH[side].initial)));
}

function load(): LayoutState {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Partial<LayoutState> | null;
    if (!raw) return structuredClone(DEFAULTS);
    const panel = (side: PanelSide): PanelState => ({
      open: typeof raw[side]?.open === 'boolean' ? raw[side].open : DEFAULTS[side].open,
      width: clampWidth(side, raw[side]?.width ?? DEFAULTS[side].width),
    });
    return { left: panel('left'), right: panel('right'), grouping: raw.grouping === 'project' ? 'project' : 'machine' };
  } catch {
    return structuredClone(DEFAULTS);
  }
}

export const useLayout = create<LayoutState>(() => load());

useLayout.subscribe((s, prev) => {
  if (s.left === prev.left && s.right === prev.right && s.grouping === prev.grouping) return;
  try {
    localStorage.setItem(KEY, JSON.stringify({ left: s.left, right: s.right, grouping: s.grouping }));
  } catch {
    // storage full or disabled: the layout just isn't remembered
  }
});

// ------------------------------------------------------------------ narrow windows

const narrowQuery = window.matchMedia(NARROW_QUERY);

export function isNarrow(): boolean {
  return narrowQuery.matches;
}

const subscribeNarrow = (fn: () => void) => {
  narrowQuery.addEventListener('change', fn);
  return () => narrowQuery.removeEventListener('change', fn);
};

export function useNarrow(): boolean {
  return useSyncExternalStore(subscribeNarrow, isNarrow);
}

// Leaving narrow mode drops any floating panel; the docked ones come back as they were.
narrowQuery.addEventListener('change', () => useLayout.setState({ overlay: undefined }));

const subscribeResize = (fn: () => void) => {
  window.addEventListener('resize', fn);
  return () => window.removeEventListener('resize', fn);
};

export function useViewportWidth(): number {
  return useSyncExternalStore(subscribeResize, () => window.innerWidth);
}

// ------------------------------------------------------------------ actions

export function isPanelShown(side: PanelSide, s = useLayout.getState()): boolean {
  return isNarrow() ? s.overlay === side : s[side].open;
}

export function togglePanel(side: PanelSide): void {
  if (isNarrow()) {
    useLayout.setState((s) => ({ overlay: s.overlay === side ? undefined : side }));
    return;
  }
  useLayout.setState((s) => ({ [side]: { ...s[side], open: !s[side].open } }));
}

export function closePanel(side: PanelSide): void {
  if (isNarrow()) {
    if (useLayout.getState().overlay === side) useLayout.setState({ overlay: undefined });
    return;
  }
  useLayout.setState((s) => ({ [side]: { ...s[side], open: false } }));
}

export function setPanelWidth(side: PanelSide, width: number): void {
  const clamped = clampWidth(side, width);
  if (clamped === useLayout.getState()[side].width) return;
  useLayout.setState((s) => ({ [side]: { ...s[side], width: clamped } }));
}

export function setGrouping(grouping: Grouping): void {
  useLayout.setState({ grouping });
}

/**
 * Docked widths that fit this window: both panels shrink (the wider one first) until the
 * workspace keeps MIN_WORKSPACE, but never below their minimum.
 */
export function fittedWidths(s: LayoutState, viewport: number): { left: number; right: number } {
  let left = s.left.open ? s.left.width : 0;
  let right = s.right.open ? s.right.width : 0;
  let excess = left + right + RAIL_WIDTH + MIN_WORKSPACE - viewport;
  while (excess > 0) {
    const canLeft = left > 0 ? left - PANEL_WIDTH.left.min : 0;
    const canRight = right > 0 ? right - PANEL_WIDTH.right.min : 0;
    if (canLeft <= 0 && canRight <= 0) break;
    const takeFromLeft = canLeft >= canRight;
    const take = Math.min(excess, takeFromLeft ? canLeft : canRight);
    if (takeFromLeft) left -= take;
    else right -= take;
    excess -= take;
  }
  return { left, right };
}
