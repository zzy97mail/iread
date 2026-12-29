import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './tokens.css';
import './styles.css';
import './reader.css';
import './theme-dark.css';

if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  void navigator.serviceWorker.register('/sw.js').then(registration => {
    const activate = (worker: ServiceWorker | null) => {
      if (worker && navigator.serviceWorker.controller) worker.postMessage('SKIP_WAITING');
    };
    if (registration.waiting) activate(registration.waiting);
    registration.addEventListener('updatefound', () => {
      const installing = registration.installing;
      installing?.addEventListener('statechange', () => {
        if (installing.state === 'installed') activate(installing);
      });
    });
  }).catch(error => console.warn('离线缓存不可用', error));
  let controllerWasReady = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (controllerWasReady) window.dispatchEvent(new Event('iread:updated'));
    controllerWasReady = true;
  });
}

createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
