import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import type { UserInfo } from './types';
import * as api from './lib/api';
import { formatBytes, formatDate } from './lib/util';
import { confirmDialog, promptDialog } from './Dialog';
import { CustomSelect } from './CustomSelect';
import './admin.css';

const GB = 1024 ** 3;
const message = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试';

export function PasswordChange({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = new FormData(event.currentTarget);
    const current = String(form.get('current'));
    const next = String(form.get('next'));
    if (next === current) return setError('新密码不能与当前密码相同');
    if (next !== form.get('confirm')) return setError('两次输入的新密码不一致');
    setBusy(true);
    setError('');
    try {
      await api.changePassword(current, next);
      onDone();
    } catch (err) {
      setError(message(err));
      setBusy(false);
    }
  }

  return <main className="auth-shell password-change">
    <div className="auth-card">
      <div className="brand-mark">i<span>R</span></div>
      <h1>修改密码</h1>
      <p className="muted">首次使用初始密码登录时必须改密。修改后，所有设备都需要重新登录。</p>
      <form onSubmit={submit}>
        <label>当前密码<input type="password" name="current" autoComplete="current-password" required /></label>
        <label>新密码<input type="password" name="next" autoComplete="new-password" required minLength={8} placeholder="至少 8 位" /></label>
        <label>确认新密码<input type="password" name="confirm" autoComplete="new-password" required minLength={8} /></label>
        {error && <div className="error-text" role="alert">{error}</div>}
        <button className="primary wide" disabled={busy}>{busy ? '正在修改…' : '修改密码并重新登录'}</button>
      </form>
      <button className="link-button" disabled={busy} onClick={onCancel}>返回登录</button>
    </div>
  </main>;
}

// Ignore responses from a previous tab, refresh or React StrictMode mount.
function useResource<T>(load: () => Promise<T>, revision: number) {
  const [state, setState] = useState<{ data?: T; error?: string }>({});
  useEffect(() => {
    let active = true;
    setState({});
    void load().then(data => { if (active) setState({ data }); })
      .catch(err => { if (active) setState({ error: message(err) }); });
    return () => { active = false; };
  }, [load, revision]);
  return state;
}

function Loading({ error }: { error?: string }) {
  return error ? <p className="error-text" role="alert">{error}，请刷新重试。</p> : <p role="status">正在加载…</p>;
}

type DialogProps = {
  account: api.AdminUser | null;
  self: boolean;
  defaultQuota: number;
  close: () => void;
  saved: (notice: string) => void;
};

