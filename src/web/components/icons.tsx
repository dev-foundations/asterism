import { Apple, Bot, SquareTerminal } from 'lucide-react';

export function Logo({ size = 30 }: { size?: number }) {
  return (
    <svg className="brand-logo" width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
      <defs>
        <linearGradient id="asterism-logo" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="#4f46e5" />
          <stop offset="1" stopColor="#7c3aed" />
        </linearGradient>
      </defs>
      <rect width="64" height="64" rx="15" fill="url(#asterism-logo)" />
      <path d="M17 22l11 10-11 10" fill="none" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" strokeLinejoin="round" />
      <path d="M33 43h14" stroke="#fff" strokeWidth="5.5" strokeLinecap="round" />
    </svg>
  );
}

/** Neutral marks in each vendor's colour (not the vendors' logos). */
function Burst({ size }: { size: number }) {
  const rays = Array.from({ length: 8 }, (_, i) => i * 22.5 * 2);
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
      <g transform="translate(12 12)" fill="var(--claude)">
        {rays.map((deg) => (
          <path key={deg} d="M-1.25 -1.5 L0 -10.5 L1.25 -1.5 Z" transform={`rotate(${deg})`} />
        ))}
        {rays.map((deg) => (
          <path key={`s${deg}`} d="M-0.9 -1.2 L0 -7 L0.9 -1.2 Z" transform={`rotate(${deg + 22.5})`} />
        ))}
        <circle r="2.2" />
      </g>
    </svg>
  );
}

function Hex({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="var(--codex)" strokeWidth="1.8" strokeLinejoin="round" strokeLinecap="round">
      <path d="M12 2.5l8.2 4.75v9.5L12 21.5l-8.2-4.75v-9.5z" />
      <path d="M8.4 9.6l2.7 2.4-2.7 2.4M12.6 14.6h3" />
    </svg>
  );
}

export function AgentMark({ agentId, kind, size = 22 }: { agentId: string; kind?: 'agent' | 'shell'; size?: number }) {
  let mark;
  if (agentId === 'claude') mark = <Burst size={size} />;
  else if (agentId === 'codex') mark = <Hex size={size} />;
  else if (kind === 'shell' || agentId === 'pwsh' || agentId === 'cmd' || agentId === 'ps') mark = <SquareTerminal size={size} color="var(--shell)" strokeWidth={1.8} />;
  else mark = <Bot size={size} color="var(--accent-text)" strokeWidth={1.8} />;
  return <span className="agent-mark">{mark}</span>;
}

export function WindowsGlyph({ size = 16, color = '#3b9cff' }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" aria-hidden="true" fill={color}>
      <rect x="1" y="1" width="6.4" height="6.4" rx="0.6" />
      <rect x="8.6" y="1" width="6.4" height="6.4" rx="0.6" />
      <rect x="1" y="8.6" width="6.4" height="6.4" rx="0.6" />
      <rect x="8.6" y="8.6" width="6.4" height="6.4" rx="0.6" />
    </svg>
  );
}

export function OsGlyph({ platform, size = 16 }: { platform?: string; size?: number }) {
  if (!platform || platform === 'win32') return <WindowsGlyph size={size} />;
  if (platform === 'darwin') return <Apple size={size} color="var(--text-muted)" aria-label="macOS" />;
  return <SquareTerminal size={size} color="var(--text-muted)" aria-label={platform === 'linux' ? 'Linux' : platform} />;
}
