import { useEffect, useState } from 'react';
import type { FontEntry, ReaderSettings } from './types';
import { FONT_ACCEPT, ensureFontReady, fontStack, importFontFile, isFontReady, removeFont } from './lib/fonts';
import { formatBytes } from './lib/util';
import { confirmDialog } from './Dialog';
import { CustomSelect } from './CustomSelect';
import { BigRange } from './BigRange';
import './settings.css';

export type SettingsSection = 'preferences' | 'goals' | 'fonts';

interface Props {
  section?: SettingsSection;
  settings: ReaderSettings;
  fonts: FontEntry[];
  onSave: (patch: Partial<ReaderSettings>) => void;
  onFontsChanged: () => Promise<void>;
  notify: (message: string) => void;
}

export function Settings({ section = 'preferences', settings, fonts, onSave, onFontsChanged, notify }: Props) {
  const [fontError, setFontError] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewStatus, setPreviewStatus] = useState<Record<string, 'loading' | 'ready' | 'error'>>({});
  const uiFont = settings.uiFont && settings.uiFont !== 'default' ? settings.uiFont : 'default';
  const uiFontOptions = [{ value: 'default', label: '跟随系统' }, ...fonts.map(font => ({ value: font.family, label: font.name }))];
  const idleOptions = [[30, '30 秒'], [60, '1 分钟'], [120, '2 分钟'], [300, '5 分钟'], [600, '10 分钟']].map(([value, label]) => ({ value: String(value), label: String(label) }));
  const goals = settings.readingGoals ?? { dailyMinutes: 0, weeklyDays: 0, yearlyBooks: 0 };
  const updateGoals = (patch: Partial<typeof goals>) => onSave({ readingGoals: { ...goals, ...patch } });

  useEffect(() => {
    if (section !== 'fonts') return;
    let cancelled = false;
    const states: Record<string, 'loading' | 'ready' | 'error'> = {};
    for (const font of fonts) states[font.id] = isFontReady(font.family) ? 'ready' : 'loading';
    setPreviewStatus(states);
    const pending = fonts.filter(font => !isFontReady(font.family));
    const load = async () => {
      let index = 0;
      const worker = async () => {
        while (!cancelled && index < pending.length) {
          const font = pending[index++];
          await ensureFontReady(font.family);
          if (cancelled) return;
          setPreviewStatus(current => ({ ...current, [font.id]: isFontReady(font.family) ? 'ready' : 'error' }));
        }
      };
      await Promise.all([worker(), worker()]);
    };
    void load();
    return () => { cancelled = true; };
  }, [section, fonts]);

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

  const heading = section === 'goals' ? '阅读目标' : section === 'fonts' ? '字体管理' : '阅读偏好';
  const subtitle = section === 'goals'
    ? '目标只用于首页与统计页的进度提示，不发送提醒，也不会打断阅读。'
    : section === 'fonts'
      ? '导入的字体可用于阅读器正文和界面。'
      : '这里只保留无法在阅读界面快速调整的偏好；外观、排版、翻页和墨水屏请在阅读中调整。';

  return <section className="page-content narrow settings-page">
    <div className="page-heading"><div><h1>{heading}</h1><p className="muted">{subtitle}</p></div></div>

    {section === 'preferences' && <>
      <div className="settings-card"><h3>书籍与计时</h3>
        <div className="setting-item setting-select"><div className="setting-label"><span>书籍名称来源</span><small>书架显示元数据书名或原始文件名</small></div><CustomSelect label="书籍名称来源" value={settings.bookInfoSource} options={[{ value: 'metadata', label: '元数据书名' }, { value: 'filename', label: '文件名' }]} onChange={value => onSave({ bookInfoSource: value as ReaderSettings['bookInfoSource'] })} /></div>
        <div className="setting-item setting-select"><div className="setting-label"><span>闲置暂停</span><small>长时间无操作后自动暂停阅读计时</small></div><CustomSelect label="闲置暂停" value={String(settings.idleTimeout)} options={idleOptions} onChange={value => onSave({ idleTimeout: Number(value) })} /></div>
      </div>
      <div className="settings-card"><p className="muted font-hint">阅读主题、字号、字体、间距、边距、缩进、对齐、翻页和墨水屏等，请在阅读中轻点正文中间，再从「显示」或「更多设置」调整。</p></div>
    </>}

    {section === 'goals' && <div className="settings-card goals-settings-card"><h3>目标设置</h3>
      <p className="muted font-hint">设为 0 即关闭对应目标。</p>
      <div className="setting-item setting-range"><div className="setting-label"><span>每日阅读分钟</span><small>当天有效阅读达到该分钟数</small></div><BigRange label="每日阅读分钟" value={goals.dailyMinutes} min={0} max={180} step={5} valueText={goals.dailyMinutes ? `${goals.dailyMinutes} 分钟` : '关闭'} onChange={value => updateGoals({ dailyMinutes: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>每周阅读天数</span><small>周一至周日中有效阅读（满 1 分钟）的天数</small></div><BigRange label="每周阅读天数" value={goals.weeklyDays} min={0} max={7} step={1} valueText={goals.weeklyDays ? `${goals.weeklyDays} 天` : '关闭'} onChange={value => updateGoals({ weeklyDays: value })} /></div>
      <div className="setting-item setting-range"><div className="setting-label"><span>每年读完书籍</span><small>自然年内标记为已读的书籍数量</small></div><BigRange label="每年读完书籍" value={goals.yearlyBooks} min={0} max={100} step={1} valueText={goals.yearlyBooks ? `${goals.yearlyBooks} 本` : '关闭'} onChange={value => updateGoals({ yearlyBooks: value })} /></div>
    </div>}

    {section === 'fonts' && <>
      <div className="settings-card"><h3>界面字体</h3>
        <div className="setting-item setting-select"><div className="setting-label"><span>界面字体</span><small>菜单与按钮使用的字体</small></div><CustomSelect label="界面字体" value={uiFont} options={uiFontOptions} onChange={value => onSave({ uiFont: value })} /></div>
      </div>
      <div className="settings-card"><h3>自定义字体</h3>
        <p className="muted font-hint">支持 TTF / OTF / WOFF / WOFF2，单个文件不超过 12MB。字体文件会保存在本机并随账号同步。</p>
        <div className="font-upload"><label className="import-button">＋ 导入字体<input type="file" accept={FONT_ACCEPT} disabled={busy} onChange={e => { const file = e.target.files?.[0]; e.target.value = ''; void uploadFont(file); }} /></label></div>
        {fontError && <p className="error-text" role="alert">{fontError}</p>}
        {!fonts.length ? <p className="muted font-empty">还没有上传字体，导入后会出现在阅读器的正文字体与界面字体中。</p> : <ul className="font-list">{fonts.map(font => <li key={font.id}>
          <div>
            <strong className="font-name-preview" style={{ fontFamily: fontStack(font.family) }}>{font.name}</strong>
            <small>{formatBytes(font.size)} · {font.fileName}{previewStatus[font.id] === 'loading' ? ' · 预览加载中…' : previewStatus[font.id] === 'error' ? ' · 无法加载字体预览' : ''}</small>
          </div>
          <button className="tiny-button font-remove" disabled={busy} onClick={() => void dropFont(font)}>删除</button>
        </li>)}</ul>}
      </div>
    </>}
  </section>;
}
