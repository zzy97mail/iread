import { Sheet } from './Sheet';
import { APP_VERSION, applyUpdate, checkForUpdate, useUpdateState } from './lib/update';
import './sheet.css';

export function AboutSheet({ onClose }: { onClose: () => void }) {
  const update = useUpdateState();
  const checked = update.lastChecked ? new Date(update.lastChecked).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }) : '';
  return <Sheet title="关于 iRead" onClose={onClose}>
    <section className="about-intro">
      <div className="about-mark" aria-hidden="true"><img src="/icon.svg" alt="" /></div>
      <div>
        <h3>iRead</h3>
        <p>自托管的个人阅读器。书籍、阅读记录、笔记和设置保存在你自己的服务器与设备中，支持多设备同步、离线阅读和浏览器本地备份。</p>
      </div>
    </section>
    <div className="about-version">
      <span>当前版本</span>
      <strong>v{APP_VERSION}</strong>
    </div>
    <section className="about-update" aria-label="检查更新">
      <div>
        <strong>检查更新</strong>
        <small>更新只刷新网页资源，不会清除书籍、阅读进度和笔记。</small>
      </div>
      {update.available
        ? <button type="button" className="primary" disabled={update.activating} onClick={() => void applyUpdate()}>{update.activating ? '正在更新…' : '立即更新'}</button>
        : <button type="button" className="secondary" disabled={update.checking || !update.supported} onClick={() => void checkForUpdate()}>{update.checking ? '检查中…' : '检查更新'}</button>}
    </section>
    {update.available && <p className="about-status about-ready" role="status">发现新版本，刷新页面后生效。</p>}
    {!update.available && update.checking && <p className="about-status" role="status">正在检查更新…</p>}
    {update.error && <p className="about-status error-text" role="alert">{update.error}</p>}
    {!update.available && update.supported && update.lastChecked && !update.checking && !update.error && <p className="about-status" role="status">当前已是最新版本{checked ? ` · 上次检查 ${checked}` : ''}</p>}
    {!update.supported && <p className="about-status muted">当前环境不支持自动检查更新；请直接刷新页面获取最新资源。</p>}
    <p className="about-footnote">iRead 不包含书城、广告、AI 或社交功能。离线时仍可阅读本机书籍。</p>
  </Sheet>;
}
