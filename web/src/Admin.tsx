import { useCallback, useEffect, useRef, useState } from 'react';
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
  return <section className="admin-card admin-loading">
    {error ? <p className="error-text" role="alert">{error}，请刷新重试。</p> : <p role="status">正在加载…</p>}
  </section>;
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
    <section className="admin-policy">
      <div><strong>自助注册</strong><small>新用户默认配额 {settings.defaultQuotaGB} GB。关闭注册后，管理员仍可新建用户。</small></div>
      <button role="switch" aria-label="自助注册" aria-checked={settings.allowRegister} disabled={switching} onClick={toggleRegistration}>
        {settings.allowRegister ? '已开启' : '已关闭'}
      </button>
    </section>
    {failure && <p role="alert" className="admin-notice admin-notice-error">{failure}</p>}
    <section className="admin-card">
      <div className="admin-card-head admin-tools">
        <h2>用户列表 <small>{results.length} / {users.length}</small></h2>
        <input type="search" placeholder="搜索用户名" aria-label="搜索用户名" value={query} onChange={e => setQuery(e.target.value)} />
        <button className="primary" onClick={() => setEditing(null)}>新建用户</button>
      </div>
      {notice && <p role="status" className="admin-notice">{notice}</p>}
      {!results.length ? <p className="admin-empty">没有匹配的用户。</p> : <ul className="admin-list">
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
      </ul>}
    </section>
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
  return <section className="admin-card">
    <div className="admin-card-head">
      <div className="admin-card-title"><h2>最近活跃的设备</h2><small>最多返回 500 台设备</small></div>
    </div>
    {!data.devices.length ? <p className="admin-empty">暂无设备。</p> : <ul className="admin-list">{data.devices.map(d => <li key={`${d.userId}:${d.deviceId}`} className="admin-line admin-device">
      <div><strong>{d.username}</strong><small>{d.name || d.deviceId} · {d.platform || '未知平台'}</small></div>
      <time>{formatDate(d.lastSeenAt)}</time>
    </li>)}</ul>}
  </section>;
}

function Audit({ revision }: { revision: number }) {
  const { data, error } = useResource(api.adminAudit, revision);
  if (!data) return <Loading error={error} />;
  return <section className="admin-card">
    <div className="admin-card-head">
      <div className="admin-card-title"><h2>审计日志</h2><small>最近 100 条操作记录</small></div>
    </div>
    {!data.entries.length ? <p className="admin-empty">暂无记录。</p> : <ul className="admin-list">{data.entries.map(entry => <li key={entry.id} className="admin-line admin-audit-entry">
      <div><strong>{entry.username}</strong> · {entry.action}<small>{entry.detail}</small></div>
      <time>{formatDate(entry.at)}</time>
    </li>)}</ul>}
  </section>;
}

async function loadStorage() {
  const [config, stats, backends, jobs, backupList, oldCopies] = await Promise.all([
    api.adminStorage(), api.adminStats(), api.adminStorageBackends(), api.adminStorageJobs(), api.adminBackups(), api.adminOldBackendCopies(),
  ]);
  return { config, stats, backends: backends.backends, activeId: backends.activeId, jobs: jobs.jobs, backups: backupList.backups, busy: jobs.busy, restoring: backupList.restoring, oldCopies };
}

type BackendForm = {
  id?: string; kind: 'local' | 'webdav' | 's3'; name: string;
  localDir: string;
  webdavUrl: string; webdavUser: string; webdavPass: string; webdavPrefix: string;
  s3Endpoint: string; s3Bucket: string; s3AccessKey: string; s3SecretKey: string; s3Region: string; s3UseSSL: boolean;
  accessMode: 'proxy' | 'direct'; presignEnabled: boolean;
};
const emptyBackendForm = (): BackendForm => ({
  kind: 'webdav', name: '', localDir: '', webdavUrl: '', webdavUser: '', webdavPass: '', webdavPrefix: 'iread',
  s3Endpoint: '', s3Bucket: '', s3AccessKey: '', s3SecretKey: '', s3Region: 'us-east-1', s3UseSSL: true,
  accessMode: 'proxy', presignEnabled: false,
});

function backendSummary(backend: api.StorageBackend): string {
  if (backend.kind === 'local') return `服务器本地磁盘 · ${backend.config.localDirEffective || backend.config.localDir || '跟随用户数据目录'}`;
  if (backend.kind === 'webdav') return `${backend.config.webdavUrl || '未设置 URL'} · ${backend.config.webdavPrefix || '无前缀'}`;
  return `${backend.config.s3Endpoint || '未设置 endpoint'} · ${backend.config.s3Bucket || '未设置 bucket'}`;
}

