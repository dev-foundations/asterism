import { Archive, ArchiveRestore, Columns2, Copy, Download, ExternalLink, FolderInput, MessageSquarePlus, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import type { MachineView, SessionInfo } from '../../shared/protocol.ts';
import {
  archiveBlocker,
  archiveSession,
  copySessionPath,
  deleteSession,
  exportTranscript,
  isArchived,
  offersResume,
  openSession,
  restartSession,
  restoreSession,
  resumeTitle,
  showDialog,
  terminateSession,
} from '../lib/store.ts';
import type { SessionRef } from '../lib/workspace.ts';
import type { MenuItem } from './ui.tsx';

export function sessionMenuItems(ref: SessionRef, session: SessionInfo, machine: MachineView | undefined, opts: { inWorkspace?: boolean } = {}): MenuItem[] {
  const online = machine?.status === 'online';
  const running = session.status !== 'exited';
  const copy: MenuItem = { label: 'Copy folder path', icon: <Copy size={15} />, onSelect: () => void copySessionPath(ref) };
  const transcript: MenuItem = { label: 'Export transcript', icon: <Download size={15} />, disabled: !online, onSelect: () => void exportTranscript(ref) };
  const remove: MenuItem = { label: 'Delete…', icon: <Trash2 size={15} />, disabled: !online, danger: true, onSelect: () => deleteSession(ref) };

  if (isArchived(session)) {
    return [
      { label: 'Restore', icon: <ArchiveRestore size={15} />, disabled: !online, onSelect: () => void restoreSession(ref) },
      transcript,
      copy,
      { separator: true, label: '' },
      remove,
    ];
  }

  const items: MenuItem[] = [];
  if (!opts.inWorkspace) {
    items.push(
      { label: 'Open', icon: <ExternalLink size={15} />, onSelect: () => openSession(ref) },
      { label: 'Open in new tab', icon: <Plus size={15} />, onSelect: () => openSession(ref, { newTab: true }) },
      { label: 'Open to the right', icon: <Columns2 size={15} />, onSelect: () => openSession(ref, { split: 'row' }) },
      { separator: true, label: '' },
    );
  }
  const blocker = archiveBlocker(machine);
  items.push(
    { label: 'Rename…', icon: <Pencil size={15} />, disabled: !online, onSelect: () => showDialog({ kind: 'rename', ref }) },
    { label: 'Move to project…', icon: <FolderInput size={15} />, disabled: !online, onSelect: () => showDialog({ kind: 'rename', ref, focus: 'project' }) },
    copy,
    transcript,
    { separator: true, label: '' },
  );
  if (running) items.push({ label: 'Stop session…', icon: <Square size={15} />, disabled: !online, danger: true, onSelect: () => terminateSession(ref) });
  else if (offersResume(session, machine)) {
    items.push(
      { label: 'Resume', icon: <Play size={15} />, disabled: !online, title: resumeTitle(session), onSelect: () => void restartSession(ref, 'resume') },
      { label: 'New conversation', icon: <MessageSquarePlus size={15} />, disabled: !online, title: `Start ${session.agentName} again with a new conversation`, onSelect: () => void restartSession(ref, 'new') },
    );
  } else items.push({ label: 'Restart', icon: <Play size={15} />, disabled: !online, onSelect: () => void restartSession(ref) });
  items.push({ label: 'Archive', icon: <Archive size={15} />, disabled: !!blocker, title: blocker, onSelect: () => archiveSession(ref) }, remove);
  return items;
}
