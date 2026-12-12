import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import brandMark from '../../web/public/favicon.svg';
import { App } from './App';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <link rel="icon" type="image/svg+xml" sizes="any" href={brandMark} />
    <App />
  </StrictMode>,
);
