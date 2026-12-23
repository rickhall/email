import { api, errorMessage, type Card, type ContactGroup } from '../api';
import { reloadCards } from '../lib/addressBook';
import { LOCAL_STARRED, localGroups, sourceCount } from '../lib/contactSources';
import { reloadGoogleStatus } from '../lib/googleContacts';
import { t } from '../locales';
import { confirmDialog, promptDialog } from './Actions';
import { openContextMenu, type MenuItem } from './ContextMenu';
import { StarFilledIcon, StarIcon, TagIcon } from './Icons';
import { showToast } from './Toast';

// Starred and the groups of contacts kept only on this computer (Google's and Outlook's are
// changed there): made, renamed and deleted here, and each contact's chosen on its card.

async function change(go: () => Promise<unknown>) {
  try {
    await go();
    await reloadCards();
  } catch (e) {
    showToast({ kind: 'error', text: errorMessage(e) });
  }
}

/** Ask for a name; the group made or (`g`) renamed. `then`: with the new one. */
export function nameGroup(g: ContactGroup | null, then?: (resource: string) => Promise<unknown>) {
  promptDialog({
    title: t(g ? 'addressBook.renameGroupTitle' : 'addressBook.newGroupTitle'),
    label: t('folderMenu.name'),
    ok: t(g ? 'folderMenu.renameButton' : 'folderMenu.create'),
    value: g?.name,
    submit: async (name) => {
      try {
        const resource = await api.saveLocalGroup(g?.resource ?? null, name.trim());
        await then?.(resource);
      } catch (e) {
        return errorMessage(e);
      }
      await reloadGoogleStatus();
      await reloadCards();
      return null;
    },
  });
}

async function deleteGroup(g: ContactGroup) {
  const count = sourceCount({ kind: 'group', id: null, group: g.resource });
  if (!(await confirmDialog(t('addressBook.deleteGroupConfirm', { name: g.name, count }), t('addressBook.delete')))) return;
  await change(() => api.deleteLocalGroup(g.resource));
  await reloadGoogleStatus();
}

/** The menu of a group in the sidebar, or (null, or Starred) of This computer. */
export const groupMenu = (g: ContactGroup | null): MenuItem[] => [
  ...(g && g.resource !== LOCAL_STARRED
    ? [
        { label: t('addressBook.renameGroup'), run: () => nameGroup(g) },
        { label: t('addressBook.deleteGroup'), run: () => void deleteGroup(g) },
      ]
    : []),
  { label: t('addressBook.newGroup'), separatorBefore: !!g && g.resource !== LOCAL_STARRED, run: () => nameGroup(null) },
];

/** On the card of a contact kept only here: its star, and the groups it's in. */
export function GroupButtons(props: { card: Card }) {
  const has = (resource: string) => (props.card.groups ?? []).includes(resource);
  const toggle = (resource: string) => void change(() => api.setCardGroup(props.card.id, resource, !has(resource)));
  const open = (e: MouseEvent & { currentTarget: HTMLElement }) => {
    const r = e.currentTarget.getBoundingClientRect();
    e.stopPropagation();
    const id = props.card.id;
    const groups = localGroups().filter((g) => g.resource !== LOCAL_STARRED);
    openContextMenu(new MouseEvent('click', { clientX: r.left, clientY: r.bottom + 4 }), [
      ...groups.map((g) => ({ label: g.name, checked: has(g.resource), run: () => toggle(g.resource) })),
      { label: t('addressBook.newGroup'), separatorBefore: groups.length > 0, run: () => nameGroup(null, (made) => api.setCardGroup(id, made, true)) },
    ]);
  };
  const starLabel = () => t(has(LOCAL_STARRED) ? 'addressBook.unstar' : 'addressBook.star');
  return (
    <>
      <button class="icon-btn ct-star" classList={{ on: has(LOCAL_STARRED) }} aria-pressed={has(LOCAL_STARRED)} title={starLabel()} aria-label={t('addressBook.starred')} onClick={() => toggle(LOCAL_STARRED)}>
        {has(LOCAL_STARRED) ? <StarFilledIcon /> : <StarIcon />}
      </button>
      <button class="icon-btn" aria-haspopup="menu" title={t('addressBook.groups')} aria-label={t('addressBook.groups')} onClick={open}>
        <TagIcon />
      </button>
    </>
  );
}