function AccountDialog({ account, self, defaultQuota, close, saved }: DialogProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [secret, setSecret] = useState<{ name: string; password: string }>();
  const [quota, setQuota] = useState(String(account ? account.quotaBytes / GB : defaultQuota));
  const [role, setRole] = useState(account?.isAdmin ?? false);
  const title = account ? `管理 ${account.username}` : '新建用户';

  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    return () => el.close();
  }, []);

  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError('');
    try { await action(); }
    catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const name = account?.username ?? String(form.get('username')).trim();
    const quotaGB = Number(quota);
    if (role && !account?.isAdmin && !await confirmDialog({
      title: '授予管理员', message: `授予 ${name} 管理所有用户和注册设置的权限？`,
      confirmText: '授予', danger: true,
    })) return;
    void run(async () => {
      if (!account) {
        const result = await api.adminCreateUser(name, String(form.get('password')), quotaGB, role);
        if (result.password) setSecret({ name, password: result.password });
        else saved(`已创建 ${name}`);
        return;
      }
      const patch: Parameters<typeof api.adminPatchUser>[1] = {};
      if (quotaGB * GB !== account.quotaBytes) patch.quotaGB = quotaGB;
      if (!self && role !== account.isAdmin) patch.isAdmin = role;
      if (Object.keys(patch).length === 0) return close();
      await api.adminPatchUser(account.id, patch);
      saved(`已更新 ${name}`);
    });
  }

  async function toggle(user: api.AdminUser) {
    if (!user.disabled && !await confirmDialog({
      title: '禁用用户', message: `禁用 ${user.username} 并退出其所有设备？已同步的数据会保留。`,
      confirmText: '禁用用户', danger: true,
    })) return;
    void run(async () => {
      await api.adminPatchUser(user.id, { disabled: !user.disabled });
      saved(`已${user.disabled ? '启用' : '禁用'} ${user.username}`);
    });
  }

  async function reset(user: api.AdminUser) {
    if (!await confirmDialog({
      title: '重置密码', message: `重置 ${user.username} 的密码并退出其所有设备？下次登录时必须修改密码。`,
      confirmText: '重置密码', danger: true,
    })) return;
    void run(async () => {
      const { password } = await api.adminResetPassword(user.id);
      setSecret({ name: user.username, password });
    });
  }

  async function remove(user: api.AdminUser) {
    const typed = await promptDialog({
      title: '删除用户',
      message: `将永久删除 ${user.username} 及其云端数据，无法恢复。请输入完整用户名确认。`,
      placeholder: '输入完整用户名',
      confirmText: '删除用户',
      danger: true,
    });
    if (typed === null) return;
    if (typed !== user.username) return setError('用户名不匹配，未删除用户');
    void run(async () => {
      await api.adminDeleteUser(user.id);
      saved(`已删除 ${user.username}`);
    });
  }

  return <dialog ref={dialog} aria-labelledby="account-title" onCancel={event => {
    event.preventDefault();
    if (!busy && !secret) close();
  }}>
    <h2 id="account-title">{secret ? `${secret.name} 的新密码` : title}</h2>
    {secret ? <>
      <p>密码仅显示一次，请妥善保存并通过安全方式交给用户。</p>
      <code className="admin-secret">{secret.password}</code>
      <button className="primary" onClick={() => saved(account ? '已重置密码' : `已创建 ${secret.name}`)}>我已保存</button>
    </> : <form onSubmit={submit}>
      <fieldset disabled={busy}>
        {!account ? <>
          <label>用户名<input name="username" required minLength={2} maxLength={32} autoComplete="off" /></label>
          <label>初始密码<input name="password" type="password" minLength={8} placeholder="至少 8 位，留空则自动生成" autoComplete="new-password" /></label>
        </> : <small>创建于 {formatDate(account.createdAt)} · 已用 {formatBytes(account.usedBytes)}</small>}
        <label>配额（GB）<input type="number" min={1} max={Math.floor(Number.MAX_SAFE_INTEGER / GB)} step={1} required
          value={quota} onChange={e => setQuota(e.target.value)} /></label>
        {account && Number(quota) * GB < account.usedBytes && <small className="error-text">已用空间超出新配额，将无法继续上传。</small>}
        {!self && <label>角色<CustomSelect label="角色" value={role ? 'admin' : 'reader'} options={[
          { value: 'reader', label: '读者' }, { value: 'admin', label: '管理员' },
        ]} onChange={value => setRole(value === 'admin')} /></label>}
        {error && <div role="alert" className="error-text">{error}</div>}
        <div className="admin-actions">
          <button className="primary" type="submit">{busy ? '处理中…' : account ? '保存修改' : '创建用户'}</button>
          <button type="button" onClick={close}>取消</button>
        </div>
        {account && !self && <div className="admin-actions admin-sensitive">
          <button type="button" onClick={() => toggle(account)}>{account.disabled ? '启用用户' : '禁用用户'}</button>
          <button type="button" onClick={() => reset(account)}>重置密码</button>
          <button type="button" className="admin-danger" onClick={() => remove(account)}>删除用户</button>
        </div>}
      </fieldset>
    </form>}
  </dialog>;
}

async function loadDirectory() {
  const [{ users }, settings] = await Promise.all([api.adminUsers(), api.adminSettings()]);
  return { users, settings };
}

function Directory({ user, revision, refresh }: { user: UserInfo; revision: number; refresh: () => void }) {
  const { data, error } = useResource(loadDirectory, revision);
  const [query, setQuery] = useState('');
  const [editing, setEditing] = useState<api.AdminUser | null | undefined>();
  const [switching, setSwitching] = useState(false);
  const [failure, setFailure] = useState('');
  const [notice, setNotice] = useState('');
  if (!data) return <Loading error={error} />;
  const { users, settings } = data;
  const results = users.filter(u => u.username.toLowerCase().includes(query.trim().toLowerCase()));

  async function toggleRegistration() {
    setSwitching(true);
    setFailure('');
    setNotice('');
    try {
      await api.adminSetSettings({ allowRegister: !settings.allowRegister });
      refresh();
    } catch (err) { setFailure(message(err)); }
    finally { setSwitching(false); }
  }

  return <>
    <div className="admin-line admin-policy">
      <div><strong>自助注册</strong><small>新用户默认配额 {settings.defaultQuotaGB} GB。关闭注册后，管理员仍可新建用户。</small></div>
      <button role="switch" aria-label="自助注册" aria-checked={settings.allowRegister} disabled={switching} onClick={toggleRegistration}>
        {settings.allowRegister ? '已开启' : '已关闭'}
      </button>
    </div>
    {failure && <p role="alert" className="error-text">{failure}</p>}
    <div className="admin-line admin-tools">
      <h2>用户列表 <small>{results.length} / {users.length}</small></h2>
      <input type="search" placeholder="搜索用户名" aria-label="搜索用户名" value={query} onChange={e => setQuery(e.target.value)} />
      <button className="primary" onClick={() => setEditing(null)}>新建用户</button>
    </div>
    {notice && <p role="status">{notice}</p>}
    {!results.length && <p>没有匹配的用户。</p>}
    <ul className="admin-list">
      {results.map(u => <li key={u.id} className="admin-account">
        <div><strong>{u.username}</strong>{u.id === user.id && '（我）'}
          <small>{u.isAdmin ? '管理员' : '读者'} · {u.disabled ? <b className="admin-danger">已禁用</b> : '正常'}{u.mustChangePassword && ' · 待改密'}</small>
        </div>
        <div className="admin-usage">{formatBytes(u.usedBytes)} / {u.quotaBytes / GB} GB
          <progress aria-label={`${u.username} 配额用量`} max={u.quotaBytes || 1} value={u.usedBytes} />
        </div>
        <div>{u.bookCount} 本书 · {u.deviceCount} 台设备<small>{u.lastSeenAt ? `最近活跃 ${formatDate(u.lastSeenAt)}` : '尚未登录'}</small></div>
        <button aria-label={`管理 ${u.username}`} onClick={() => setEditing(u)}>管理</button>
      </li>)}
    </ul>
    {editing !== undefined && <AccountDialog account={editing} self={editing?.id === user.id} defaultQuota={settings.defaultQuotaGB}
      close={() => setEditing(undefined)} saved={text => {
        if (!editing) setQuery('');
        setEditing(undefined);
        setNotice(text);
        refresh();
      }} />}
  </>;
}

