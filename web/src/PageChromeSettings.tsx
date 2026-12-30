import type { PageChromeConfig, PageChromeToken, ReaderSettings } from './types';
import { CustomSelect } from './CustomSelect';

export const PAGE_CHROME_LABELS: Record<PageChromeToken, string> = {
  none: '无',
  title: '书名',
  chapter: '章节',
  page: '页码',
  progress: '进度',
  time: '当前时间',
  battery: '电量',
};

const TOKENS = Object.keys(PAGE_CHROME_LABELS) as PageChromeToken[];
const SLOTS = [['left', '左侧'], ['center', '中部'], ['right', '右侧']] as const;

function SlotSelect({ label, value, onChange }: { label: string; value: PageChromeToken; onChange: (value: PageChromeToken) => void }) {
  return <label className="page-chrome-slot">
    <span>{label}</span>
    <CustomSelect label={label} value={value} options={TOKENS.map(token => ({ value: token, label: PAGE_CHROME_LABELS[token] }))}
      onChange={next => onChange(next as PageChromeToken)} />
  </label>;
}

export function PageChromeSettings({ settings, onSave }: {
  settings: ReaderSettings;
  onSave: (patch: Partial<ReaderSettings>) => void;
}) {
  const renderBlock = (name: '页头' | '页脚', key: 'pageHeader' | 'pageFooter', config: PageChromeConfig) => <div className="page-chrome-block">
    <div className="page-chrome-title">
      <strong>{name}</strong>
      <label className="page-chrome-show">
        <input type="checkbox" aria-label={`显示${name}`} checked={config.show} onChange={event => onSave({ [key]: { ...config, show: event.target.checked } })} />
        <span>显示</span>
      </label>
    </div>
    <div className="page-chrome-slots">
      {SLOTS.map(([slot, label]) => <SlotSelect key={slot} label={`${name}${label}`} value={config[slot]}
        onChange={value => onSave({ [key]: { ...config, [slot]: value } })} />)}
    </div>
  </div>;
  return <div className="page-chrome-settings">
    {renderBlock('页头', 'pageHeader', settings.pageHeader)}
    {renderBlock('页脚', 'pageFooter', settings.pageFooter)}
    <p className="page-chrome-hint">页头页脚独立于顶栏显示；时间每分钟更新，电量取决于浏览器是否支持 Battery API。</p>
  </div>;
}
