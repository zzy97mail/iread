import type { ReaderSettings } from '../types';

type AppTheme = ReaderSettings['theme'];

const shellColors: Record<AppTheme, string> = {
  paper: '#f5f5f7',
  sepia: '#f5f5f7',
  night: '#121212',
  oled: '#000000',
  eink: '#ffffff',
};

const readerColors: Record<AppTheme, string> = {
  paper: '#ffffff',
  sepia: '#f5eee2',
  night: '#181818',
  oled: '#000000',
  eink: '#ffffff',
};

/** Let the browser status bar follow the visible page background. */
function applyStatusBarColor(color: string) {
  if (typeof document === 'undefined') return;
  let meta = document.head.querySelector<HTMLMetaElement>('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.name = 'theme-color';
    document.head.appendChild(meta);
  }
  if (meta.content !== color) meta.content = color;
  // Also color the root canvas for browsers/WebViews that draw an edge-to-edge
  // status bar from the page rather than from the theme-color meta tag.
  document.documentElement.style.backgroundColor = color;
  document.body.style.backgroundColor = color;
}

export function applyShellStatusBarColor(theme: AppTheme = 'paper') {
  applyStatusBarColor(shellColors[theme] ?? shellColors.paper);
}

export function applyAuthStatusBarColor() {
  applyStatusBarColor('#ececec');
}

export function applyReaderStatusBarColor(theme: AppTheme, eink = false) {
  applyStatusBarColor(eink ? '#ffffff' : (readerColors[theme] ?? readerColors.paper));
}
