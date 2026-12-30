import { useEffect, useRef, useState } from 'react';
import { Icon } from './Icon';

export type SelectOption = { value: string; label: string };

/** In-app select: a custom trigger plus a theme-aware choice sheet, not a native <select>. */
export function CustomSelect({ label, ariaLabel, value, options, onChange, disabled, className }: {
  label: string;
  ariaLabel?: string;
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const selected = options.find(option => option.value === value) ?? options[0];
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('keydown', onKey, true);
    return () => document.removeEventListener('keydown', onKey, true);
  }, [open]);
  const choose = (next: string) => {
    onChange(next);
    setOpen(false);
  };
  return <div ref={root} className={`custom-select${disabled ? ' is-disabled' : ''}${open ? ' is-open' : ''}${className ? ` ${className}` : ''}`}>
    <button type="button" className="custom-select-trigger" aria-label={ariaLabel ?? label} aria-haspopup="listbox"
      aria-expanded={open} disabled={disabled} onClick={() => setOpen(value => !value)}>
      <span>{selected?.label ?? '请选择'}</span>
      <Icon name="chevron" size={16} />
    </button>
    {open && <div className="custom-select-overlay" role="presentation">
      <button type="button" className="custom-select-scrim" aria-label="关闭选项" onClick={() => setOpen(false)} />
      <div className="custom-select-panel" role="listbox" aria-label={ariaLabel ?? label}>
        <div className="custom-select-title">{label}</div>
        {options.map(option => <button key={option.value} type="button" role="option" aria-selected={option.value === value}
          className={`custom-select-option${option.value === value ? ' active' : ''}`} onClick={() => choose(option.value)}>
          <span>{option.label}</span>
          {option.value === value && <Icon name="check" size={18} />}
        </button>)}
      </div>
    </div>}
  </div>;
}
