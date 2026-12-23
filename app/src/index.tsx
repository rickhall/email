/* @refresh reload */
import { render } from 'solid-js/web';
import './lib/platform';
import './lib/theme';
import { isComposeWindow, isPrintWindow, isSettingsWindow } from './lib/windows';
import { limitNativeMenu } from './lib/nativeMenu';
import { followPointerInMenus } from './lib/menuHighlight';
import './styles.css';

limitNativeMenu();
followPointerInMenus();

const root = document.getElementById('root');
if (!root) throw new Error('#root missing');
// A compose window shows only the composer (lib/windows.ts); the main window, the mail app. The
// composer's editor is loaded on demand, so the main window starts without it.
if (isComposeWindow) {
  void import('./components/ComposeWindow').then(({ ComposeWindow }) => render(() => <ComposeWindow />, root));
} else if (isSettingsWindow) {
  void import('./components/Settings').then(({ SettingsWindow }) => render(() => <SettingsWindow />, root));
} else if (isPrintWindow) {
  void import('./components/PrintWindow').then(({ PrintWindow }) => render(() => <PrintWindow />, root));
} else {
  void import('./App').then(({ App }) => render(() => <App />, root));
}
