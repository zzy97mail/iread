import { useState } from 'react';
import { exportBackup, importBackup } from './lib/backup';
import { clearAllLocalData } from './lib/db';
import { formatBytes } from './lib/util';
import { Icon } from './Icon';

export function DataTools({ notify }: { notify: (message: string) => void }) {
  const [busy, setBusy] = useState(false);

  const exportData = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const blob = await exportBackup();
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `iread-backup-${new Date().toISOString().slice(0, 10)}.iread`;
      link.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
      notify(`已导出备份（${formatBytes(blob.size)}）`);
    } catch (error) {
      notify(error instanceof Error ? `导出失败：${error.message}` : '导出失败');
    } finally { setBusy(false); }
  };

  const restoreData = () => {
    if (busy) return;
    if (!confirm('恢复备份会合并书籍、笔记、进度和设置，不会删除现有内容。确定继续吗？')) return;
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = '.iread,.zip,application/zip';
    input.onchange = async () => {
      const file = input.files?.[0];
      input.remove();
      if (!file) return;
      setBusy(true);
      try {
        const result = await importBackup(file);
        notify(`已恢复 ${result.books} 本书、${result.annotations} 条标注`);
        window.setTimeout(() => window.location.reload(), 900);
      } catch (error) {
        notify(error instanceof Error ? `恢复失败：${error.message}` : '恢复失败');
        setBusy(false);
      }
    };
    input.click();
  };

  const clearLocal = async () => {
    if (busy) return;
    if (!confirm('清除本机数据会删除这个浏览器里保存的书籍文件和本地缓存；已同步到云端的数据不会删除。确定继续吗？')) return;
    setBusy(true);
    try {
      await clearAllLocalData();
      notify('已清除本机数据');
      window.setTimeout(() => window.location.reload(), 500);
    } catch {
      notify('清除本机数据失败');
      setBusy(false);
    }
  };

  return <section className="data-tools" aria-label="数据与备份">
    <h2>数据与备份</h2>
    <div className="data-actions">
      <button type="button" className="secondary" disabled={busy} onClick={() => void exportData()}><Icon name="download" size={20} /><span>导出备份</span></button>
      <button type="button" className="secondary" disabled={busy} onClick={restoreData}><Icon name="upload" size={20} /><span>恢复备份</span></button>
      <button type="button" className="secondary danger-ghost" disabled={busy} onClick={() => void clearLocal()}><Icon name="trash" size={20} /><span>清除本机数据</span></button>
    </div>
    <p className="muted">备份包含书籍文件、笔记、进度、统计和设置，可在另一台设备恢复。</p>
  </section>;
}
