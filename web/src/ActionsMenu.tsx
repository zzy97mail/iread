import { useEffect, useState, type ReactNode } from 'react';
import { Icon } from './Icon';
import { Sheet, SheetSectionList, type SheetSection } from './Sheet';

/** Reactive media-query flag; mobile-only controls render only after hydration. */
export function useIsMobile(query = '(max-width: 760px)') {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && !!window.matchMedia && window.matchMedia(query).matches);
  useEffect(() => {
    if (typeof window === 'undefined' || !window.matchMedia) return;
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

/**
 * Round "more" trigger for mobile page headings, with an optional custom sheet.
 * Desktop pages keep their original inline controls and do not render this.
 */
export function ActionsMenu({ label, title, sections, children, open, onOpenChange }: {
  label: string;
  title?: string;
  sections?: SheetSection[];
  children?: ReactNode;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [internal, setInternal] = useState(false);
  const isOpen = open ?? internal;
  const setOpen = (next: boolean) => {
    if (onOpenChange) onOpenChange(next);
    else setInternal(next);
  };
  return <>
    <button type="button" className="more-button" aria-label={label} aria-haspopup="dialog" aria-expanded={isOpen} onClick={() => setOpen(true)}>
      <Icon name="more" size={22} />
    </button>
    {isOpen && <Sheet title={title ?? label} onClose={() => setOpen(false)}>
      {sections ? <SheetSectionList sections={sections} onClose={() => setOpen(false)} /> : children}
    </Sheet>}
  </>;
}
