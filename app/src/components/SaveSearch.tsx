import { Match, Show, Switch } from 'solid-js';
import { addSavedSearch, removeSavedSearch, replaceSavedSearch, savedSearchNamed, savedSearchOnScreen, searchKindOf, suggestedName } from '../lib/favorites';
import { searchQuery } from '../state';
import { confirmDialog, promptDialog } from './Actions';
import { PaperclipIcon, PersonIcon, SearchIcon, SentIcon, StarFilledIcon, StarIcon } from './Icons';

// The one place a search goes into Favorites: the ☆ in the search results' header, beside View
// options. ☆ asks for a name (a tag's name for a tag's search, else the query) and keeps the
// search there with where it looks and what it matches in; ★ when the search on screen is one
// already kept (opened from Favorites, or typed again with the same choices), and a click takes
// it out again, as Remove from favorites does for a folder. Saved under a name another has,
// it asks to replace that one (the search refined), which keeps its place.

export function SaveSearchButton() {
  const saved = () => savedSearchOnScreen();
  return (
    <button
      class="icon-btn toggle save-search-btn"
      classList={{ on: !!saved() }}
      disabled={!searchQuery().trim()}
      aria-pressed={!!saved()}
      title={saved() ? 'Remove search from favorites' : 'Add search to favorites'}
      aria-label={saved() ? 'Remove search from favorites' : 'Add search to favorites'}
      onClick={() => {
        const s = saved();
        if (s) {
          removeSavedSearch(s.id);
          return;
        }
        promptDialog({
          title: 'Add to favorites',
          text: 'This search goes in Favorites, and looks where it looks now and matches what it matches now.',
          label: 'Name',
          ok: 'Add',
          value: suggestedName(),
          submit: async (name) => {
            if (!name.trim()) return 'A saved search needs a name.';
            const same = savedSearchNamed(name);
            if (!same) {
              addSavedSearch(name);
              return null;
            }
            // Saved again under its name: most likely the search refined. Asked once this
            // dialog has closed (one dialog at a time); No leaves the old one as it was.
            setTimeout(async () => {
              const ok = await confirmDialog(`There's already a saved search called “${same.name}” (${same.query}). Replace it with this search? It keeps its place in Favorites.`, 'Replace');
              if (ok) replaceSavedSearch(same.id);
            });
            return null;
          },
        });
      }}
    >
      <Show when={saved()} fallback={<StarIcon />}>
        <StarFilledIcon />
      </Show>
    </button>
  );
}

/** A saved search's icon, other than a tag's: a person for one sender (`from:`), the sent arrow
 *  for one recipient (`to:`), a paperclip for one attachment's name; else the magnifier. */
export function SavedSearchIcon(props: { query: string; size?: number }) {
  const kind = () => searchKindOf(props.query);
  return (
    <Switch fallback={<SearchIcon size={props.size} />}>
      <Match when={kind() === 'from'}>
        <PersonIcon size={props.size} />
      </Match>
      <Match when={kind() === 'to'}>
        <SentIcon size={props.size} />
      </Match>
      <Match when={kind() === 'attachment'}>
        <PaperclipIcon size={props.size} />
      </Match>
    </Switch>
  );
}
