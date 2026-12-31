import { useEffect, useRef, useState } from 'react';
import './dialog.css';

type ConfirmOptions = {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  checkbox?: { label: string; checked?: boolean };
};
type ConfirmChoice = { confirmed: boolean; checked: boolean };
type PromptOptions = {
  title: string;
  message?: string;
  placeholder?: string;
  initialValue?: string;
  confirmText?: string;
  cancelText?: string;
  inputType?: 'text' | 'password';
  danger?: boolean;
};
type ChooseOptions = {
  title: string;
  message?: string;
  cancelText?: string;
  options: { value: string; label: string; hint?: string; danger?: boolean }[];
};
type Request = {
  kind: 'confirm' | 'prompt' | 'choice' | 'choose';
  options: ConfirmOptions | PromptOptions | ChooseOptions;
  resolve: (value: string | boolean | null | ConfirmChoice) => void;
};

/** One dialog at a time; the module-level queue lets any component call these
 *  without wiring props or refs through the tree. */
let current: Request | null = null;
let notifyHost: ((request: Request | null) => void) | null = null;

function open(request: Request) {
  if (!notifyHost) return false;
  current?.resolve(false);
  current = request;
  notifyHost(request);
  return true;
}

export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  return new Promise(resolve => {
    if (!open({ kind: 'confirm', options, resolve: value => resolve(value === true) })) resolve(false);
  });
}

export function confirmDialogChoice(options: ConfirmOptions): Promise<ConfirmChoice> {
  return new Promise(resolve => {
    if (!open({ kind: 'choice', options, resolve: value =>
      resolve(value && typeof value === 'object' ? value : { confirmed: false, checked: false }) })) {
      resolve({ confirmed: false, checked: false });
    }
  });
}

export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise(resolve => {
    if (!open({ kind: 'prompt', options, resolve: value => resolve(typeof value === 'string' ? value : null) })) resolve(null);
  });
}

export function chooseDialog(options: ChooseOptions): Promise<string | null> {
  return new Promise(resolve => {
    if (!open({ kind: 'choose', options, resolve: value => resolve(typeof value === 'string' ? value : null) })) resolve(null);
  });
}

export function DialogHost() {
  const [request, setRequest] = useState<Request | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const valueRef = useRef('');
  const checkboxRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    notifyHost = setRequest;
    return () => { notifyHost = null; };
  }, []);

  const close = (value: string | boolean | null | ConfirmChoice) => {
    if (!request) return;
    const pending = request;
    current = null;
    setRequest(null);
    pending.resolve(value);
  };

  useEffect(() => {
    if (!request) return;
    const el = dialogRef.current;
    if (!el) return;
    valueRef.current = (request.options as PromptOptions).initialValue ?? '';
    if (checkboxRef.current) checkboxRef.current.checked = !!(request.options as ConfirmOptions).checkbox?.checked;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    if (!el.open) el.showModal();
    const preferred = el.querySelector<HTMLElement>('[data-autofocus]');
    preferred?.focus();
    return () => {
      document.body.style.overflow = previousOverflow;
      if (el.open) el.close();
    };
  }, [request]);

  if (!request) return null;
  const isPrompt = request.kind === 'prompt';
  const isChoice = request.kind === 'choice';
  const isChoose = request.kind === 'choose';
  const confirm = request.options as ConfirmOptions;
  const prompt = request.options as PromptOptions;
  const choose = request.options as ChooseOptions;
  const danger = !!confirm.danger;
  const confirmText = confirm.confirmText ?? (isPrompt ? '确定' : danger ? '删除' : '确定');
  const cancelText = (isChoose ? choose.cancelText : confirm.cancelText) ?? '取消';
  const message = isChoose ? choose.message : confirm.message;
  const title = isChoose ? choose.title : confirm.title;

  const submit = () => {
    if (isPrompt) {
      const value = valueRef.current.trim();
      if (!value) { dialogRef.current?.querySelector<HTMLInputElement>('.dialog-input')?.focus(); return; }
      close(value);
    } else if (isChoice) close({ confirmed: true, checked: !!checkboxRef.current?.checked });
    else close(true);
  };
  const cancel = () => close(isPrompt || isChoose ? null : isChoice ? { confirmed: false, checked: false } : false);

  return <dialog
    ref={dialogRef}
    className={`dialog-panel${danger ? ' is-danger' : ''}`}
    aria-labelledby="dialog-title"
    aria-describedby={message ? 'dialog-message' : undefined}
    onCancel={event => { event.preventDefault(); cancel(); }}
    onMouseDown={event => { if (event.target === dialogRef.current) cancel(); }}
  >
    <h2 id="dialog-title">{title}</h2>
    {message && <p id="dialog-message" className="dialog-message">{message}</p>}
    {confirm.checkbox && !isPrompt && !isChoose && <label className="dialog-check">
      <input ref={checkboxRef} type="checkbox" defaultChecked={confirm.checkbox.checked} />
      <span>{confirm.checkbox.label}</span>
    </label>}
    {!isChoose && isPrompt && <input
      className="dialog-input"
      type={prompt.inputType ?? 'text'}
      aria-label={prompt.title}
      placeholder={prompt.placeholder}
      defaultValue={prompt.initialValue ?? ''}
      autoComplete={prompt.inputType === 'password' ? 'current-password' : 'off'}
      onChange={event => { valueRef.current = event.target.value; }}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
    />}
    {isChoose && <div className="dialog-choices">
      {choose.options.map((option, index) => <button
        key={option.value}
        type="button"
        className={`dialog-choice${option.danger ? ' danger' : ''}`}
        aria-label={option.label}
        data-autofocus={index === 0 ? true : undefined}
        onClick={() => close(option.value)}
      >
        <strong>{option.label}</strong>
        {option.hint && <small>{option.hint}</small>}
      </button>)}
    </div>}
    <div className="dialog-actions">
      <button type="button" className="dialog-cancel" onClick={cancel}>{cancelText}</button>
      {!isChoose && <button type="button" className={`dialog-confirm${danger ? ' danger' : ''}`} data-autofocus onClick={submit}>{confirmText}</button>}
    </div>
  </dialog>;
}
