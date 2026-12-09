import { createSignal } from 'solid-js';
import { api, errorMessage, events, type ExportResult, type ExportStatus } from '../api';
import { showToast } from '../components/Toast';
import { confirmDialog } from '../components/Actions';
import { accounts } from '../state';
import { t } from '../locales';

// An account's mail exported to mbox files (Settings › Accounts › Export…): one at a time, run
// by the core in the background; its progress shows in the sync status row and in Settings.

const [exportNow, setExportNow] = createSignal<ExportStatus | null>(null);
/** The export under way, if any. */
export { exportNow };

const email = (id: number) => accounts()?.find((a) => a.id === id)?.email ?? t('exports.theAccount');
const baseName = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;

/** Text for the status row while an export runs. */
export function exportLabel(s: ExportStatus): string {
  const account = email(s.accountId);
  return s.total > 0 ? t('exports.exportingProgress', { account, done: s.done, total: s.total }) : t('exports.exporting', { account });
}

function finished(r: ExportResult) {
  setExportNow(null);
  if (r.error) {
    showToast({ kind: 'error', text: t('exports.failed', { account: email(r.accountId), error: r.error }) });
    return;
  }
  const path = r.path ?? undefined;
  if (r.cancelled) {
    showToast({ kind: 'ok', text: t('exports.stopped', { count: r.written, file: baseName(r.path ?? '') }), path, ms: 10000 });
    return;
  }
  let text = t('exports.exported', { count: r.written, file: baseName(r.path ?? '') });
  if (r.partial + r.failed > 0) text += t('exports.incomplete', { count: r.partial + r.failed });
  showToast({ kind: r.partial + r.failed > 0 ? 'error' : 'ok', text, path, ms: 10000 });
}

/** Start exporting an account into a new folder in `dir`. */
export async function startExport(accountId: number, dir: string): Promise<void> {
  await api.exportAccount(accountId, dir);
  setExportNow((cur) => cur ?? { accountId, done: 0, total: 0 });
}

export function cancelExport(): void {
  void api.cancelExport().catch((e) => showToast({ kind: 'error', text: errorMessage(e) }));
}

/** Main window: follow exports (one may be running already), and ask before closing one. */
export function initExports(): void {
  api.exportStatus().then((s) => s && setExportNow(s), () => {});
  void events.onExportProgress((s) => setExportNow(s));
  void events.onExportFinished(finished);
  void events.onConfirmClose(async ({ status: s, quit }) => {
    const progress = s.total > 0 ? t('exports.progress', { done: s.done, total: s.total }) : '';
    const stop = await confirmDialog(
      t(quit ? 'exports.runningQuit' : 'exports.runningClose', { account: email(s.accountId), progress }),
      quit ? t('exports.stopQuit') : t('exports.stopClose'),
      t('exports.keep'),
    );
    if (stop) await api.closeAnyway(quit);
  });
}
