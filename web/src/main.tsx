import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './tokens.css';
import './styles.css';
import './reader.css';
import './theme-dark.css';
import './apple.css';

// Pointer feedback must not leave a keyboard focus ring behind; keyboard use
// restores focus-visible outlines immediately.
document.addEventListener('pointerdown', () => document.documentElement.classList.add('pointer-input'), true);
document.addEventListener('keydown', () => document.documentElement.classList.remove('pointer-input'), true);
document.addEventListener('contextmenu', event => {
  // Reading uses its own touch selection overlay and menus.
  event.preventDefault();
});
document.addEventListener('gesturestart', event => event.preventDefault());
document.addEventListener('touchmove', event => { if (event.touches.length > 1) event.preventDefault(); }, { passive: false });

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