function Devices({ revision }: { revision: number }) {
  const { data, error } = useResource(api.adminDevices, revision);
  if (!data) return <Loading error={error} />;
  return <><h2>最近活跃的设备 <small>最多 500 台</small></h2>
    {!data.devices.length && <p>暂无设备。</p>}
    <ul className="admin-list">{data.devices.map(d => <li key={`${d.userId}:${d.deviceId}`} className="admin-line">
      <div><strong>{d.username}</strong><small>{d.name || d.deviceId} · {d.platform || '未知平台'}</small></div>
      <time>{formatDate(d.lastSeenAt)}</time>
    </li>)}</ul></>;
}

function Audit({ revision }: { revision: number }) {
  const { data, error } = useResource(api.adminAudit, revision);
  if (!data) return <Loading error={error} />;
  return <><h2>审计日志 <small>最近 100 条</small></h2>
    {!data.entries.length && <p>暂无记录。</p>}
    <ul className="admin-list">{data.entries.map(entry => <li key={entry.id} className="admin-line">
      <div><strong>{entry.username}</strong> · {entry.action}<small>{entry.detail}</small></div>
      <time>{formatDate(entry.at)}</time>
    </li>)}</ul></>;
}

async function loadStorage() {
  const [config, stats] = await Promise.all([api.adminStorage(), api.adminStats()]);
  return { config, stats };
}

function Storage({ revision }: { revision: number }) {
  const { data, error } = useResource(loadStorage, revision);
  const [testing, setTesting] = useState(false);
  const [result, setResult] = useState('');
  async function test() {
    setTesting(true);
    setResult('');
    try {
      const res = await api.adminStorageTest();
      setResult(res.ok ? '存储检查通过' : res.error || '存储检查失败');
    } catch (err) { setResult(message(err)); }
    finally { setTesting(false); }
  }
  if (!data) return <Loading error={error} />;
  const { config, stats } = data;
  return <>
    <div className="admin-line"><h2>存储后端</h2><button onClick={test} disabled={testing}>{testing ? '检查中…' : '检查存储'}</button></div>
    {result && <p role="status">{result}</p>}
    <ul className="admin-list">
      <li className="admin-line"><strong>当前后端</strong>{String(config.backend)} · {String(config.blobMode)}</li>
      <li className="admin-line"><strong>文件占用</strong>{formatBytes(stats.storageUsed)} · {stats.blobs} 个文件</li>
      <li className="admin-line"><strong>近 14 天上传</strong>{stats.uploads14d.reduce((sum, d) => sum + d.uploads, 0)} 次</li>
      <li className="admin-line"><strong>同步数据</strong>{stats.items} 条 · 含 {stats.annotations} 条标注</li>
    </ul>
  </>;
}

const tabs = ['用户管理', '设备', '存储', '审计日志'] as const;

export function Admin({ user }: { user: UserInfo }) {
  const [tab, setTab] = useState<typeof tabs[number]>('用户管理');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  if (!user.isAdmin || user.mustChangePassword) return <p role="alert">请先使用管理员账户登录并修改初始密码。</p>;
  return <section className="page-content admin-console">
    <div className="page-heading"><h1>管理控制台</h1><button onClick={refresh}>刷新</button></div>
    <div className="admin-tabs" role="group" aria-label="管理分类">
      {tabs.map(t => <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{t}</button>)}
    </div>
    {tab === '用户管理' && <Directory user={user} revision={revision} refresh={refresh} />}
    {tab === '设备' && <Devices revision={revision} />}
    {tab === '存储' && <Storage key={revision} revision={revision} />}
    {tab === '审计日志' && <Audit revision={revision} />}
  </section>;
}
