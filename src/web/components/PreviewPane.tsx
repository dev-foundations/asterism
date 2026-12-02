import { Copy, Download, ExternalLink, File, FileText, Film, Folder, Globe, Image as ImageIcon, Loader2, Maximize2, Minimize2, Music, RefreshCw, TriangleAlert, X } from 'lucide-react';
import { useEffect } from 'react';
import { previewKind, type PreviewKind } from '../../shared/protocol.ts';
import { copyText, openExternal } from '../lib/desktop.ts';
import { shortPath } from '../lib/format.ts';
import { PREVIEW_RENEW_MS, closePane, focusPane, loadPreview, machineById, toast, toggleMaximize, usePreviews, useStore } from '../lib/store.ts';
import { previewKey, type PaneLeaf, type Tab } from '../lib/workspace.ts';
import { OsGlyph } from './icons.tsx';

// Pages run with scripts and their own storage, on their own site (p<label>.localhost), so
// they can't reach Asterism; no top navigation. PDFs get no sandbox (the viewer needs it).
const SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-popups allow-popups-to-escape-sandbox allow-modals allow-downloads';

const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const dirName = (p: string) => p.replace(/[\\/][^\\/]*$/, '') || p;

function sizeLabel(n: number): string {
  if (n < 1024) return `${n} bytes`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  if (n < 1024 ** 3) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  return `${(n / 1024 ** 3).toFixed(2)} GB`;
}

export function KindIcon({ kind, size = 15 }: { kind: PreviewKind; size?: number }) {
  const p = { size, className: 'kind-icon' };
  if (kind === 'html') return <Globe {...p} />;
  if (kind === 'image') return <ImageIcon {...p} />;
  if (kind === 'video') return <Film {...p} />;
  if (kind === 'audio') return <Music {...p} />;
  if (kind === 'pdf' || kind === 'text') return <FileText {...p} />;
  return <File {...p} />;
}

// A click inside a page never reaches the pane: notice the focus moving into a frame.
let watchingFrames = false;
function watchFrameFocus(): void {
  if (watchingFrames) return;
  watchingFrames = true;
  window.addEventListener('blur', () =>
    setTimeout(() => {
      const el = document.activeElement;
      if (!(el instanceof HTMLIFrameElement) || !el.classList.contains('file-preview-frame')) return;
      const paneId = el.closest<HTMLElement>('[data-pane-id]')?.dataset.paneId;
      const tabId = useStore.getState().activeTabId;
      if (paneId && tabId) focusPane(tabId, paneId);
    }, 0),
  );
}

