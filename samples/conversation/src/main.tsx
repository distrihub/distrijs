import { createRoot } from 'react-dom/client';
import { Page, PAGES, type PageName } from './Pages';

// ?page=channel|direct|transcript|states|markdown&theme=light|dark
const asked = new URLSearchParams(location.search), name = asked.get('page') as PageName | null;
createRoot(document.getElementById('root')!).render(<Page name={name && PAGES.includes(name) ? name : 'channel'} dark={asked.get('theme') !== 'light'} />);
