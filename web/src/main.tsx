import React from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import { registerUpdateWorker } from './lib/update';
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

registerUpdateWorker();

createRoot(document.getElementById('root')!).render(
  <React.StrictMode><App /></React.StrictMode>,
);
