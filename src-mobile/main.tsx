import React from 'react';
import ReactDOM from 'react-dom/client';

import App from '@m/App';
import '@m/theme/tokens.css';
import { blockNativeContextMenu } from '@/shared/nativeContextMenu';

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/m/sw.js', { scope: '/m/' }).catch((error) => console.warn('SW registration failed', error));
}

blockNativeContextMenu('input, textarea, [contenteditable="true"]');

const root = document.getElementById('root');
if (!root) {
  throw new Error('#root missing');
}
ReactDOM.createRoot(root).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);
