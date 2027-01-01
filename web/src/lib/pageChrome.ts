import type { ReaderSettings } from '../types';

export type PageChromeParts = readonly [string, string, string];

export interface PageChromeSnapshot {
  header: PageChromeParts;
  footer: PageChromeParts;
  headerVisible: boolean;
  footerVisible: boolean;
}

export function pageChromeMargin(viewportWidth: number): number {
  return viewportWidth <= 760 ? 23 : 26;
}

export function pageChromeSectionConfigured(settings: ReaderSettings, key: 'pageHeader' | 'pageFooter'): boolean {
  const chrome = settings[key];
  return chrome.show && [chrome.left, chrome.center, chrome.right].some(token => token !== 'none');
}

export function pageChromeConfigured(settings: ReaderSettings): boolean {
  return pageChromeSectionConfigured(settings, 'pageHeader') || pageChromeSectionConfigured(settings, 'pageFooter');
}

const TEXT_ALIGN = ['left', 'center', 'right'] as const;

/**
 * Paint a page-chrome slot with left/center/right tokens. The same painter is
 * used by the paginator's built-in head/foot marginals and by TXT's sticky
 * in-content slots, so page furniture stays inside the page instead of being
 * a separate overlay component.
 */
export function paintPageChromeSlot(slot: HTMLElement, parts: PageChromeParts, visible: boolean) {
  if (!visible) {
    slot.replaceChildren();
    slot.style.display = 'none';
    return;
  }
  slot.style.display = 'grid';
  slot.style.gridTemplateColumns = 'minmax(0, 1fr) minmax(0, 1fr) minmax(0, 1fr)';
  slot.style.gap = '12px';
  slot.style.alignItems = 'center';
  slot.style.width = '100%';
  slot.style.minWidth = '0';
  slot.style.boxSizing = 'border-box';
  slot.style.paddingInline = 'var(--iread-page-chrome-padding, 16px)';
  slot.style.fontSize = 'var(--iread-page-chrome-font, 12px)';
  slot.style.lineHeight = '1.5';
  slot.style.opacity = '1';
  slot.style.color = 'var(--reader-muted)';
  slot.style.whiteSpace = 'normal';
  slot.style.textAlign = 'initial';
  slot.style.overflow = 'visible';
  slot.style.textOverflow = 'clip';
  slot.style.userSelect = 'none';
  slot.style.setProperty('-webkit-user-select', 'none');
  const spans = parts.map((text, index) => {
    const span = document.createElement('span');
    span.className = TEXT_ALIGN[index];
    span.textContent = text;
    span.style.minWidth = '0';
    span.style.overflow = 'hidden';
    span.style.whiteSpace = 'nowrap';
    span.style.textOverflow = 'ellipsis';
    span.style.textAlign = TEXT_ALIGN[index];
    return span;
  });
  slot.replaceChildren(...spans);
}

export function pageChromeSnapshot(header: PageChromeParts, footer: PageChromeParts, headerVisible: boolean, footerVisible: boolean): PageChromeSnapshot {
  return { header, footer, headerVisible, footerVisible };
}
