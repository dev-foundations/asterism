import { Columns2, Copy, Download, ExternalLink, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import {
  copySessionPath,
  exportTranscript,
  openSession,
  removeSession,
  restartSession,
  showDialog,
  terminateSession,
} from '../lib/store.ts';
import type { SessionRef } from '../lib/workspace.ts';
import type { MenuItem } from './ui.tsx';

export function sessionMenuItems(ref: SessionRef, session: SessionInfo, machine: MachineView | undefined, opts: { inWorkspace?: boolean } = {}): MenuItem[] {
  const online = machine?.status === 'online';
  const running = session.status !== 'exited';
  const items: MenuItem[] = [];
  if (!opts.inWorkspace) {
    items.push(
      { label: 'Open', icon: <ExternalLink size={15} />, onSelect: () => openSession(ref) },
      { label: 'Open in new tab', icon: <Plus size={15} />, onSelect: () => openSession(ref, { newTab: true }) },
      { label: 'Open to the right', icon: <Columns2 size={15} />, onSelect: () => openSession(ref, { split: 'row' }) },
      { separator: true, label: '' },
    );
  }
  items.push(
    { label: 'Rename…', icon: <Pencil size={15} />, disabled: !online, onSelect: () => showDialog({ kind: 'rename', ref }) },
    { label: 'Copy folder path', icon: <Copy size={15} />, onSelect: () => void copySessionPath(ref) },
    { label: 'Export transcript', icon: <Download size={15} />, disabled: !online, onSelect: () => void exportTranscript(ref) },
    { separator: true, label: '' },
  );
  if (running) items.push({ label: 'Stop session…', icon: <Square size={15} />, disabled: !online, danger: true, onSelect: () => terminateSession(ref) });
  else items.push({ label: 'Restart', icon: <Play size={15} />, disabled: !online, onSelect: () => void restartSession(ref) });
  items.push({ label: 'Remove…', icon: <Trash2 size={15} />, disabled: !online, danger: true, onSelect: () => removeSession(ref) });
  return items;
}
