import { Archive, ArchiveRestore, Columns2, Copy, Download, ExternalLink, Eye, EyeOff, FolderInput, MessageSquarePlus, Pencil, Play, Plus, Square, Trash2 } from 'lucide-react';
import { projectOf, sessionKey, type MachineView, type SessionInfo } from '../../shared/protocol.ts';
import {
  archiveBlocker,
  archiveSession,
  copySessionPath,
  deleteSession,
  exportTranscript,
  hideFromOrchestrator,
  isArchived,
  offersResume,
  openSession,
  restartSession,
  restoreSession,
  resumeTitle,
  showDialog,
  terminateSession,
  useStore,
} from '../lib/store.ts';
import type { SessionRef } from '../lib/workspace.ts';
import type { MenuItem } from './ui.tsx';

/**
 * "Hide from the orchestrator" and its opposite. Offered while an orchestrator may see sessions
 * at all, and always for what is already hidden (so that it can be shown again).
 */
function orchestratorItems(ref: SessionRef, session: SessionInfo): MenuItem[] {
  const view = useStore.getState().orchestrator;
  const project = projectOf(session);
  if (view.hiddenSessions.includes(sessionKey(ref.machineId, ref.sessionId))) {
    return [{ label: 'Show to the orchestrator', icon: <Eye size={15} />, onSelect: () => void hideFromOrchestrator({ ...ref, hidden: false }, session.name) }];
  }
  if (view.hiddenProjects.includes(project)) {
    return [{ label: 'Hidden from the orchestrator', icon: <EyeOff size={15} />, disabled: true, title: `Its project, ${project}, is hidden: show it again on the Projects page` }];
  }
  if (view.level === 'off') return [];
  return [
    {
      label: 'Hide from the orchestrator',
      icon: <EyeOff size={15} />,
      title: 'It will neither list this session, read its screen nor change it',
      onSelect: () => void hideFromOrchestrator({ ...ref, hidden: true }, session.name),
    },
  ];
}

/** The same for a whole project: every session of it, also the ones started later. */
export function projectOrchestratorItems(project: string): MenuItem[] {
  const view = useStore.getState().orchestrator;
  if (view.hiddenProjects.includes(project)) {
    return [{ label: 'Show project to the orchestrator', icon: <Eye size={15} />, onSelect: () => void hideFromOrchestrator({ project, hidden: false }, project) }];
  }
  if (view.level === 'off') return [];
  return [
    {
      label: 'Hide project from the orchestrator',
      icon: <EyeOff size={15} />,
      title: 'It will neither list its sessions, read their screens nor change them, including the ones started later',
      onSelect: () => void hideFromOrchestrator({ project, hidden: true }, project),
    },
  ];
}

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
      ...orchestratorItems(ref, session),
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
    ...orchestratorItems(ref, session),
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
