import { useEffect, useRef, useState } from 'react';
import './dialog.css';

type ConfirmOptions = {
  title: string;
  message?: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
};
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
type Request = {
  kind: 'confirm' | 'prompt';
  options: ConfirmOptions | PromptOptions;
  resolve: (value: string | boolean | null) => void;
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

export function promptDialog(options: PromptOptions): Promise<string | null> {
  return new Promise(resolve => {
    if (!open({ kind: 'prompt', options, resolve: value => resolve(typeof value === 'string' ? value : null) })) resolve(null);
  });
}

export function DialogHost() {
  const [request, setRequest] = useState<Request | null>(null);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const valueRef = useRef('');

  useEffect(() => {
    notifyHost = setRequest;
    return () => { notifyHost = null; };
  }, []);

  const close = (value: string | boolean | null) => {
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
  const confirm = request.options as ConfirmOptions;
  const prompt = request.options as PromptOptions;
  const danger = !!confirm.danger;
  const confirmText = confirm.confirmText ?? (isPrompt ? '确定' : danger ? '删除' : '确定');
  const cancelText = confirm.cancelText ?? '取消';
  const message = confirm.message;

  const submit = () => {
    if (isPrompt) {
      const value = valueRef.current.trim();
      if (!value) { dialogRef.current?.querySelector<HTMLInputElement>('.dialog-input')?.focus(); return; }
      close(value);
    } else close(true);
  };

  return <dialog
    ref={dialogRef}
    className={`dialog-panel${danger ? ' is-danger' : ''}`}
    aria-labelledby="dialog-title"
    aria-describedby={message ? 'dialog-message' : undefined}
    onCancel={event => { event.preventDefault(); close(isPrompt ? null : false); }}
    onMouseDown={event => { if (event.target === dialogRef.current) close(isPrompt ? null : false); }}
  >
    <h2 id="dialog-title">{confirm.title}</h2>
    {message && <p id="dialog-message" className="dialog-message">{message}</p>}
    {isPrompt && <input
      className="dialog-input"
      type={prompt.inputType ?? 'text'}
      aria-label={prompt.title}
      placeholder={prompt.placeholder}
      defaultValue={prompt.initialValue ?? ''}
      autoComplete={prompt.inputType === 'password' ? 'current-password' : 'off'}
      onChange={event => { valueRef.current = event.target.value; }}
      onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); submit(); } }}
    />}
    <div className="dialog-actions">
      <button type="button" className="dialog-cancel" onClick={() => close(isPrompt ? null : false)}>{cancelText}</button>
      <button type="button" className={`dialog-confirm${danger ? ' danger' : ''}`} data-autofocus onClick={submit}>{confirmText}</button>
    </div>
  </dialog>;
}
