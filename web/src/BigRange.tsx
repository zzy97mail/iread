import type { CSSProperties } from 'react';

/** Native range semantics with the custom iOS-style track/fill/white thumb. */
export function BigRange({ label, value, min, max, step = 1, disabled, valueText, onChange }: {
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  disabled?: boolean;
  valueText?: string;
  onChange: (value: number) => void;
}) {
  const fill = Math.max(0, Math.min(1, (value - min) / (max - min)));
  return <div className={`big-range${disabled ? ' is-disabled' : ''}`} style={{ '--fill': fill } as CSSProperties}>
    <div className="big-range-track" aria-hidden="true">
      <span className="big-range-fill" />
      <span className="big-range-thumb"><span className="big-range-value">{valueText ?? value}</span></span>
    </div>
    <input className="big-range-input" type="range" aria-label={label} min={min} max={max} step={step}
      value={value} disabled={disabled} onChange={event => onChange(Number(event.target.value))} />
  </div>;
}
