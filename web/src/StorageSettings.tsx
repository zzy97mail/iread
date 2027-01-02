import { useCallback, useEffect, useState } from 'react';
import { adminSetUsersRoot, cleanupMyStorageCache, exportMyAccount, myStorage, type MyStorage } from './lib/api';
import { formatBytes } from './lib/util';
import { confirmDialog } from './Dialog';

const FOLDER_LABELS: Record<string, string> = {
  books: '书籍与书籍元数据', fonts: '字体', covers: '封面', records: '阅读记录',
  progress: '阅读进度', annotations: '划线与想法', bookmarks: '书签', collections: '合集',
  settings: '阅读设置', goals: '阅读目标', sync: '同步日志', backups: '备份',
  cache: '缓存', tags: '标签', notes: '笔记', statistics: '统计', devices: '设备',
};

function message(err: unknown) { return err instanceof Error ? err.message : '操作失败'; }

export function StorageSettings({ isAdmin, notify }: { isAdmin: boolean; notify: (text: string) => void }) {
  const [data, setData] = useState<MyStorage | null>(null);
  const [backend, setBackend] = useState<string>('');
  const [target, setTarget] = useState('');
  const [busy, setBusy] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [browserUsage, setBrowserUsage] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      const storage = await myStorage();
      setData(storage);
      setBackend(storage.backend);
      setTarget(storage.usersRoot);
      setError('');
    } catch (err) { setError(message(err)); }
  }, []);

  useEffect(() => { void reload(); }, [reload]);
  useEffect(() => {
    if (!data?.jobs.some(job => job.state === 'running' || job.state === 'paused')) return;
    const timer = window.setInterval(() => { void reload(); }, 1500);
    return () => window.clearInterval(timer);
  }, [data?.jobs, reload]);
  useEffect(() => {
    let active = true;
    if (navigator.storage?.estimate) {
      void navigator.storage.estimate().then(estimate => {
        if (active) setBrowserUsage(estimate.usage != null ? estimate.usage : null);
      }).catch(() => { /* browser storage estimate is optional */ });
    }
    return () => { active = false; };
  }, []);

  const exportAccount = async () => {
    if (exporting || busy) return;
    setExporting(true); setError('');
    try {
      const blob = await exportMyAccount();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `iread-account-${data?.userDir.split('/').pop() || 'data'}.tar.gz`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('账号数据已导出');
    } catch (err) { setError(message(err)); }
    finally { setExporting(false); }
  };

  const clearCache = async () => {
    if (cleaning) return;
    if (!await confirmDialog({
      title: '清理服务器缓存',
      message: '删除服务器为这个账号缓存的远端书籍/字体副本？不会删除账号数据；下次打开会重新从存储后端下载。',
      confirmText: '清理缓存',
    })) return;
    setCleaning(true); setError('');
    try {
      const result = await cleanupMyStorageCache();
      notify(`已清理 ${formatBytes(result.clearedBytes)} 服务器缓存`);
      await reload();
    } catch (err) { setError(message(err)); }
    finally { setCleaning(false); }
  };

  const moveRoot = async () => {
    if (!target.trim() || busy) return;
    if (!await confirmDialog({
      title: '迁移用户数据目录',
      message: `将把全部用户文件夹复制到：\n${target}\n\n复制校验完成后会切换目录，旧目录会保留供回退。目标目录必须为空。`,
      confirmText: '开始迁移', danger: true,
    })) return;
    setBusy(true); setError('');
    try {
      const result = await adminSetUsersRoot(target.trim());
      if (result.unchanged) notify('目录未变化');
      else notify('用户数据目录迁移任务已开始');
      await reload();
    } catch (err) { setError(message(err)); }
    finally { setBusy(false); }
  };

  if (!data) return <section className="page-content narrow storage-page"><div className="page-heading"><h1>存储与缓存</h1></div>{error ? <p role="alert" className="error-text">{error}</p> : <p className="muted">正在读取存储信息…</p>}</section>;

  return <section className="page-content narrow storage-page">
    <div className="page-heading"><div><h1>存储与缓存</h1><p className="muted">用户数据由服务端按账号分目录保存；浏览器离线缓存由浏览器管理。</p></div></div>
    {error && <p role="alert" className="error-text">{error}</p>}
    <div className="settings-card">
      <h3>服务器数据目录</h3>
      <div className="setting-item"><div className="setting-label"><span>用户数据根目录</span><small>{backend === 'local' ? '所有账号目录的上级目录' : `当前存储后端：${backend}；这里只显示本地用户目录`}</small></div><code className="storage-path">{data.usersRoot}</code></div>
      <div className="setting-item"><div className="setting-label"><span>当前账号目录</span><small>本账号的全部文件和同步数据</small></div><code className="storage-path">{data.userDir}</code></div>
      <div className="setting-item"><div className="setting-label"><span>本账号占用</span><small>书籍、字体、记录和缓存合计</small></div><strong>{formatBytes(data.size)}</strong></div>
      <div className="setting-item"><div className="setting-label"><span>存储配额</span><small>{formatBytes(data.usedBytes)} / {formatBytes(data.quotaBytes)} · 远端与本地书籍、字体正文</small></div><strong>{data.quotaBytes > 0 ? `${Math.min(100, Math.round(data.usedBytes / data.quotaBytes * 100))}%` : '—'}</strong></div>
    </div>
    <div className="settings-card">
      <h3>存储后端与缓存</h3>
      <div className="setting-item"><div className="setting-label"><span>当前存储后端</span><small>{data.backendName} · {data.backend === 'local' ? '服务器本地磁盘' : '远端对象存储'}</small></div></div>
      <div className="setting-item"><div className="setting-label"><span>导出服务端数据</span><small>包含本账号的用户文件和所有书籍/字体正文；导出期间本账号同步和上传会短暂暂停</small></div><button type="button" disabled={exporting || data.busy} onClick={() => void exportAccount()}>{exporting ? '导出中…' : '导出账号数据'}</button></div>
      <div className="setting-item"><div className="setting-label"><span>服务器缓存</span><small>{formatBytes(data.cacheBytes)} / {data.cacheLimitBytes > 0 ? formatBytes(data.cacheLimitBytes) : '已禁用'}</small></div><button type="button" disabled={cleaning || data.busy || data.cacheBytes === 0} onClick={() => void clearCache()}>{cleaning ? '清理中…' : '清理我的缓存'}</button></div>
      <div className="setting-item"><div className="setting-label"><span>服务器临时文件</span><small>上传、下载和恢复的临时空间</small></div><strong>{formatBytes(data.tempBytes)}</strong></div>
      <div className="setting-item"><div className="setting-label"><span>活跃上传</span><small>{Number(data.uploadCount ?? 0)} 个会话 · 预留 {formatBytes(Number(data.uploadReservedBytes ?? 0))} · 临时 {formatBytes(Number(data.uploadTempBytes ?? 0))}</small></div><strong>{Number(data.uploadCount ?? 0)}</strong></div>
      <div className="setting-item"><div className="setting-label"><span>服务器备份</span><small>管理员创建的实例在线备份（全局）</small></div><strong>{formatBytes(data.backupBytes)}</strong></div>
      {data.busy && <p className="muted font-hint">存储迁移或在线备份进行中：可以阅读和下载，上传、删除和同步写入会暂时暂停。</p>}
    </div>
    {data.jobs.length > 0 && <div className="settings-card">
      <h3>存储任务</h3>
      <ul className="storage-folders">
        {data.jobs.map(job => <li key={job.id}><span>{job.kind === 'migrate_backend' ? '存储后端迁移' : job.kind === 'backup_instance' ? '在线备份' : job.kind === 'move_users_root' ? '用户数据目录迁移' : job.kind === 'cleanup_old_backend' ? '清理旧后端副本' : job.kind}<small>{job.state === 'running' ? '进行中' : job.state === 'paused' ? '已暂停' : job.state}</small></span><strong>{job.done} / {job.total}</strong></li>)}
      </ul>
    </div>}
    {isAdmin && <div className="settings-card">
      <h3>自定义目录</h3>
      <p className="muted font-hint">填写服务器可访问的绝对路径，目标目录必须为空。复制校验后切换，旧目录保留；服务端会继续使用账号库。</p>
      <label className="storage-field"><span>新目录</span><input value={target} onChange={event => setTarget(event.target.value)} placeholder="/path/to/iread-users" disabled={busy} /></label>
      <button type="button" className="primary" disabled={busy || data.busy || !target.trim()} onClick={() => void moveRoot()}>{busy ? '提交中…' : '迁移用户数据目录'}</button>
    </div>}
    <div className="settings-card">
      <h3>文件夹</h3>
      <ul className="storage-folders">{data.layout.map(folder => <li key={folder}><span>{FOLDER_LABELS[folder] ?? folder}<small>{folder}/</small></span><strong>{formatBytes(data.folders?.[folder] ?? 0)}</strong></li>)}</ul>
      <p className="muted font-hint">书籍、字体、阅读记录、进度、标注、书签、设置和目标分别存放在独立文件夹；账号密码和登录会话仍在服务端账号库中。</p>
    </div>
    <div className="settings-card">
      <h3>浏览器缓存</h3>
      {browserUsage != null && <div className="setting-item"><div className="setting-label"><span>浏览器已用</span><small>IndexedDB、离线书籍与页面缓存</small></div><strong>{formatBytes(browserUsage)}</strong></div>}
      <p className="muted font-hint">浏览器 IndexedDB 与离线应用外壳由浏览器管理，不能选择目录；从这里不能清除浏览器缓存，请使用「数据与备份 → 清除本机数据」。</p>
    </div>
  </section>;
}
