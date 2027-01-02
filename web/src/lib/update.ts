import { useSyncExternalStore } from 'react';

export const APP_VERSION = __APP_VERSION__;

export interface UpdateState {
  supported: boolean;
  available: boolean;
  checking: boolean;
  activating: boolean;
  error: string;
  lastChecked: number | null;
}

const supported = import.meta.env.PROD && typeof navigator !== 'undefined' && 'serviceWorker' in navigator;
let state: UpdateState = {
  supported, available: false, checking: false, activating: false, error: '', lastChecked: null,
};
const listeners = new Set<() => void>();
let registration: ServiceWorkerRegistration | null = null;
let registrationPromise: Promise<ServiceWorkerRegistration | null> | null = null;
let checkInFlight: Promise<UpdateState> | null = null;
let hadController = supported && !!navigator.serviceWorker.controller;
let watcherInstalled = false;

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => reject(new Error(message)), ms);
    promise.then(
      value => { window.clearTimeout(timer); resolve(value); },
      error => { window.clearTimeout(timer); reject(error); },
    );
  });
}

function emit() {
  for (const listener of listeners) listener();
}

function setState(patch: Partial<UpdateState>) {
  state = { ...state, ...patch };
  emit();
}

export function getUpdateState() { return state; }

export function subscribeUpdate(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useUpdateState() {
  return useSyncExternalStore(subscribeUpdate, getUpdateState, getUpdateState);
}

function markAvailable() {
  if (!supported || !navigator.serviceWorker.controller) return;
  setState({ available: true, checking: false, error: '' });
}

function trackWorker(worker: ServiceWorker | null) {
  if (!worker) return;
  const inspect = () => {
    if (worker.state === 'installed' && navigator.serviceWorker.controller) markAvailable();
  };
  worker.addEventListener('statechange', inspect);
  inspect();
}

function attachRegistration(reg: ServiceWorkerRegistration) {
  if (registration) return;
  registration = reg;
  if (reg.waiting && navigator.serviceWorker.controller) markAvailable();
  if (reg.installing) trackWorker(reg.installing);
  reg.addEventListener('updatefound', () => trackWorker(reg.installing));
}

function installWatcher() {
  if (watcherInstalled || !supported) return;
  watcherInstalled = true;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (hadController && !state.available && !state.activating) markAvailable();
    hadController = true;
  });
  let lastAutoCheck = 0;
  const autoCheck = () => {
    if (document.visibilityState === 'hidden' || !navigator.onLine) return;
    if (state.available || state.activating) return;
    const now = Date.now();
    if (now - lastAutoCheck < 5 * 60 * 1000) return;
    lastAutoCheck = now;
    void checkForUpdate(true);
  };
  document.addEventListener('visibilitychange', autoCheck);
  window.addEventListener('focus', autoCheck);
  window.addEventListener('online', autoCheck);
  window.setInterval(autoCheck, 30 * 60 * 1000);
  window.setTimeout(autoCheck, 1500);
}

export function registerUpdateWorker() {
  if (!supported || registrationPromise) return;
  registrationPromise = withTimeout(
    navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' }),
    10000,
    '更新服务注册超时',
  ).then(reg => {
    attachRegistration(reg);
    installWatcher();
    return reg;
  }).catch(error => {
    console.warn('离线缓存不可用', error);
    setState({ error: '无法连接更新服务，请稍后再试' });
    registrationPromise = null;
    return null;
  });
}

async function getRegistration() {
  if (registration) return registration;
  if (!supported) return null;
  if (!registrationPromise) registerUpdateWorker();
  if (registrationPromise) return registrationPromise;
  return null;
}

export async function checkForUpdate(silent = false): Promise<UpdateState> {
  if (!supported) {
    if (!silent) setState({ error: '当前环境不支持自动检查更新' });
    return state;
  }
  if (!navigator.onLine) {
    if (!silent) setState({ checking: false, error: '当前离线，无法检查更新' });
    return state;
  }
  if (checkInFlight) {
    if (!silent) setState({ checking: true, error: '' });
    return checkInFlight;
  }
  setState({ checking: true, error: '' });
  checkInFlight = (async () => {
    try {
      const reg = await withTimeout(getRegistration(), 10000, '更新服务不可用');
      if (!reg) throw new Error('registration unavailable');
      attachRegistration(reg);
      await withTimeout(reg.update(), 8000, '检查更新超时');
      if (reg.installing) trackWorker(reg.installing);
      const available = !!reg.waiting && !!navigator.serviceWorker.controller;
      setState({ checking: false, available, lastChecked: Date.now(), error: '' });
    } catch {
      setState({
        checking: false,
        lastChecked: Date.now(),
        error: silent ? state.error : '检查更新失败，请检查网络后重试',
      });
    } finally {
      checkInFlight = null;
    }
    return state;
  })();
  return checkInFlight;
}

export async function applyUpdate() {
  if (state.activating) return;
  setState({ activating: true, error: '' });
  try {
    const reg = await getRegistration();
    const waiting = reg?.waiting;
    if (waiting) {
      await new Promise<void>(resolve => {
        let settled = false;
        const finish = () => {
          if (settled) return;
          settled = true;
          window.clearTimeout(timer);
          navigator.serviceWorker.removeEventListener('controllerchange', finish);
          resolve();
        };
        const timer = window.setTimeout(finish, 4000);
        navigator.serviceWorker.addEventListener('controllerchange', finish);
        waiting.postMessage('SKIP_WAITING');
      });
    }
  } catch {
    /* Reloading is still the best recovery if activation is unavailable. */
  }
  window.location.reload();
}
