import { useCallback, useEffect, useState } from 'react';
import { adminStorage, adminSetUsersRoot, myStorage, type MyStorage } from './lib/api';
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
  const [error, setError] = useState('');

  const reload = useCallback(async () => {
    try {
      const [storage, admin] = await Promise.all([
        myStorage(),
        isAdmin ? adminStorage().catch(() => null) : Promise.resolve(null),
      ]);
      setData(storage);
      setBackend(String(admin?.backend ?? 'local'));
      setTarget(storage.usersRoot);
      setError('');
    } catch (err) { setError(message(err)); }
  }, [isAdmin]);

  useEffect(() => { void reload(); }, [reload]);

  const moveRoot = async () => {
    if (!target.trim() || busy) return;
    if (!await confirmDialog({
      title: '迁移用户数据目录',
      message: `将把全部用户文件夹复制到：\n${target}\n\n复制校验完成后会切换目录，旧目录会保留供回退。目标目录必须为空。`,
      confirmText: '开始迁移', danger: true,
    })) return;
    setBusy(true); setError('');
    try {
      await adminSetUsersRoot(target.trim());
      notify('用户数据目录已迁移');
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
    </div>
    {isAdmin && <div className="settings-card">
      <h3>自定义目录</h3>
      <p className="muted font-hint">填写服务器可访问的绝对路径，目标目录必须为空。复制校验后切换，旧目录保留；服务端会继续使用账号库。</p>
      <label className="storage-field"><span>新目录</span><input value={target} onChange={event => setTarget(event.target.value)} placeholder="/path/to/iread-users" disabled={busy} /></label>
      <button type="button" className="primary" disabled={busy || !target.trim()} onClick={() => void moveRoot()}>{busy ? '迁移中…' : '迁移用户数据目录'}</button>
    </div>}
    <div className="settings-card">
      <h3>文件夹</h3>
      <ul className="storage-folders">{data.layout.map(folder => <li key={folder}><span>{FOLDER_LABELS[folder] ?? folder}<small>{folder}/</small></span><strong>{formatBytes(data.folders?.[folder] ?? 0)}</strong></li>)}</ul>
      <p className="muted font-hint">书籍、字体、阅读记录、进度、标注、书签、设置和目标分别存放在独立文件夹；账号密码和登录会话仍在服务端账号库中。</p>
    </div>
    <div className="settings-card">
      <h3>浏览器缓存</h3>
      <p className="muted font-hint">浏览器 IndexedDB 与离线应用外壳由浏览器管理，不能选择目录；从这里不能清除浏览器缓存，请使用「数据与备份 → 清除本机数据」。</p>
    </div>
  </section>;
}
