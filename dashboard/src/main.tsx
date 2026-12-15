import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';
import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import { DEFAULT_REPO } from './data/simulationFixtures';

const rootEl = document.getElementById('root');
if (!rootEl) {
  throw new Error('Root element #root not found');
}

const initialMode = import.meta.env.VITE_DEFAULT_MODE ?? 'auto';

ReactDOM.createRoot(rootEl).render(
  <React.StrictMode>
    <App
      repo={new URLSearchParams(location.search).get('repo') || import.meta.env.VITE_REPO || DEFAULT_REPO}
      initialMode={initialMode}
      apiBaseUrl={import.meta.env.VITE_API_BASE_URL || undefined}
      wsBaseUrl={import.meta.env.VITE_WS_BASE_URL || undefined}
      authToken={import.meta.env.VITE_AUTH_TOKEN || undefined}
    />
  </React.StrictMode>,
);
