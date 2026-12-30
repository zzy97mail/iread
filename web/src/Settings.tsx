import { useState } from 'react';
import type { FontEntry, ReaderSettings } from './types';
import { FONT_ACCEPT, importFontFile, removeFont } from './lib/fonts';
import { formatBytes } from './lib/util';
import { confirmDialog } from './Dialog';
import { PageChromeSettings } from './PageChromeSettings';
import { CustomSelect } from './CustomSelect';
import { BigRange } from './BigRange';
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
  const uiFont = settings.uiFont && settings.uiFont !== 'default' ? settings.uiFont : 'default';
  const fontOptions = [
    ...BUILTIN_FONTS.map(([value, label]) => ({ value, label })),
    ...fonts.map(font => ({ value: font.family, label: font.name })),
  ];
  const fontValue = fontOptions.some(option => option.value === settings.fontFamily) ? settings.fontFamily : 'serif';
  const themeOptions = [['paper', '纸张'], ['sepia', '暖棕'], ['night', '夜间'], ['oled', '纯黑'], ['eink', '墨水屏']].map(([value, label]) => ({ value, label }));
  const flowOptions = [{ value: 'paginated', label: '分页' }, { value: 'scrolled', label: '滚动' }];
  const uiFontOptions = [{ value: 'default', label: '跟随系统' }, ...fonts.map(font => ({ value: font.family, label: font.name }))];
  const refreshOptions = [[0, '关闭'], [4, '每 4 页'], [6, '每 6 页'], [10, '每 10 页'], [20, '每 20 页']].map(([value, label]) => ({ value: String(value), label: String(label) }));
  const idleOptions = [[30, '30 秒'], [60, '1 分钟'], [120, '2 分钟'], [300, '5 分钟'], [600, '10 分钟']].map(([value, label]) => ({ value: String(value), label: String(label) }));
  const goals = settings.readingGoals ?? { dailyMinutes: 0, weeklyDays: 0, yearlyBooks: 0 };
  const updateGoals = (patch: Partial<typeof goals>) => onSave({ readingGoals: { ...goals, ...patch } });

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
      <div className="setting-item setting-select"><div className="setting-label"><span>主题</span><small>界面与正文的整体配色</small></div><CustomSelect label="主题" value={settings.theme} options={themeOptions} onChange={value => onSave({ theme: value as ReaderSettings['theme'] })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>字号</span><small>正文字号，14–30 px</small></div><BigRange label="字号" value={settings.fontSize} min={14} max={30} valueText={`${settings.fontSize}px`} onChange={value => onSave({ fontSize: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>行距</span><small>行与行之间的距离</small></div><BigRange label="行距" value={settings.lineHeight} min={1.2} max={2.2} step={0.1} valueText={String(settings.lineHeight)} onChange={value => onSave({ lineHeight: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>段间距</span><small>段落之间的间距（EPUB/流式书籍）</small></div><BigRange label="段间距" value={settings.paragraphSpacing} min={0} max={2} step={0.1} valueText={String(settings.paragraphSpacing)} onChange={value => onSave({ paragraphSpacing: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>字重</span><small>正文字体笔画粗细</small></div><BigRange label="字重" value={settings.fontWeight} min={300} max={700} step={100} valueText={String(settings.fontWeight)} onChange={value => onSave({ fontWeight: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>左右边距</span><small>正文与屏幕左右边缘的留白</small></div><BigRange label="左右边距" value={settings.margin} min={0} max={64} step={2} valueText={`${settings.margin}px`} onChange={value => onSave({ margin: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>上边距</span><small>正文与页面上边缘的留白</small></div><BigRange label="上边距" value={settings.marginTop} min={0} max={80} step={2} valueText={`${settings.marginTop}px`} onChange={value => onSave({ marginTop: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>下边距</span><small>正文与页面下边缘的留白</small></div><BigRange label="下边距" value={settings.marginBottom} min={0} max={80} step={2} valueText={`${settings.marginBottom}px`} onChange={value => onSave({ marginBottom: value })} /></div>
      <ToggleRow label="首行缩进" hint="每段第一行缩进两字" checked={settings.indent} onChange={v => onSave({ indent: v })} />
      <ToggleRow label="连字符" hint="英文长单词在行尾自动断开" checked={settings.hyphenate} onChange={v => onSave({ hyphenate: v })} />
      <div className="setting-item setting-select"><div className="setting-label"><span>阅读模式</span><small>分页翻页或上下滚动</small></div><CustomSelect label="阅读模式" value={settings.flow} options={flowOptions} onChange={value => onSave({ flow: value as ReaderSettings['flow'] })} /></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>角标点击</span><small>EPUB 脚注/尾注角标的打开方式</small></div><CustomSelect label="角标点击" value={settings.footnoteAction} options={[{ value: 'jump', label: '跳转到注释' }, { value: 'popup', label: '原地弹出信息' }]} onChange={value => onSave({ footnoteAction: value as ReaderSettings['footnoteAction'] })} /></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>书籍名称来源</span><small>书架显示元数据书名或原始文件名</small></div><CustomSelect label="书籍名称来源" value={settings.bookInfoSource} options={[{ value: 'metadata', label: '元数据书名' }, { value: 'filename', label: '文件名' }]} onChange={value => onSave({ bookInfoSource: value as ReaderSettings['bookInfoSource'] })} /></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>正文字体</span><small>正文使用的字体</small></div><CustomSelect label="正文字体" value={fontValue} options={fontOptions} onChange={value => onSave({ fontFamily: value })} /></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>界面字体</span><small>菜单与按钮使用的字体</small></div><CustomSelect label="界面字体" value={uiFont} options={uiFontOptions} onChange={value => onSave({ uiFont: value })} /></div>
      <ToggleRow label="两端对齐" hint="每行左右两端对齐" checked={settings.justify} onChange={v => onSave({ justify: v })} />
      <ToggleRow label="翻页动画" hint="翻页时播放过渡动画" checked={settings.pageTurnAnimation} onChange={v => onSave({ pageTurnAnimation: v })} />
    </div>

    <div className="settings-card"><h3>页头页脚</h3>
      <PageChromeSettings settings={settings} onSave={onSave} />
    </div>

    <div className="settings-card"><h3>操控与墨水屏</h3>
      <ToggleRow label="点击翻页" hint="点击正文左右区域翻页，中间呼出工具" checked={settings.tapToTurn} onChange={v => onSave({ tapToTurn: v })} />
      <ToggleRow label="墨水屏适配" hint="分页、单栏、关闭动画与高亮底色" checked={settings.eink} onChange={v => onSave({ eink: v })} />
      <div className="setting-item setting-select"><div className="setting-label"><span>整页刷新</span><small>墨水屏下每隔几页全屏闪黑一次，清除残影</small></div><CustomSelect label="墨水屏刷新间隔" value={String(settings.einkRefreshEvery)} options={refreshOptions} onChange={value => onSave({ einkRefreshEvery: Number(value) })} /></div>
      <div className="setting-item setting-select"><div className="setting-label"><span>闲置暂停</span><small>长时间无操作后自动暂停阅读计时</small></div><CustomSelect label="闲置暂停" value={String(settings.idleTimeout)} options={idleOptions} onChange={value => onSave({ idleTimeout: Number(value) })} /></div>
    </div>

    <div className="settings-card goals-settings-card"><h3>阅读目标</h3>
      <p className="muted font-hint">目标只用于首页和统计页的进度提示，不发送提醒，也不会打断阅读；设为 0 即关闭。</p>
      <div className="setting-item setting-range"><div className="setting-label"><span>每日阅读分钟</span><small>当天有效阅读达到该分钟数</small></div><BigRange label="每日阅读分钟" value={goals.dailyMinutes} min={0} max={180} step={5} valueText={goals.dailyMinutes ? `${goals.dailyMinutes} 分钟` : '关闭'} onChange={value => updateGoals({ dailyMinutes: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>每周阅读天数</span><small>周一至周日中有效阅读（满 1 分钟）的天数</small></div><BigRange label="每周阅读天数" value={goals.weeklyDays} min={0} max={7} step={1} valueText={goals.weeklyDays ? `${goals.weeklyDays} 天` : '关闭'} onChange={value => updateGoals({ weeklyDays: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>每年读完书籍</span><small>自然年内标记为已读的书籍数量</small></div><BigRange label="每年读完书籍" value={goals.yearlyBooks} min={0} max={100} step={1} valueText={goals.yearlyBooks ? `${goals.yearlyBooks} 本` : '关闭'} onChange={value => updateGoals({ yearlyBooks: value })} /></div>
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
