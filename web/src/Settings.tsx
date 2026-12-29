import { useState } from 'react';
import type { FontEntry, ReaderSettings } from './types';
import { FONT_ACCEPT, importFontFile, removeFont } from './lib/fonts';
import { formatBytes } from './lib/util';
import { confirmDialog } from './Dialog';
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

function ToggleRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (v: boolean) => void }) {
  return <div className="setting-item setting-toggle">
    <div className="setting-label"><span>{label}</span>{hint && <small>{hint}</small>}</div>
    <label className="switch">
      <input aria-label={label} type="checkbox" checked={checked} onChange={e => onChange(e.target.checked)} />
      <span className="switch-track" aria-hidden="true" />
    </label>
  </div>;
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
      notify(`已导入字体 ${file.name.replace(/\\.[^.]+$/, '')}`);
    } catch (err) {
      setFontError(err instanceof Error ? err.message : '无法导入字体');
    } finally { setBusy(false); }
  };

  const dropFont = async (font: FontEntry) => {
    if (busy) return;
    if (!await confirmDialog({ title: '删除字体', message: `确定删除字体“${font.name}”吗？此操作会同步到其他设备。`, confirmText: '删除', danger: true })) return;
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

  return <section className="page-content narrow settings-page">
    <div className="page-heading"><div><h1>阅读设置</h1><p className="muted">调整到适合你的节奏。</p></div></div>
    <div className="settings-card"><h3>阅读外观</h3>
      <div className="setting-item setting-select"><div className="setting-label"><span>主题</span><small>界面与正文的整体配色</small></div><select aria-label="主题" value={settings.theme} onChange={e => onSave({ theme: e.target.value as ReaderSettings['theme'] })}>{[['paper', '纸张'], ['sepia', '暖棕'], ['night', '夜间'], ['oled', '纯黑'], ['eink', '墨水']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>字号</span><small>正文字号，14–30 px</small></div><input aria-label="字号" type="range" min="14" max="30" value={settings.fontSize} onChange={e => onSave({ fontSize: Number(e.target.value) })} /><b>{settings.fontSize}px</b></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>行距</span><small>行与行之间的距离</small></div><input aria-label="行距" type="range" min="1.2" max="2.2" step="0.1" value={settings.lineHeight} onChange={e => onSave({ lineHeight: Number(e.target.value) })} /><b>{settings.lineHeight}</b></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>页边距</span><small>正文与屏幕边缘的留白</small></div><input aria-label="页边距" type="range" min="12" max="64" step="2" value={settings.margin} onChange={e => onSave({ margin: Number(e.target.value) })} /><b>{settings.margin}px</b></div>
      <ToggleRow label="首行缩进" hint="每段第一行缩进两字" checked={settings.indent} onChange={v => onSave({ indent: v })} />
      <ToggleRow label="连字符" hint="英文长单词在行尾自动断开" checked={settings.hyphenate} onChange={v => onSave({ hyphenate: v })} />
      <div className="setting-item setting-select"><div className="setting-label"><span>阅读模式</span><small>分页翻页或上下滚动</small></div><select aria-label="阅读模式" value={settings.flow} onChange={e => onSave({ flow: e.target.value as ReaderSettings['flow'] })}><option value="paginated">分页</option><option value="scrolled">滚动</option></select></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>正文字体</span><small>正文使用的字体</small></div><select aria-label="正文字体" value={chosen} onChange={e => { if (e.target.value !== 'custom') onSave({ fontFamily: e.target.value }); }}>
        {BUILTIN_FONTS.map(([value, label]) => <option value={value} key={value}>{label}</option>)}
        {chosen === 'custom' && <option value="custom">{fonts.find(f => f.family === settings.fontFamily)?.name || '已选自定义字体'}</option>}
        {fonts.map(font => <option value={font.family} key={font.id}>{font.name}</option>)}
      </select></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>界面字体</span><small>菜单与按钮使用的字体</small></div><select aria-label="界面字体" value={uiFont} onChange={e => onSave({ uiFont: e.target.value })}><option value="default">跟随系统</option>{fonts.map(font => <option value={font.family} key={font.id}>{font.name}</option>)}</select></div>
      <ToggleRow label="页面加粗" hint="让正文笔画更清晰" checked={settings.fontBold} onChange={v => onSave({ fontBold: v })} />
      <ToggleRow label="两端对齐" hint="每行左右两端对齐" checked={settings.justify} onChange={v => onSave({ justify: v })} />
      <ToggleRow label="翻页动画" hint="翻页时播放过渡动画" checked={settings.pageTurnAnimation} onChange={v => onSave({ pageTurnAnimation: v })} />
    </div>

    <div className="settings-card"><h3>操控与墨水屏</h3>
      <ToggleRow label="点击翻页" hint="点击正文左右区域翻页，中间呼出工具" checked={settings.tapToTurn} onChange={v => onSave({ tapToTurn: v })} />
      <ToggleRow label="沉浸阅读" hint="隐藏顶栏，只留正文；全屏时自动进入" checked={settings.immersive} onChange={v => onSave({ immersive: v })} />
      <ToggleRow label="墨水屏适配" hint="分页、单栏、关闭动画与高亮底色" checked={settings.eink} onChange={v => onSave({ eink: v })} />
      <div className="setting-item setting-select"><div className="setting-label"><span>整页刷新</span><small>墨水屏下每隔几页全屏闪黑一次，清除残影</small></div><select aria-label="墨水屏刷新间隔" value={settings.einkRefreshEvery} onChange={e => onSave({ einkRefreshEvery: Number(e.target.value) })}>{[[0, '关闭'], [4, '每 4 页'], [6, '每 6 页'], [10, '每 10 页'], [20, '每 20 页']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>闲置暂停</span><small>长时间无操作后自动暂停阅读计时</small></div><select aria-label="闲置暂停" value={settings.idleTimeout} onChange={e => onSave({ idleTimeout: Number(e.target.value) })}>{[[30, '30 秒'], [60, '1 分钟'], [120, '2 分钟'], [300, '5 分钟'], [600, '10 分钟']].map(([v, l]) => <option value={v} key={v}>{l}</option>)}</select></div>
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
