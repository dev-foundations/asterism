import type { ITheme } from '@xterm/xterm';

export type ThemeChoice = 'dark' | 'light' | 'system';

export interface Settings {
  theme: ThemeChoice;
  terminalTheme: 'dark' | 'light';
  fontSize: number;
  fontFamily: string;
  cursorBlink: boolean;
  notifications: boolean;
  navCollapsed: boolean;
  treeHidden: boolean;
}

export const DEFAULT_FONT = "'Cascadia Mono', 'Cascadia Code', Consolas, 'Courier New', monospace";

export const DEFAULT_SETTINGS: Settings = {
  theme: 'dark',
  terminalTheme: 'dark',
  fontSize: 14,
  fontFamily: DEFAULT_FONT,
  cursorBlink: true,
  notifications: true,
  navCollapsed: false,
  treeHidden: false,
};

const KEY = 'asterism.settings.v1';

export function loadSettings(): Settings {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Settings>;
    return { ...DEFAULT_SETTINGS, ...raw, fontSize: clampFont(raw.fontSize ?? DEFAULT_SETTINGS.fontSize) };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
}

export function clampFont(n: number): number {
  return Math.min(28, Math.max(9, Math.round(n)));
}

export function resolvedTheme(choice: ThemeChoice): 'dark' | 'light' {
  if (choice !== 'system') return choice;
  return window.matchMedia('(prefers-color-scheme: light)').matches ? 'light' : 'dark';
}

export const TERMINAL_THEMES: Record<'dark' | 'light', ITheme> = {
  dark: {
    background: '#090c15',
    foreground: '#d7dcea',
    cursor: '#e7eaf3',
    cursorAccent: '#090c15',
    selectionBackground: 'rgba(99, 102, 241, 0.38)',
    selectionInactiveBackground: 'rgba(99, 102, 241, 0.2)',
    black: '#1a2030',
    red: '#f7768e',
    green: '#9ece6a',
    yellow: '#e0af68',
    blue: '#7aa2f7',
    magenta: '#bb9af7',
    cyan: '#7dcfff',
    white: '#c3cadf',
    brightBlack: '#4b5570',
    brightRed: '#ff8ba0',
    brightGreen: '#b5e88b',
    brightYellow: '#f5c37f',
    brightBlue: '#94b6ff',
    brightMagenta: '#ccb0ff',
    brightCyan: '#a3e2ff',
    brightWhite: '#eef1f8',
  },
  light: {
    background: '#fbfcfe',
    foreground: '#1f2433',
    cursor: '#1f2433',
    cursorAccent: '#fbfcfe',
    selectionBackground: 'rgba(84, 87, 232, 0.25)',
    black: '#1f2433',
    red: '#c4314b',
    green: '#2f7d32',
    yellow: '#8f6200',
    blue: '#2f5fd0',
    magenta: '#8a3fc7',
    cyan: '#0e7490',
    white: '#9aa3b8',
    brightBlack: '#5b6478',
    brightRed: '#e0465f',
    brightGreen: '#3d9a41',
    brightYellow: '#b07a00',
    brightBlue: '#4878e8',
    brightMagenta: '#a25ce0',
    brightCyan: '#1590ae',
    brightWhite: '#3a4052',
  },
};
