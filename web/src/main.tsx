import { createRoot } from 'react-dom/client';
import { App } from './App';
import './styles/app.css';
import './styles/hub.css';
import './styles/worksurface.css';
import './styles/collabsurface.css';
import './styles/messagecenter.css';
import './styles/plansurface.css';
import './styles/objectpage.css';

const root = document.getElementById('root');
if (!root) throw new Error('missing #root');

createRoot(root).render(<App />);