function AutoBackupPanel({ backends }: { backends: api.StorageBackend[] }) {
  const [policy, setPolicy] = useState<api.BackupPolicy | null>(null);
  const [preview, setPreview] = useState<string[]>([]);
  const [offsite, setOffsite] = useState<api.BackupInfo[]>([]);
  const [offsiteConfigured, setOffsiteConfigured] = useState(false);
  const [maxGB, setMaxGB] = useState('0');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    try {
      const [policyData, offsiteData] = await Promise.all([
        api.adminBackupPolicy(),
        api.adminOffsiteBackups().catch(() => ({ configured: false, backups: [] as api.BackupInfo[] })),
      ]);
      setPolicy(policyData.policy);
      setPreview(policyData.retentionPreview);
      setMaxGB(String(policyData.policy.maxBytes > 0 ? +(policyData.policy.maxBytes / GB).toFixed(2) : 0));
      setOffsite(offsiteData.backups);
      setOffsiteConfigured(offsiteData.configured);
      setError('');
    } catch (err) { setError(message(err)); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  async function save() {
    if (!policy || busy) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const next = await api.adminSaveBackupPolicy({ ...policy, maxBytes: Math.max(0, Math.round(Number(maxGB) * GB)) });
      setPolicy(next.policy);
      setNotice('自动备份策略已保存');
      await load();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  }

  async function download(filename: string) {
    try {
      const blob = await api.adminDownloadOffsiteBackup(filename);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setError(message(err)); }
  }

  async function restore(filename: string) {
    if (!await confirmDialog({
      title: '从异地副本恢复',
      message: `将从异地副本 ${filename} 恢复整个实例。恢复期间所有用户操作会暂停，账号库和用户目录会被替换，完成后需要重新登录。`,
      confirmText: '开始恢复', danger: true,
    })) return;
    setBusy(true); setError(''); setNotice('正在恢复，请保持页面打开…');
    try {
      await api.adminRestoreOffsiteBackup(filename);
      setNotice('恢复完成，正在重新载入…');
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err) { setError(message(err)); setBusy(false); }
  }

  if (!policy) return <section className="admin-card admin-auto-backup">
    <div className="admin-card-head"><div className="admin-card-title"><h2>自动备份</h2><small>定时备份与异地副本</small></div></div>
    {error ? <p className="error-text" role="alert">{error}</p> : <p className="admin-empty">正在读取备份策略…</p>}
  </section>;
  const weekly = policy.frequency === 'weekly';
  return <section className="admin-card admin-auto-backup">
    <div className="admin-card-head">
      <div className="admin-card-title"><h2>自动备份</h2><small>定时生成实例快照，并可复制到异地存储。</small></div>
      <span className={`admin-badge${policy.enabled ? '' : ' admin-badge-muted'}`}>{policy.enabled ? '已开启' : '默认关闭'}</span>
    </div>
    <p className="admin-card-note">定时备份使用现有实例 v1 快照；备份期间上传、删除和同步写入会暂停。保留策略只清理自动生成的备份，手工备份不会被自动删除。</p>
    {error && <p className="error-text" role="alert">{error}</p>}
    {notice && <p role="status" className="admin-notice">{notice}</p>}
    <div className="admin-storage-form">
      <fieldset disabled={busy}>
        <label className="admin-check"><input type="checkbox" checked={policy.enabled} onChange={event => setPolicy({ ...policy, enabled: event.target.checked })} /> 启用定时备份</label>
        <div className="admin-actions admin-backup-fields">
          <label>频率<select aria-label="备份频率" value={policy.frequency} onChange={event => setPolicy({ ...policy, frequency: event.target.value as 'daily' | 'weekly' })}><option value="daily">每天</option><option value="weekly">每周</option></select></label>
          <label>时间<input aria-label="备份时间" type="time" value={policy.time} onChange={event => setPolicy({ ...policy, time: event.target.value })} /></label>
          {weekly && <label>星期<select aria-label="备份星期" value={policy.weekday} onChange={event => setPolicy({ ...policy, weekday: Number(event.target.value) })}>{['周一','周二','周三','周四','周五','周六','周日'].map((label, index) => <option key={label} value={index + 1}>{label}</option>)}</select></label>}
          <label>时区<input aria-label="备份时区" value={policy.timezone} onChange={event => setPolicy({ ...policy, timezone: event.target.value })} placeholder="Asia/Shanghai" /></label>
        </div>
        <div className="admin-actions admin-backup-fields">
          <label>保留数量<input aria-label="保留数量" type="number" min="0" value={policy.retainCount} onChange={event => setPolicy({ ...policy, retainCount: Number(event.target.value) })} /></label>
          <label>保留天数<input aria-label="保留天数" type="number" min="0" value={policy.retainDays} onChange={event => setPolicy({ ...policy, retainDays: Number(event.target.value) })} /></label>
          <label>总大小（GB）<input aria-label="保留总大小" type="number" min="0" step="0.1" value={maxGB} onChange={event => setMaxGB(event.target.value)} /></label>
        </div>
        <div className="admin-actions admin-backup-fields">
          <label>异地存储后端<select aria-label="异地存储后端" value={policy.offsiteBackendId} onChange={event => setPolicy({ ...policy, offsiteBackendId: event.target.value })}>
            <option value="">不使用异地副本</option>
            {backends.map(backend => <option key={backend.id} value={backend.id}>{backend.name} · {backend.kind.toUpperCase()}</option>)}
          </select></label>
          <label>异地前缀<input aria-label="异地前缀" value={policy.offsitePrefix} onChange={event => setPolicy({ ...policy, offsitePrefix: event.target.value })} placeholder="留空使用 iread-backups" /></label>
          <label className="admin-check"><input type="checkbox" checked={policy.verifyAfterCopy} onChange={event => setPolicy({ ...policy, verifyAfterCopy: event.target.checked })} /> 复制后校验</label>
        </div>
        <div className="admin-actions"><button type="button" className="primary" disabled={busy} onClick={() => void save()}>{busy ? '保存中…' : '保存自动备份策略'}</button></div>
      </fieldset>
    </div>
    <div className="admin-metrics admin-policy-status">
      <div className="admin-metric"><span>下次运行</span><strong>{policy.nextRunAt ? formatDate(policy.nextRunAt) : '—'}</strong></div>
      <div className="admin-metric"><span>上次成功</span><strong>{policy.lastSuccessAt ? formatDate(policy.lastSuccessAt) : '—'}</strong></div>
    </div>
    {policy.lastError && <p className="admin-notice admin-notice-error" role="alert">最近错误：{policy.lastError}</p>}
    {preview.length > 0 && <details className="admin-retention-preview"><summary>保留预览（将删除 {preview.length} 个自动备份）</summary><ul>{preview.map(name => <li key={name}>{name}</li>)}</ul></details>}
    <div className="admin-offsite">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>异地副本</h2><small>列出、下载或从已复制的实例备份恢复。</small></div>
        <button type="button" disabled={busy} onClick={() => void load()}>刷新</button>
      </div>
      {!policy.offsiteBackendId ? <p className="admin-empty">未配置异地副本。选择上方存储后端并保存后可查看。</p>
        : !offsiteConfigured ? <p className="admin-empty">尚未配置异地副本。</p>
        : offsite.length === 0 ? <p className="admin-empty">还没有异地副本。</p>
        : <ul className="admin-list">
          {offsite.map(backup => <li key={backup.filename}>
            <div className="admin-line"><strong>{backup.filename}</strong><span>{formatBytes(backup.size)}</span></div>
            <small>{formatDate(backup.createdAt)}</small>
            <div className="admin-actions">
              <button type="button" onClick={() => void download(backup.filename)} disabled={busy}>下载</button>
              <button type="button" onClick={() => void restore(backup.filename)} disabled={busy}>恢复</button>
            </div>
          </li>)}
        </ul>}
    </div>
  </section>;
}

function Storage({ revision }: { revision: number }) {
  const [data, setData] = useState<Awaited<ReturnType<typeof loadStorage>> | null>(null);
  const [error, setError] = useState('');
  const [testing, setTesting] = useState('');
  const [result, setResult] = useState('');
  const [form, setForm] = useState<BackendForm | null>(null);
  const [formBusy, setFormBusy] = useState(false);
  const [formError, setFormError] = useState('');
  const [backupBusy, setBackupBusy] = useState(false);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [checking, setChecking] = useState(false);
  const [integrity, setIntegrity] = useState<api.StorageIntegrityReport | null>(null);
  const [usersRootTarget, setUsersRootTarget] = useState('');
  const [usersRootBusy, setUsersRootBusy] = useState(false);

  const reload = useCallback(async (quiet = false) => {
    try {
      const next = await loadStorage();
      setData(next);
      setError('');
    } catch (err) {
      if (!quiet) setError(message(err));
    }
  }, []);

  useEffect(() => { void reload(); }, [revision, reload]);
  useEffect(() => {
    if (!data?.jobs.some(job => job.state === 'running')) return;
    const timer = window.setInterval(() => { void reload(true); }, 1500);
    return () => window.clearInterval(timer);
  }, [data?.jobs, reload]);

  async function testActive() {
    setTesting('active');
    setResult('');
    try {
      const res = await api.adminStorageTest();
      setResult(res.ok ? '存储检查通过' : res.error || '存储检查失败');
    } catch (err) { setResult(message(err)); }
    finally { setTesting(''); }
  }

  async function testBackend(id: string) {
    setTesting(id);
    setResult('');
    try {
      const res = await api.adminTestStorageBackend(id);
      setResult(res.ok ? '存储检查通过' : res.error || '存储检查失败');
    } catch (err) { setResult(message(err)); }
    finally { setTesting(''); }
  }

  function editBackend(backend: api.StorageBackend) {
    setFormError('');
    setForm({
      id: backend.id, kind: backend.kind, name: backend.name,
      localDir: String(backend.config.localDir || ''),
      webdavUrl: String(backend.config.webdavUrl || ''), webdavUser: String(backend.config.webdavUser || ''),
      webdavPass: '', webdavPrefix: String(backend.config.webdavPrefix || ''),
      s3Endpoint: String(backend.config.s3Endpoint || ''), s3Bucket: String(backend.config.s3Bucket || ''),
      s3AccessKey: String(backend.config.s3AccessKey || ''), s3SecretKey: '', s3Region: String(backend.config.s3Region || 'us-east-1'),
      s3UseSSL: backend.config.s3UseSSL !== false,
      accessMode: backend.accessMode === 'direct' ? 'direct' : 'proxy', presignEnabled: !!backend.presignEnabled,
    });
  }

  async function saveBackend() {
    if (!form || formBusy) return;
    if (!form.name.trim()) { setFormError('请填写后端名称'); return; }
    setFormBusy(true);
    setFormError('');
    try {
      const config: Record<string, unknown> = {};
      if (form.kind === 'local') {
        config.localDir = form.localDir.trim();
      } else if (form.kind === 'webdav') {
        config.webdavUrl = form.webdavUrl.trim();
        config.webdavUser = form.webdavUser.trim();
        config.webdavPrefix = form.webdavPrefix.trim();
        if (form.webdavPass) config.webdavPass = form.webdavPass;
      } else if (form.kind === 's3') {
        config.s3Endpoint = form.s3Endpoint.trim();
        config.s3Bucket = form.s3Bucket.trim();
        config.s3AccessKey = form.s3AccessKey.trim();
        config.s3Region = form.s3Region.trim() || 'us-east-1';
        config.s3UseSSL = form.s3UseSSL;
        if (form.s3SecretKey) config.s3SecretKey = form.s3SecretKey;
      }
      const payload = { kind: form.kind, name: form.name.trim(), config, accessMode: form.kind === 's3' ? form.accessMode : 'proxy', presignEnabled: form.kind === 's3' && form.presignEnabled };
      if (form.id) await api.adminUpdateStorageBackend(form.id, payload);
      else await api.adminCreateStorageBackend(payload);
      setForm(null);
      setResult('存储后端已保存');
      await reload();
    } catch (err) { setFormError(message(err)); }
    finally { setFormBusy(false); }
  }

  async function removeBackend(backend: api.StorageBackend) {
    if (!await confirmDialog({
      title: '删除存储后端',
      message: `删除「${backend.name}」的配置？不会删除任何文件；但已有文件使用该后端时服务器会拒绝。`,
      confirmText: '删除', danger: true,
    })) return;
    try { await api.adminDeleteStorageBackend(backend.id); setResult('存储后端已删除'); await reload(); }
    catch (err) { setResult(message(err)); }
  }

  async function migrate(backend: api.StorageBackend) {
    if (!await confirmDialog({
      title: '迁移存储后端',
      message: `把全部书籍和字体文件迁移到「${backend.name}」？\n\n迁移期间可以阅读、下载，但不能上传或删除文件；完成后才切换当前后端，旧后端数据保留。`,
      confirmText: '开始迁移', danger: true,
    })) return;
    try {
      const res = await api.adminStartStorageJob('migrate_backend', backend.id);
      setResult(`已开始迁移任务 ${res.job.id}`);
      await reload();
    } catch (err) { setResult(message(err)); }
  }

  async function jobAction(id: string, action: 'pause' | 'resume' | 'cancel') {
    try { await api.adminStorageJobAction(id, action); await reload(); }
    catch (err) { setResult(message(err)); }
  }

  async function checkIntegrity() {
    setChecking(true);
    setResult('');
    try { setIntegrity(await api.adminStorageIntegrity()); }
    catch (err) { setResult(message(err)); }
    finally { setChecking(false); }
  }

  async function cleanupOldBackend(sourceBackendId: string, name: string) {
    if (!await confirmDialog({
      title: '清理旧后端副本', message: `将按迁移账本删除「${name}」上已过宽限期、当前仍有有效副本的旧对象。不会扫描未知文件，也不能撤销。`,
      confirmText: '开始清理', danger: true,
    })) return;
    try {
      const res = await api.adminCleanupOldBackend(sourceBackendId);
      setResult(`已开始旧后端清理 ${res.job.id}`);
      await reload();
    } catch (err) { setResult(message(err)); }
  }

  async function migrateUsersRoot() {
    const target = usersRootTarget.trim();
    if (!target || usersRootBusy) return;
    if (!await confirmDialog({
      title: '迁移用户数据目录',
      message: `将把全部用户数据文件和账号数据复制到：\n${target}\n\n复制校验完成后会切换用户数据目录，旧目录保留供回退。目标目录必须为空。`,
      confirmText: '开始迁移', danger: true,
    })) return;
    setUsersRootBusy(true);
    setResult('');
    try {
      const res = await api.adminSetUsersRoot(target);
      setResult(res.unchanged ? '用户数据目录未变化' : '用户数据目录迁移任务已开始');
      setUsersRootTarget('');
      await reload();
    } catch (err) { setResult(message(err)); }
    finally { setUsersRootBusy(false); }
  }

  async function clearServerCache() {
    if (!await confirmDialog({ title: '清理服务器缓存', message: '删除所有远端书籍/字体下载缓存？不会删除存储后端中的数据；后续下载会重新缓存。', confirmText: '清理缓存' })) return;
    try {
      const res = await api.adminClearStorageCache();
      setResult(`已清理 ${formatBytes(res.clearedBytes)} 服务器缓存`);
      await reload();
    } catch (err) { setResult(message(err)); }
  }

  async function startBackup() {
    if (!await confirmDialog({
      title: '创建在线备份',
      message: '把账号库、全部用户文件和所有存储后端中的书籍/字体正文打包到服务器备份目录。\n\n备份期间服务可阅读、下载，但上传、删除和同步写入会暂停。',
      confirmText: '开始备份',
    })) return;
    setBackupBusy(true);
    setResult('');
    try {
      const res = await api.adminStartBackup();
      setResult(`已开始在线备份 ${res.job.id}`);
      await reload();
    } catch (err) { setResult(message(err)); }
    finally { setBackupBusy(false); }
  }

  async function uploadBackup(file: File) {
    setBackupBusy(true);
    setResult('正在上传备份…');
    try {
      const res = await api.adminUploadBackup(file);
      setResult(`备份已上传：${res.filename}`);
      await reload();
    } catch (err) { setResult(message(err)); }
    finally { setBackupBusy(false); }
  }

  async function downloadBackup(filename: string) {
    try {
      const blob = await api.adminDownloadBackup(filename);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) { setResult(message(err)); }
  }

  async function deleteBackup(filename: string) {
    if (!await confirmDialog({ title: '删除备份', message: `删除服务器备份 ${filename}？`, confirmText: '删除', danger: true })) return;
    try { await api.adminDeleteBackup(filename); setResult('备份已删除'); await reload(); }
    catch (err) { setResult(message(err)); }
  }

  async function restoreBackup(filename: string) {
    if (!await confirmDialog({
      title: '从在线备份恢复',
      message: `将用 ${filename} 恢复整个实例。恢复期间所有用户操作会暂停，账号库和用户目录会被替换；当前存储后端配置保留，恢复前的账号库会另存一份，旧用户目录不会立即删除。\n\n恢复完成后需要重新登录，其他设备会触发全量重新同步。`,
      confirmText: '开始恢复', danger: true,
    })) return;
    setBackupBusy(true);
    setResult('正在恢复，请保持页面打开…');
    try {
      const res = await api.adminRestoreBackup(filename);
      setResult(`恢复完成：${res.users} 个账号、${res.blobs} 个文件`);
      window.setTimeout(() => window.location.reload(), 800);
    } catch (err) { setResult(message(err)); setBackupBusy(false); }
  }

  if (!data && !error) return <Loading />;
  if (error) return <Loading error={error} />;
  if (!data) return null;
  const { config, stats, backends, jobs, activeId, backups, busy, restoring, oldCopies } = data;
  const jobRunning = jobs.some(job => job.state === 'running' || job.state === 'paused');
  const readMetrics = (config.readMetrics ?? {}) as Record<string, number>;
  return <>
    {result && <p role="status" className="admin-notice">{result}</p>}
    <section className="admin-card">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>存储概览</h2><small>当前活动存储后端与占用情况</small></div>
        <span className="admin-badge admin-badge-muted">{String(config.backend)} · {String(config.blobMode)}</span>
      </div>
      <div className="admin-metrics">
        <div className="admin-metric"><span>文件占用</span><strong>{formatBytes(stats.storageUsed)}</strong><small>{stats.blobs} 个文件</small></div>
        <div className="admin-metric"><span>配额逻辑占用</span><strong>{formatBytes(Number(config.logicalUsed ?? 0))} / {formatBytes(Number(config.quotaTotal ?? 0))}</strong></div>
        <div className="admin-metric"><span>服务器备份占用</span><strong>{formatBytes(Number(config.backupBytes ?? 0))}</strong></div>
        <div className="admin-metric"><span>活跃上传</span><strong>{Number(config.uploadCount ?? 0)} 个会话</strong><small>预留 {formatBytes(Number(config.uploadReservedBytes ?? 0))} · 临时 {formatBytes(Number(config.uploadTempBytes ?? 0))}</small></div>
        <div className="admin-metric"><span>远端下载缓存</span><strong>{formatBytes(Number(config.cacheBytes ?? 0))}</strong><small>{Number(config.cacheLimitBytes ?? 0) > 0 ? `上限 ${formatBytes(Number(config.cacheLimitBytes))}` : '已禁用'}</small><button type="button" onClick={() => void clearServerCache()}>清理缓存</button></div>
        <div className="admin-metric"><span>Range 读取</span><strong>{formatBytes(Number(readMetrics.rangeDirectBytes ?? 0))}</strong><small>直读 {Number(readMetrics.rangeDirectRequests ?? 0)} 次 · 整本 {Number(readMetrics.fullDownloads ?? 0)} 次 · 回退 {Number(readMetrics.rangeFallback ?? 0)} 次</small></div>
        <div className="admin-metric"><span>直连 ticket</span><strong>{Number(readMetrics.ticketDirect ?? 0)} 次</strong><small>代理 {Number(readMetrics.ticketProxy ?? 0)} 次 · 预签名失败 {Number(readMetrics.ticketPresignErrors ?? 0)} 次</small></div>
        <div className="admin-metric"><span>近 14 天上传</span><strong>{stats.uploads14d.reduce((sum, d) => sum + d.uploads, 0)} 次</strong></div>
      </div>
      <div className="admin-meta">
        <span>当前后端 <strong>{String(config.backend)} · {String(config.blobMode)}</strong></span>
        <span>本地用户文件 <strong>{formatBytes(Number(config.userFilesBytes ?? 0))}</strong></span>
        <span>同步数据 <strong>{stats.items} 条 · 含 {stats.annotations} 条标注</strong></span>
      </div>
    </section>
    <section className="admin-card">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>用户数据目录</h2><small>全部账号的用户文件根目录；修改前请确认目标目录为空</small></div>
      </div>
      <div className="admin-storage-form">
        <fieldset disabled={usersRootBusy}>
          <label>当前生效路径<input readOnly value={String(config.usersRoot || '')} /></label>
          <label>新目录<input aria-label="新目录" value={usersRootTarget} onChange={event => setUsersRootTarget(event.target.value)} placeholder={String(config.usersRoot || '/path/to/iread-users')} /></label>
          <div className="admin-actions">
            <button type="button" className="primary" disabled={usersRootBusy || busy || restoring || jobRunning || !usersRootTarget.trim()} onClick={() => void migrateUsersRoot()}>{usersRootBusy ? '提交中…' : '迁移用户数据目录'}</button>
          </div>
        </fieldset>
      </div>
      <p className="admin-card-note">迁移会复制、校验后再切换目录；旧目录保留，不能与当前目录或已有本地后端目录重叠。普通用户页面不再提供此操作。</p>
    </section>
    <section className="admin-card">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>存储后端</h2><small>书籍与字体正文的存放位置</small></div>
        <div className="admin-actions">
          <button onClick={testActive} disabled={!!testing}>{testing === 'active' ? '检查中…' : '检查当前后端'}</button>
          <button className="primary" onClick={() => { setFormError(''); setForm(emptyBackendForm()); }}>新增后端</button>
        </div>
      </div>
      {form && <section className="admin-storage-form" aria-label="存储后端配置">
        <h2>{form.id ? '编辑存储后端' : '新增存储后端'}</h2>
        <fieldset disabled={formBusy}>
          <label>类型<CustomSelect label="存储类型" value={form.kind} options={[
            { value: 'local', label: '本地磁盘' }, { value: 'webdav', label: 'WebDAV' }, { value: 's3', label: 'S3 兼容' },
          ]} onChange={value => { const kind = value as BackendForm['kind']; setForm({ ...form, kind, accessMode: kind === 's3' ? form.accessMode : 'proxy', presignEnabled: kind === 's3' ? form.presignEnabled : false }); }} /></label>
          <label>名称<input aria-label="后端名称" value={form.name} onChange={event => setForm({ ...form, name: event.target.value })} placeholder="例如：MinIO 备份" /></label>
          {form.kind === 'local' && <>
            <label>本地存储目录<input aria-label="本地存储目录" value={form.localDir} onChange={event => setForm({ ...form, localDir: event.target.value })} placeholder={String(data.config.usersRoot || '/path/to/blobs')} /></label>
            <p className="muted">书籍和字体正文的目录；留空则沿用用户数据根目录（{String(data.config.usersRoot || '当前用户数据目录')}）。已有文件的本地后端不能直接改目录，请新建本地后端后迁移。</p>
          </>}
          {form.kind === 'webdav' && <>
            <label>WebDAV URL<input aria-label="WebDAV URL" value={form.webdavUrl} onChange={event => setForm({ ...form, webdavUrl: event.target.value })} placeholder="https://example/dav/" /></label>
            <label>WebDAV 路径前缀<input aria-label="WebDAV 路径前缀" value={form.webdavPrefix} onChange={event => setForm({ ...form, webdavPrefix: event.target.value })} placeholder="iread" /></label>
            <label>用户名<input aria-label="WebDAV 用户名" value={form.webdavUser} onChange={event => setForm({ ...form, webdavUser: event.target.value })} /></label>
            <label>密码{form.id ? '（留空保持原密码）' : ''}<input aria-label="WebDAV 密码" type="password" autoComplete="new-password" value={form.webdavPass} onChange={event => setForm({ ...form, webdavPass: event.target.value })} /></label>
          </>}
          {form.kind === 's3' && <>
            <label>S3 Endpoint<input aria-label="S3 Endpoint" value={form.s3Endpoint} onChange={event => setForm({ ...form, s3Endpoint: event.target.value })} placeholder="https://s3.example.com" /></label>
            <label>Bucket<input aria-label="S3 Bucket" value={form.s3Bucket} onChange={event => setForm({ ...form, s3Bucket: event.target.value })} /></label>
            <label>Region<input aria-label="S3 Region" value={form.s3Region} onChange={event => setForm({ ...form, s3Region: event.target.value })} /></label>
            <label>Access Key<input aria-label="S3 Access Key" value={form.s3AccessKey} onChange={event => setForm({ ...form, s3AccessKey: event.target.value })} /></label>
            <label>Secret Key{form.id ? '（留空保持原密钥）' : ''}<input aria-label="S3 Secret Key" type="password" autoComplete="new-password" value={form.s3SecretKey} onChange={event => setForm({ ...form, s3SecretKey: event.target.value })} /></label>
            <label className="admin-check"><input type="checkbox" checked={form.s3UseSSL} onChange={event => setForm({ ...form, s3UseSSL: event.target.checked })} /> 使用 HTTPS</label>
            <label>客户端传输<select aria-label="S3 访问方式" value={form.accessMode} onChange={event => setForm({ ...form, accessMode: event.target.value as BackendForm['accessMode'], presignEnabled: event.target.value === 'direct' ? form.presignEnabled : false })}><option value="proxy">代理（默认）</option><option value="direct">S3 直接下载</option></select></label>
            <label className="admin-check"><input type="checkbox" disabled={form.accessMode !== 'direct'} checked={form.presignEnabled} onChange={event => setForm({ ...form, presignEnabled: event.target.checked })} /> 开启预签名直下</label>
            {form.accessMode === 'direct' && form.presignEnabled && <p className="muted">浏览器必须能直连 S3，bucket 需允许应用 origin 的 GET/HEAD/Range CORS；关闭后不再发放新 ticket，已发出的 URL 在 15 分钟内仍有效。</p>}
          </>}
          {formError && <p className="error-text" role="alert">{formError}</p>}
          <div className="admin-actions">
            <button type="button" className="primary" onClick={() => void saveBackend()} disabled={formBusy}>{formBusy ? '保存中…' : '保存并检查'}</button>
            <button type="button" onClick={() => setForm(null)} disabled={formBusy}>取消</button>
          </div>
        </fieldset>
      </section>}
      <ul className="admin-list admin-storage-list">
        {backends.map(backend => <li key={backend.id}>
          <div className="admin-line admin-backend-head">
            <div><strong>{backend.name}</strong><small>{backend.kind.toUpperCase()} · {backendSummary(backend)} · {backend.accessMode === 'direct' ? (backend.presignEnabled ? 'S3 直下' : 'direct（预签名关）') : '代理'}</small></div>
            <span className={`admin-badge${backend.id === activeId ? '' : ' admin-badge-muted'}`}>{backend.id === activeId ? '当前使用' : '备用'}</span>
          </div>
          <div className="admin-actions admin-backend-actions">
            <button onClick={() => void testBackend(backend.id)} disabled={!!testing}>{testing === backend.id ? '检查中…' : '检查'}</button>
            <button onClick={() => editBackend(backend)}>编辑</button>
            {backend.id !== activeId && <button onClick={() => void migrate(backend)} disabled={jobRunning}>迁移到此</button>}
            {backend.id !== activeId && <button className="admin-danger" onClick={() => void removeBackend(backend)} disabled={jobRunning}>删除</button>}
          </div>
        </li>)}
      </ul>
    </section>
    <section className="admin-card admin-storage-jobs">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>存储任务</h2><small>迁移、备份和目录切换任务</small></div>
      </div>
      {jobs.length === 0 ? <p className="admin-empty">暂无任务。</p> : <ul className="admin-list">
        {jobs.slice(0, 5).map(job => <li key={job.id}>
          <div className="admin-line"><strong>{job.kind === 'migrate_backend' ? '迁移存储后端' : job.kind === 'backup_instance' ? '在线备份' : job.kind === 'move_users_root' ? '用户数据目录迁移' : job.kind === 'cleanup_old_backend' ? '清理旧后端副本' : job.kind}</strong><span>{job.state === 'running' ? '进行中' : job.state === 'paused' ? '已暂停' : job.state === 'done' ? '已完成' : job.state === 'failed' ? '失败' : '已取消'}</span></div>
          <small>{job.done} / {job.total} 个文件 · {formatBytes(job.bytesDone)} / {formatBytes(job.bytesTotal)}</small>
          {job.error && <p className="error-text">{job.error}</p>}
          <progress max={Math.max(1, job.total)} value={job.done} />
          <div className="admin-actions">
            {job.state === 'running' && <button onClick={() => void jobAction(job.id, 'pause')}>暂停</button>}
            {(job.state === 'paused' || job.state === 'failed') && <button onClick={() => void jobAction(job.id, 'resume')}>继续</button>}
            {(job.state === 'running' || job.state === 'paused') && <button className="admin-danger" onClick={() => void jobAction(job.id, 'cancel')}>取消</button>}
          </div>
        </li>)}
      </ul>}
    </section>
    <section className="admin-card">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>完整性检查</h2><small>核对文件元数据和存储内容，只报告不修改</small></div>
        <button onClick={() => void checkIntegrity()} disabled={checking}>{checking ? '检查中…' : '检查完整性'}</button>
      </div>
      {integrity && <div className="admin-integrity-result">
        <p>已检查 {integrity.checked} 个文件：正常 {integrity.ok}，缺失 {integrity.missing}，内容不符 {integrity.mismatch}。</p>
        {(integrity.orphanCache > 0 || integrity.orphanLocal > 0) && <p className="muted">孤立缓存 {integrity.orphanCache} 个（{formatBytes(integrity.orphanCacheBytes)}）· 旧本地残留 {integrity.orphanLocal} 个（{formatBytes(integrity.orphanLocalBytes)}）。检查只报告，不会自动删除。</p>}
        {integrity.missingItems.length > 0 && <details><summary>缺失明细</summary><ul>{integrity.missingItems.map(item => <li key={item.id}>{item.id} · {item.sha256} · {item.error}</li>)}</ul></details>}
        {integrity.mismatchItems.length > 0 && <details><summary>内容不符明细</summary><ul>{integrity.mismatchItems.map(item => <li key={item.id}>{item.id} · {item.error}</li>)}</ul></details>}
      </div>}
    </section>
    <section className="admin-card admin-storage-backups">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>在线备份</h2><small>手动创建的实例完整快照</small></div>
        <div className="admin-actions">
          <button onClick={() => uploadRef.current?.click()} disabled={backupBusy || busy || restoring || jobRunning}>上传备份</button>
          <button className="primary" onClick={() => void startBackup()} disabled={backupBusy || busy || restoring || jobRunning}>{backupBusy ? '备份中…' : '创建在线备份'}</button>
          <input ref={uploadRef} type="file" accept=".tar.gz,application/gzip" hidden onChange={event => { const file = event.target.files?.[0]; event.target.value = ''; if (file) void uploadBackup(file); }} />
        </div>
      </div>
      <p className="admin-card-note">备份包含账号库、全部用户数据和所有后端的书籍/字体正文；备份期间为只读模式。恢复会占用维护窗口。</p>
      {backups.length === 0 ? <p className="admin-empty">还没有备份。</p> : <ul className="admin-list">
        {backups.map(backup => <li key={backup.filename}>
          <div className="admin-line"><strong>{backup.filename}</strong><span>{formatBytes(backup.size)}</span></div>
          <small>{formatDate(backup.createdAt)}</small>
          <div className="admin-actions">
            <button onClick={() => void downloadBackup(backup.filename)}>下载</button>
            <button onClick={() => void restoreBackup(backup.filename)} disabled={backupBusy || busy || restoring || jobRunning}>恢复</button>
            <button className="admin-danger" onClick={() => void deleteBackup(backup.filename)} disabled={backupBusy || busy || restoring || jobRunning}>删除</button>
          </div>
        </li>)}
      </ul>}
    </section>
    <section className="admin-card">
      <div className="admin-card-head">
        <div className="admin-card-title"><h2>旧后端副本</h2><small>只清理迁移账本中已过宽限期的对象，不扫描未知文件</small></div>
        <span className="admin-badge admin-badge-muted">宽限期 {oldCopies.graceDays} 天</span>
      </div>
      {oldCopies.backends.length === 0 ? <p className="admin-empty">没有待处理的旧后端副本。v0.25 之前的迁移没有账本，需要人工核对。</p> : <ul className="admin-list">
        {oldCopies.backends.map(copy => <li key={copy.backendId}>
          <div className="admin-line admin-backend-head">
            <div><strong>{copy.name || copy.backendId}</strong><small>{copy.kind.toUpperCase()} · 待清理 {copy.pendingCount} 个 · {formatBytes(copy.pendingBytes)}</small></div>
            <button type="button" className="admin-danger" disabled={jobRunning || restoring || copy.eligibleCount === 0} onClick={() => void cleanupOldBackend(copy.backendId, copy.name || copy.backendId)}>清理</button>
          </div>
          <small>到期可清理 {copy.eligibleCount} 个 · {formatBytes(copy.eligibleBytes)}{copy.nextEligibleAt ? ` · 最近到期 ${formatDate(copy.nextEligibleAt)}` : ''}{copy.failedCount > 0 ? ` · 失败 ${copy.failedCount}` : ''}{copy.invalidatedCount > 0 ? ` · 已失效 ${copy.invalidatedCount}` : ''}</small>
        </li>)}
      </ul>}
      {oldCopies.preview.length > 0 && <details className="admin-retention-preview"><summary>查看旧副本候选（{oldCopies.preview.length}）</summary><ul>{oldCopies.preview.slice(0, 20).map(copy => <li key={copy.id}>{copy.blobId} · {formatBytes(copy.size)} · {copy.state}{copy.lastError ? ` · ${copy.lastError}` : ''}</li>)}</ul></details>}
      <p className="admin-card-note">当前版本只处理有迁移账本的旧对象；清理前会确认当前副本可用且没有引用，未知前缀不会删除。</p>
    </section>
    <AutoBackupPanel backends={backends} />
  </>;
}

const tabs = ['用户管理', '设备', '存储', '审计日志'] as const;

export function Admin({ user }: { user: UserInfo }) {
  const [tab, setTab] = useState<typeof tabs[number]>('用户管理');
  const [revision, setRevision] = useState(0);
  const refresh = () => setRevision(n => n + 1);
  if (!user.isAdmin || user.mustChangePassword) return <p role="alert">请先使用管理员账户登录并修改初始密码。</p>;
  return <section className="page-content admin-console">
    <div className="page-heading">
      <div className="admin-heading">
        <span className="admin-kicker">系统管理</span>
        <h1>管理控制台</h1>
        <p>管理用户、设备、存储后端与实例备份。</p>
      </div>
      <button onClick={refresh}>刷新</button>
    </div>
    <div className="admin-tabs" role="group" aria-label="管理分类">
      {tabs.map(t => <button key={t} aria-pressed={t === tab} onClick={() => setTab(t)}>{t}</button>)}
    </div>
    {tab === '用户管理' && <Directory user={user} revision={revision} refresh={refresh} />}
    {tab === '设备' && <Devices revision={revision} />}
    {tab === '存储' && <Storage key={revision} revision={revision} />}
    {tab === '审计日志' && <Audit revision={revision} />}
  </section>;
}
