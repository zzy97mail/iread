import { useEffect, useRef, type ReactNode } from 'react';
import './sheet.css';

export type SheetItem = {
  label: string;
  hint?: string;
  icon?: ReactNode;
  danger?: boolean;
  disabled?: boolean;
  /** Keep the sheet open before running onSelect (used to open a sub-panel). */
  keepOpen?: boolean;
  trailing?: ReactNode;
  onSelect: () => void;
};
export type SheetSection = { title: string; items: SheetItem[] };

/**
 * A bottom sheet on phones and a small centred panel on desktop.
 * Focus moves into the panel on open, Esc / scrim / Cancel close it, and the
 * page behind is scroll-locked while it is open.
 */
export function Sheet({ title, onClose, onBack, children }: { title: string; onClose: () => void; onBack?: () => void; children: ReactNode }) {
  const panel = useRef<HTMLDivElement>(null);
  const lastFocused = useRef<Element | null>(null);

  useEffect(() => {
    lastFocused.current = document.activeElement;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    const first = panel.current?.querySelector<HTMLElement>('button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled)');
    (first ?? panel.current)?.focus();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        // A confirm/prompt dialog opened from this sheet lives above it; let the dialog handle Escape alone.
        if (document.querySelector('dialog.dialog-panel[open]')) return;
        event.preventDefault(); onClose(); return;
      }
      if (event.key !== 'Tab' || !panel.current) return;
      const focusable = Array.from(panel.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])',
      ));
      if (!focusable.length) return;
      const firstEl = focusable[0];
      const lastEl = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === firstEl) { event.preventDefault(); lastEl.focus(); }
      else if (!event.shiftKey && document.activeElement === lastEl) { event.preventDefault(); firstEl.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.body.style.overflow = previousOverflow;
      if (lastFocused.current instanceof HTMLElement) lastFocused.current.focus();
    };
  }, [onClose, title]);

  return <div className="sheet-backdrop" onMouseDown={event => { if (event.target === event.currentTarget) onClose(); }}>
    <div ref={panel} className="sheet-panel" role="dialog" aria-modal="true" aria-label={title} tabIndex={-1}>
      <div className="sheet-grip" aria-hidden="true" />
      <header className="sheet-head">
        {onBack && <button type="button" className="sheet-back" aria-label="返回上一层" onClick={onBack}>‹</button>}
        <h2>{title}</h2>
        <button type="button" className="sheet-close" aria-label="关闭" onClick={onClose}>完成</button>
      </header>
      <div className="sheet-body">{children}</div>
    </div>
  </div>;
}

export function SheetSectionList({ sections, onClose }: { sections: SheetSection[]; onClose: () => void }) {
  return <>
    {sections.map(section => <section className="sheet-section" key={section.title}>
      <h3>{section.title}</h3>
      <div className="sheet-list">
        {section.items.map(item => <button
          key={item.label}
          type="button"
          className={`sheet-item${item.danger ? ' danger' : ''}${item.disabled ? ' is-disabled' : ''}`}
          disabled={item.disabled}
          onClick={() => { if (!item.keepOpen) onClose(); item.onSelect(); }}
        >
          {item.icon && <span className="sheet-item-icon">{item.icon}</span>}
          <span className="sheet-item-text"><strong>{item.label}</strong>{item.hint && <small>{item.hint}</small>}</span>
          {item.trailing ?? <span className="sheet-item-chevron" aria-hidden="true">›</span>}
        </button>)}
      </div>
    </section>)}
  </>;
}