/** A file from a machine, shown in a pane: a page, an image, a video… */
export function PreviewPane({ tab, pane, split }: { tab: Tab; pane: PaneLeaf; split: boolean }) {
  const preview = pane.preview!;
  const key = previewKey(preview);
  const entry = usePreviews((s) => s.entries[key]);
  const machines = useStore((s) => s.machines);
  const machine = machineById(preview.machineId, machines);
  const online = machine?.status === 'online';
  const focused = tab.activePaneId === pane.id;
  const maximized = tab.maximizedPaneId === pane.id;
  const name = baseName(preview.path);
  const kind = entry?.info?.kind ?? previewKind(name);
  const url = entry?.info?.url;

  useEffect(() => watchFrameFocus(), []);

  // The address answers while renewed: ask when shown, then renew while the pane is open.
  useEffect(() => {
    if (!online) return;
    void loadPreview(preview);
    const timer = setInterval(() => void loadPreview(preview, { force: true }), PREVIEW_RENEW_MS - 5 * 60_000);
    return () => clearInterval(timer);
  }, [key, online]); // eslint-disable-line react-hooks/exhaustive-deps

  const copyPath = () =>
    void copyText(preview.path).then(
      () => toast({ kind: 'success', title: 'Path copied', text: preview.path }, 3_000),
      () => toast({ kind: 'error', title: 'Could not copy the path' }),
    );

  let body: React.ReactNode;
  if (!machine) {
    body = <PreviewNote title="This machine is no longer in your list" />;
  } else if (!online) {
    body = <PreviewNote title={`${machine.name} is not connected`} text="The file shows again once it is back." />;
  } else if (entry?.error && !url) {
    body = (
      <PreviewNote title={entry.error.title} text={entry.error.text} warn>
        <button className="btn small" onClick={() => void loadPreview(preview, { force: true, reload: true })}>
          <RefreshCw size={14} /> Try again
        </button>
      </PreviewNote>
    );
  } else if (!url) {
    body = (
      <div className="file-preview-note">
        <Loader2 size={18} className="spin" />
      </div>
    );
  } else if (kind === 'other') {
    body = (
      <PreviewNote title={name} text={`${entry?.info ? sizeLabel(entry.info.size) : ''} · This kind of file can't be shown here.`}>
        <button className="btn small primary" onClick={() => openExternal(url)}>
          <Download size={14} /> Download
        </button>
      </PreviewNote>
    );
  } else {
    body = (
      <iframe
        key={`${url}#${entry?.reload ?? 0}`}
        className="file-preview-frame"
        data-kind={kind}
        src={url}
        title={name}
        sandbox={kind === 'pdf' ? undefined : SANDBOX}
        allow="fullscreen"
        referrerPolicy="no-referrer"
      />
    );
  }

  return (
    <div className={`pane ${focused ? 'focused' : ''} ${split ? 'in-split' : ''}`} data-pane-id={pane.id} onMouseDown={() => focusPane(tab.id, pane.id)}>
      <div className="pane-header">
        <KindIcon kind={kind} />
        <span className="pane-title" title={preview.path}>
          {name}
        </span>
        <span className="pane-meta">
          {machines.length > 1 && (
            <span className="where">
              <OsGlyph platform={machine?.info?.os.platform} size={11} />
              {machine?.name ?? '…'}
            </span>
          )}
          <span className="cwd" title={preview.path}>
            <Folder size={11} />
            {shortPath(dirName(preview.path), 48)}
          </span>
          {entry?.info?.scope === 'file' && (
            <span className="pill outline compact" title="Its folder holds many other files (home folder, Desktop, Documents, Downloads…), so the page may not load the files next to it">
              Only this file
            </span>
          )}
        </span>
        <div className="pane-actions">
          <button className="icon-btn tiny" aria-label="Reload" title="Reload" disabled={!online} onClick={() => void loadPreview(preview, { force: true, reload: true })}>
            <RefreshCw size={14} />
          </button>
          <button className="icon-btn tiny" aria-label="Open in browser" title="Open in your browser" disabled={!url} onClick={() => url && openExternal(url)}>
            <ExternalLink size={14} />
          </button>
          <button className="icon-btn tiny" aria-label="Copy path" title="Copy the file's path" onClick={copyPath}>
            <Copy size={14} />
          </button>
          <button className="icon-btn tiny" aria-label={maximized ? 'Restore layout' : 'Maximize pane'} title={maximized ? 'Restore layout' : 'Maximize pane'} onClick={() => toggleMaximize(tab.id, pane.id)}>
            {maximized ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </button>
          <button className="icon-btn tiny" aria-label="Close preview" title="Close preview" onClick={() => closePane(tab.id, pane.id)}>
            <X size={14} />
          </button>
        </div>
      </div>
      <div className="pane-body file-preview-body">{body}</div>
    </div>
  );
}

function PreviewNote({ title, text, warn, children }: { title: string; text?: string; warn?: boolean; children?: React.ReactNode }) {
  return (
    <div className="file-preview-note">
      <div className="card">
        {warn && <TriangleAlert size={18} color="var(--warning)" />}
        <div className="title">{title}</div>
        {text && <div className="muted small">{text}</div>}
        {children}
      </div>
    </div>
  );
}
