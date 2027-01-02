import { useCallback, useEffect, useState } from 'react';
import { cleanupMyStorageCache, exportMyAccount, myStorage, type MyStorage } from './lib/api';
import { formatBytes } from './lib/util';
import { confirmDialog } from './Dialog';

function message(err: unknown) { return err instanceof Error ? err.message : '操作失败'; }

type UsageRow = { key: string; label: string; bytes: number };

export function StorageSettings({ notify, username }: { notify: (text: string) => void; username?: string }) {
  const [data, setData] = useState<MyStorage | null>(null);
  const [cleaning, setCleaning] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState('');
  const [browserUsage, setBrowserUsage] = useState<number | null>(null);

  const reload = useCallback(async () => {
    try {
      setData(await myStorage());
      setError('');
    } catch (err) { setError(message(err)); }
  }, []);

  useEffect(() => { void reload(); }, [reload]);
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
    if (exporting || data?.busy) return;
    setExporting(true); setError('');
    try {
      const blob = await exportMyAccount();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `iread-account-${username || 'data'}.tar.gz`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify('账号数据已导出');
    } catch (err) { setError(message(err)); }
    finally { setExporting(false); }
  };

  const clearCache = async () => {
    if (cleaning || !data) return;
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

  if (!data) return <section className="page-content narrow storage-page"><div className="page-heading"><h1>存储与缓存</h1></div>{error ? <p role="alert" className="error-text">{error}</p> : <p className="muted">正在读取存储信息…</p>}</section>;

  const folders = data.folders ?? {};
  const blobUsage = data.blobUsage ?? {};
  const folder = (key: string) => Number(folders[key] ?? 0);
  const sum = (...keys: string[]) => keys.reduce((total, key) => total + folder(key), 0);
  const bookBytes = Math.max(folder('books'), Number(blobUsage.book ?? 0));
  const fontBytes = Math.max(folder('fonts'), Number(blobUsage.font ?? 0));
  const usageRows: UsageRow[] = [
    { key: 'books', label: '图书', bytes: bookBytes },
    { key: 'fonts', label: '字体', bytes: fontBytes },
    { key: 'progress', label: '阅读进度', bytes: folder('progress') },
    { key: 'records', label: '阅读记录', bytes: folder('records') },
    { key: 'notes', label: '笔记与标注', bytes: sum('notes', 'annotations', 'bookmarks') },
    { key: 'covers', label: '封面', bytes: folder('covers') },
    { key: 'settings', label: '设置与目标', bytes: sum('settings', 'goals') },
    { key: 'sync', label: '同步与其他数据', bytes: sum('sync', 'tags', 'collections', 'statistics', 'devices', 'backups', 'cache') },
    { key: 'cache', label: '服务器缓存', bytes: Number(data.cacheBytes ?? 0) },
  ].filter(row => row.bytes > 0);
  const maxUsage = Math.max(1, ...usageRows.map(row => row.bytes));
  const quota = Math.max(0, Number(data.quotaBytes ?? 0));
  const used = Math.max(0, Number(data.usedBytes ?? 0));
  const quotaPctValue = quota > 0 ? used / quota * 100 : 0;
  const quotaPctLabel = quota <= 0 ? '—' : quotaPctValue >= 100 ? '100%' : quotaPctValue > 0 && quotaPctValue < 0.1 ? '<0.1%' : `${Math.round(quotaPctValue)}%`;
  const quotaBase = Math.max(quota, used, 1);
  const bookQuota = Number(blobUsage.book ?? 0);
  const fontQuota = Number(blobUsage.font ?? 0);
  const quotaWidth = (value: number) => quota > 0 ? Math.min(100, value / quotaBase * 100) : 0;

  return <section className="page-content narrow storage-page">
    <div className="page-heading"><div><h1>存储与缓存</h1><p className="muted">本账号的空间使用、服务器缓存与导出；全局存储和目录迁移由管理员在管理台处理。</p></div></div>
    {error && <p role="alert" className="error-text">{error}</p>}

    <div className="settings-card storage-overview">
      <h3>存储配额</h3>
      <div className="setting-item storage-quota-summary">
        <div className="setting-label"><span>已使用配额</span><small>{formatBytes(used)} / {quota > 0 ? formatBytes(quota) : '未设置'} · 书籍与字体正文</small></div>
        <strong>{quotaPctLabel}</strong>
      </div>
      <div className="storage-quota-bar" role="img" aria-label={`已使用配额 ${quota > 0 ? quotaPctLabel : '—'}`}>
        <span className="storage-quota-segment is-book" style={{ width: `${quotaWidth(bookQuota)}%` }} />
        <span className="storage-quota-segment is-font" style={{ width: `${quotaWidth(fontQuota)}%` }} />
      </div>
      <div className="storage-quota-legend">
        <span><i className="storage-dot is-book" />图书 {formatBytes(bookQuota)}</span>
        <span><i className="storage-dot is-font" />字体 {formatBytes(fontQuota)}</span>
      </div>
      <p className="muted font-hint">配额按书籍和字体正文计算，不含阅读记录、笔记等元数据。</p>
    </div>

    <div className="settings-card storage-breakdown">
      <h3>空间构成</h3>
      <p className="muted">本账号文件合计 {formatBytes(data.size)}；条形长度按各分类相对大小显示。</p>
      {usageRows.length === 0 ? <p className="muted">暂无已使用的账号空间。</p> : <div className="storage-usage-chart" aria-label="账号空间使用构成">
        {usageRows.map(row => <div className="storage-usage-row" key={row.key}>
          <span>{row.label}</span>
          <div className="storage-usage-track"><div className="storage-usage-fill" style={{ width: `${Math.max(2, row.bytes / maxUsage * 100)}%` }} /></div>
          <strong>{formatBytes(row.bytes)}</strong>
        </div>)}
      </div>}
      <p className="muted font-hint">图书和字体展示正文与目录统计的较大值；其他分类来自账号文件夹大小。</p>
    </div>

    <div className="settings-card">
      <h3>服务器数据与缓存</h3>
      <div className="setting-item"><div className="setting-label"><span>当前存储方式</span><small>{data.backendName} · {data.backend === 'local' ? '服务器本地磁盘' : '远端对象存储'}</small></div></div>
      <div className="setting-item"><div className="setting-label"><span>导出服务端数据</span><small>包含本账号的用户文件和所有书籍/字体正文；导出期间本账号同步和上传会短暂暂停</small></div><button type="button" disabled={exporting || data.busy} onClick={() => void exportAccount()}>{exporting ? '导出中…' : '导出账号数据'}</button></div>
      <div className="setting-item"><div className="setting-label"><span>服务器缓存</span><small>{formatBytes(data.cacheBytes)} / {data.cacheLimitBytes > 0 ? formatBytes(data.cacheLimitBytes) : '已禁用'}</small></div><button type="button" disabled={cleaning || data.busy || data.cacheBytes === 0} onClick={() => void clearCache()}>{cleaning ? '清理中…' : '清理我的缓存'}</button></div>
      <div className="setting-item"><div className="setting-label"><span>活跃上传</span><small>{Number(data.uploadCount ?? 0)} 个会话 · 预留 {formatBytes(Number(data.uploadReservedBytes ?? 0))} · 临时 {formatBytes(Number(data.uploadTempBytes ?? 0))}</small></div><strong>{Number(data.uploadCount ?? 0)}</strong></div>
      {data.busy && <p className="muted font-hint">服务器正在执行存储维护或在线备份，上传、删除、同步写入及空间操作会暂时暂停。</p>}
    </div>

    <div className="settings-card">
      <h3>浏览器缓存</h3>
      {browserUsage != null && <div className="setting-item"><div className="setting-label"><span>浏览器已用</span><small>IndexedDB、离线书籍与页面缓存</small></div><strong>{formatBytes(browserUsage)}</strong></div>}
      <p className="muted font-hint">浏览器 IndexedDB 与离线应用外壳由浏览器管理，不能选择目录；从这里不能清除浏览器缓存，请使用「数据与备份 → 清除本机数据」。</p>
    </div>
  </section>;
}
