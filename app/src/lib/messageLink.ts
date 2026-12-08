import { createSignal } from 'solid-js';
import { api, errorMessage } from '../api';
import { t } from '../locales';
import type { MenuItem } from '../components/ContextMenu';
import { showToast } from '../components/Toast';
import { broadcast, onBroadcast } from './windows';

// Copy message link: a message's id, on the clipboard, for an AI app (the MCP tools take a
// message by id: "draft a reply to Email message 50834"). Offered only while MCP is on
// (Settings › AI apps): without it no AI app can open the message.

const [mcpOn, setMcpOn] = createSignal(false);
export { mcpOn };

/** Asks the core whether MCP is on: at start, and when another window changes it. */
export function loadMcpOn(): void {
  void api.mcpStatus().then(
    (s) => setMcpOn(s.settings.enabled),
    () => {},
  );
}
onBroadcast('setting-changed', (p) => {
  if (p.name === 'mcp') loadMcpOn();
});

/** Settings › AI apps turned MCP on or off: this window and the others follow. */
export function mcpChanged(on: boolean): void {
  setMcpOn(on);
  broadcast('setting-changed', { name: 'mcp' });
}

/** What's copied: the message as the MCP tools know it. */
export const messageLinkText = (id: number): string => t('messageMenu.link', { id: String(id) });

/** The menu's Copy message link, while MCP is on (else nothing). */
export function messageLinkItems(id: number): MenuItem[] {
  if (!mcpOn()) return [];
  return [
    {
      label: t('messageMenu.copyLink'),
      run: () =>
        void navigator.clipboard.writeText(messageLinkText(id)).then(
          () => showToast({ kind: 'ok', text: t('messageMenu.linkCopied'), ms: 2000 }),
          (e) => showToast({ kind: 'error', text: errorMessage(e) }),
        ),
    },
  ];
}
