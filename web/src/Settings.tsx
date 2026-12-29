import { useState } from 'react';
import type { FontEntry, ReaderSettings } from './types';
import { FONT_ACCEPT, importFontFile, removeFont } from './lib/fonts';
import { formatBytes } from './lib/util';
import './settings.css';

const BUILTIN_FONTS = [
  ['serif', '衬线体'],
  ['sans-serif', '无衬线体'],
  ['system-ui', '系统字体'],
] as const;

interface Props {
  settings: ReaderSettings;
  fonts: FontEntry[];
  onSave: (patch: Partial<ReaderSettings>) => void;
  onFontsChanged: () => Promise<void>;
  notify: (message: string) => void;
}

export function Settings({ settings, fonts, onSave, onFontsChanged, notify }: Props) {
  const [fontError, setFontError] = useState('');
  const [busy, setBusy] = useState(false);
  const chosen = BUILTIN_FONTS.some(([value]) => value === settings.fontFamily) ? settings.fontFamily : 'custom';
  const uiFont = settings.uiFont && settings.uiFont !== 'default' ? settings.uiFont : 'default';

  const uploadFont = async (file: File | undefined) => {
    if (!file || busy) return;
    setBusy(true); setFontError('');
    try {
      await importFontFile(file);
      await onFontsChanged();
      notify(`已导入字体 ${file.name.replace(/\.[^.]+$/, '')}`);
    } catch (err) {
      setFontError(err instanceof Error ? err.message : '无法导入字体');
    } finally { setBusy(false); }
  };

  const dropFont = async (font: FontEntry) => {
    if (busy || !confirm(`确定删除字体“${font.name}”吗？此操作会同步到其他设备。`)) return;
    setBusy(true); setFontError('');
    try {
      await removeFont(font.id);
      const patch: Partial<ReaderSettings> = {};
      if (settings.fontFamily === font.family) patch.fontFamily = 'serif';
      if (settings.uiFont === font.family) patch.uiFont = 'default';
      if (Object.keys(patch).length) onSave(patch);
      await onFontsChanged();
    } catch { setFontError('无法删除字体'); } finally { setBusy(false); }
  };

  return <section className="page-content narrow">
    <div className="page-heading"><div><p className="eyebrow">PREFERENCES</p><h1>阅读设置</h1><p className="muted">调整到适合你的节奏。</p></div></div>
    <div className="settings-card"><h3>阅读外观</h3>
      <div className="setting-row"><span>主题</span><select aria-label="主题" value={settings.theme} onChange={e => onSave({ theme: e.target.value as ReaderSettings['theme'] })}>{[['paper', '纸张'], ['sepia', '暖棕'], ['night', '夜间'], ['oled', '纯黑'], ['eink', '墨水']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select></div>
      <div className="setting-row"><span>字号</span><input aria-label="字号" type="range" min="14" max="30" value={settings.fontSize} onChange={e => onSave({ fontSize: Number(e.target.value) })} /><b>{settings.fontSize}px</b></div>
      <div className="setting-row"><span>行距</span><input aria-label="行距" type="range" min="1.2" max="2.2" step="0.1" value={settings.lineHeight} onChange={e => onSave({ lineHeight: Number(e.target.value) })} /><b>{settings.lineHeight}</b></div>
      <div className="setting-row"><span>页边距</span><input aria-label="页边距" type="range" min="12" max="64" step="2" value={settings.margin} onChange={e => onSave({ margin: Number(e.target.value) })} /><b>{settings.margin}px</b></div>
      <div className="setting-row"><span>首行缩进</span><input aria-label="首行缩进" type="checkbox" checked={settings.indent} onChange={e => onSave({ indent: e.target.checked })} /></div>
      <div className="setting-row"><span>连字符</span><input aria-label="连字符" type="checkbox" checked={settings.hyphenate} onChange={e => onSave({ hyphenate: e.target.checked })} /></div>
      <div className="setting-row"><span>阅读模式</span><select aria-label="阅读模式" value={settings.flow} onChange={e => onSave({ flow: e.target.value as ReaderSettings['flow'] })}><option value="paginated">分页</option><option value="scrolled">滚动</option></select></div>
      <div className="setting-row"><span>正文字体</span><select aria-label="正文字体" value={chosen} onChange={e => { if (e.target.value !== 'custom') onSave({ fontFamily: e.target.value }); }}>
        {BUILTIN_FONTS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        {chosen === 'custom' && <option value="custom">{fonts.find(f => f.family === settings.fontFamily)?.name || '已选自定义字体'}</option>}
        {fonts.map(font => <option value={font.family} key={font.id}>{font.name}</option>)}
      </select></div>
      <div className="setting-row"><span>界面字体</span><select aria-label="界面字体" value={uiFont} onChange={e => onSave({ uiFont: e.target.value })}><option value="default">跟随系统</option>{fonts.map(font => <option value={font.family} key={font.id}>{font.name}</option>)}</select></div>
      <div className="setting-row"><span>页面加粗</span><input aria-label="页面加粗" type="checkbox" checked={settings.fontBold} onChange={e => onSave({ fontBold: e.target.checked })} /></div>
      <div className="setting-row"><span>两端对齐</span><input aria-label="两端对齐" type="checkbox" checked={settings.justify} onChange={e => onSave({ justify: e.target.checked })} /></div>
      <div className="setting-row"><span>翻页动画</span><input aria-label="翻页动画" type="checkbox" checked={settings.pageTurnAnimation} onChange={e => onSave({ pageTurnAnimation: e.target.checked })} /></div>
    </div>

    <div className="settings-card"><h3>操控与墨水屏</h3>
      <div className="setting-row"><span>点击翻页</span><label className="setting-check"><input aria-label="点击翻页" type="checkbox" checked={settings.tapToTurn} onChange={e => onSave({ tapToTurn: e.target.checked })} /><small>点击正文左右区域翻页，中间呼出工具</small></label></div>
      <div className="setting-row"><span>沉浸阅读</span><label className="setting-check"><input aria-label="沉浸阅读" type="checkbox" checked={settings.immersive} onChange={e => onSave({ immersive: e.target.checked })} /><small>隐藏顶栏，只留正文；全屏时自动进入</small></label></div>
      <div className="setting-row"><span>墨水屏适配</span><label className="setting-check"><input aria-label="墨水屏适配" type="checkbox" checked={settings.eink} onChange={e => onSave({ eink: e.target.checked })} /><small>分页、单栏、关闭动画与高亮底色</small></label></div>
      <div className="setting-row"><span>整页刷新</span><select aria-label="墨水屏刷新间隔" value={settings.einkRefreshEvery} onChange={e => onSave({ einkRefreshEvery: Number(e.target.value) })}>{[[0, '关闭'], [4, '每 4 页'], [6, '每 6 页'], [10, '每 10 页'], [20, '每 20 页']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select><small>墨水屏下每隔几页全屏闪黑一次，清除残影</small></div>
      <div className="setting-row"><span>闲置暂停</span><select aria-label="闲置暂停" value={settings.idleTimeout} onChange={e => onSave({ idleTimeout: Number(e.target.value) })}>{[[30, '30 秒'], [60, '1 分钟'], [120, '2 分钟'], [300, '5 分钟'], [600, '10 分钟']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select></div>
    </div>

    <div className="settings-card"><h3>自定义字体</h3>
      <p className="muted font-hint">支持 TTF / OTF / WOFF / WOFF2，单个文件不超过 12MB。字体文件会保存在本机并随账号同步。</p>
      <div className="font-upload"><label className="import-button">＋ 导入字体<input type="file" accept={FONT_ACCEPT} disabled={busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void uploadFont(file); }} /></label></div>
      {fontError && <p className="error-text" role="alert">{fontError}</p>}
      {!fonts.length ? <p className="muted font-empty">还没有上传字体，导入后会出现在“正文字体”和“界面字体”中。</p> : <ul className="font-list">{fonts.map(font => <li key={font.id}>
        <div><strong>{font.name}</strong><small>{formatBytes(font.size)} · {font.fileName}</small></div>
        <button className="tiny-button font-remove" disabled={busy} onClick={() => void dropFont(font)}>删除</button>
      </li>)}</ul>}
    </div>
  </section>;
}
