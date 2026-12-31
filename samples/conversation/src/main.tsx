import { createRoot } from 'react-dom/client';
import { Page, PAGES, type PageName } from './Pages';

// ?page=channel|direct|transcript|states|markdown&theme=light|dark; ?screen=<name>: one of the screens the reference pictures are of.
const asked = new URLSearchParams(location.search), name = asked.get('page') as PageName | null, screen = asked.get('screen');
const root = createRoot(document.getElementById('root')!);
if (screen) void import('./screens').then(({ Screens, SCREENS }) => root.render(<Screens name={SCREENS.find((s) => s === screen) ?? 'conversation'} touch={asked.get('touch') === '1'} />));
else root.render(<Page name={name && PAGES.includes(name) ? name : 'channel'} dark={asked.get('theme') !== 'light'} />);
