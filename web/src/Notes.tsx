import { liveQuery } from 'dexie';
import { useEffect, useMemo, useState } from 'react';
import { strToU8, zipSync } from 'fflate';
import { db, deleteAnnotation, deleteBookmark } from './lib/db';
import type { Annotation, Book, Bookmark, PdfLocator, ReaderSettings } from './types';
import { dayKey } from './lib/util';
import { confirmDialog } from './Dialog';
import { ActionsMenu, useIsMobile } from './ActionsMenu';
import { Icon } from './Icon';
import { CustomSelect } from './CustomSelect';
import { shareCard } from './lib/shareCard';
import './notes.css';

type NoteKind = 'all' | 'mark' | 'note' | 'bookmark';

interface NoteRow {
  key: string;
  kind: 'mark' | 'note' | 'bookmark';
  bookId: string;
  text: string;
  note?: string;
  chapter?: string;
  percent?: number;
  createdAt: number;
  source: Annotation | Bookmark;
}

function escapeCell(value: string | undefined): string {
  return (value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

/** Build a Markdown export of the provided notes. */
export function notesToMarkdown(rows: NoteRow[], books: Book[]): string {
  const titles = new Map(books.map(b => [b.id, b.title]));
  const byBook = new Map<string, NoteRow[]>();
  for (const row of rows) {
    if (!byBook.has(row.bookId)) byBook.set(row.bookId, []);
    byBook.get(row.bookId)!.push(row);
  }
  const lines: string[] = ['# iRead 笔记导出', ''];
  for (const [bookId, items] of byBook) {
    lines.push(`## 《${titles.get(bookId) || '未知书籍'}》`, '');
    for (const item of items.sort((a, b) => a.createdAt - b.createdAt)) {
      const label = item.kind === 'bookmark' ? '书签' : item.kind === 'note' ? '笔记' : '划线';
      const meta = [label, item.chapter, item.percent != null ? `${Math.round(item.percent * 100)}%` : '', new Date(item.createdAt).toLocaleString('zh-CN')]
        .filter(Boolean).join(' · ');
      lines.push(`- **${meta}**`);
      if (item.text) lines.push(`  > ${item.text.replace(/\r?\n/g, '\n  > ')}`);
      if (item.note && item.note !== item.text) lines.push(`  - 想法：${item.note.replace(/\r?\n/g, ' ')}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

/** Export CSV of the notes. Header kept English for spreadsheet portability. */
export function notesToCsv(rows: NoteRow[], books: Book[]): string {
  const titles = new Map(books.map(b => [b.id, b.title]));
  const quote = (v: string) => `"${v.replace(/"/g, '""')}"`;
  const lines = ['book,kind,chapter,percent,createdAt,text,note'];
  for (const r of rows) {
    lines.push([titles.get(r.bookId) || '', r.kind, r.chapter || '', r.percent != null ? String(r.percent) : '',
      new Date(r.createdAt).toISOString(), r.text || '', r.note || ''].map(quote).join(','));
  }
  return lines.join('\n');
}

/** Export the current selection as machine-readable JSON. */
export function notesToJson(rows: NoteRow[], books: Book[]): string {
  const titles = new Map(books.map(b => [b.id, b.title]));
  return JSON.stringify({
    exportedAt: new Date().toISOString(),
    notes: rows.map(r => ({
      kind: r.kind,
      bookId: r.bookId,
      bookTitle: titles.get(r.bookId) || '',
      chapter: r.chapter || '',
      percent: r.percent ?? null,
      createdAt: r.createdAt,
      createdAtText: new Date(r.createdAt).toISOString(),
      text: r.text,
      note: r.note || '',
    })),
  }, null, 2);
}

function safeFileName(name: string) {
  return name.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 80) || '未知书籍';
}

/** Build an Obsidian-friendly vault: one Markdown file per book plus an index. */
export function notesToObsidianZip(rows: NoteRow[], books: Book[]): Uint8Array {
  const titles = new Map(books.map(book => [book.id, book]));
  const byBook = new Map<string, NoteRow[]>();
  for (const row of rows) {
    if (!byBook.has(row.bookId)) byBook.set(row.bookId, []);
    byBook.get(row.bookId)!.push(row);
  }
  const files: Record<string, Uint8Array> = {};
  const used = new Set<string>();
  for (const [bookId, items] of byBook) {
    const book = titles.get(bookId);
    const title = book?.title || '未知书籍';
    let name = safeFileName(title);
    if (used.has(name)) name = `${name}-${bookId.slice(-4)}`;
    used.add(name);
    const lines = [
      '---',
      `title: ${JSON.stringify(title)}`,
      `author: ${JSON.stringify(book?.author || '未知作者')}`,
      `bookId: ${JSON.stringify(bookId)}`,
      `exportedAt: ${JSON.stringify(new Date().toISOString())}`,
      'tags: [iRead]',
      '---',
      '',
      `# ${title}`,
      '',
    ];
    for (const item of items.sort((a, b) => a.createdAt - b.createdAt)) {
      const label = item.kind === 'bookmark' ? '书签' : item.kind === 'note' ? '想法' : '划线';
      const source = item.source;
      const location = source.locator ? `第 ${source.locator.page + 1} 页` : '';
      lines.push(`## ${label} · ${new Date(item.createdAt).toLocaleDateString('zh-CN')}`, '');
      const meta = [item.chapter, location, item.percent != null ? `${Math.round(item.percent * 100)}%` : ''].filter(Boolean).join(' · ');
      if (meta) lines.push(`> ${meta}`, '');
      if (item.text) lines.push(item.text.replace(/\r?\n/g, '  \n'), '');
      if (item.note && item.note !== item.text) lines.push(`**想法**：${item.note}`, '');
    }
    files[`books/${name}.md`] = strToU8(lines.join('\n'));
  }
  files['README.md'] = strToU8([
    '# iRead 笔记库',
    '',
    `导出时间：${new Date().toLocaleString('zh-CN')}`,
    `包含 ${rows.length} 条笔记、划线、想法和书签。`,
    '',
    '将 `books/` 目录复制到 Obsidian 库中即可使用。',
  ].join('\n'));
  return zipSync(files, { level: 6 });
}

export function Notes({ books, theme, onOpen }: {
  books: Book[];
  theme?: ReaderSettings['theme'];
  /** Open the book at the annotation/bookmark position. */
  onOpen?: (bookId: string, anchor: { cfi?: string; fraction?: number; locator?: PdfLocator }) => void;
}) {
  const [rows, setRows] = useState<NoteRow[] | null>(null);
  const [kind, setKind] = useState<NoteKind>('all');
  const [bookId, setBookId] = useState('all');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState('');
  const [failed, setFailed] = useState(false);
  const mobile = useIsMobile();
  const bookIds = books.map(b => b.id).join(',');

  useEffect(() => {
    const sub = liveQuery(async () => {
      const [anns, bms] = await Promise.all([
        db.annotations.filter(a => !a.deleted).toArray(),
        db.bookmarks.filter(b => !b.deleted).toArray(),
      ]);
      const out: NoteRow[] = [];
      for (const a of anns) {
        out.push({
          key: a.id, kind: a.type === 'note' ? 'note' : 'mark', bookId: a.bookId, text: a.text,
          note: a.note, chapter: a.chapter, percent: a.percent, createdAt: a.createdAt, source: a,
        });
      }
      for (const b of bms) {
        out.push({
          key: b.id, kind: 'bookmark', bookId: b.bookId, text: b.text || '', chapter: b.chapter,
          percent: b.fraction, createdAt: b.createdAt, source: b,
        });
      }
      return out.sort((a, b) => b.createdAt - a.createdAt);
    }).subscribe({ next: setRows, error: () => setFailed(true) });
    return () => sub.unsubscribe();
  }, []);

  const titles = useMemo(() => new Map(books.map(b => [b.id, b.title])), [books]);
  const shown = (rows ?? []).filter(r =>
    (kind === 'all' || r.kind === kind) && (bookId === 'all' || r.bookId === bookId) &&
    (!query.trim() || `${r.text}\n${r.note ?? ''}\n${r.chapter ?? ''}`.toLowerCase().includes(query.trim().toLowerCase())));

  const download = (name: string, content: BlobPart | Uint8Array, type: string, message = `已导出 ${shown.length} 条笔记`) => {
    const url = URL.createObjectURL(new Blob([content as BlobPart], { type }));
    const a = document.createElement('a');
    a.href = url; a.download = name; a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    setNotice(message);
  };

  const remove = async (row: NoteRow) => {
    if (!await confirmDialog({
      title: '删除笔记',
      message: '确定删除这条笔记吗？此操作会同步到其他设备。',
      confirmText: '删除',
      danger: true,
    })) return;
    try {
      if (row.kind === 'bookmark') await deleteBookmark(row.key);
      else await deleteAnnotation(row.key);
    } catch { setFailed(true); }
  };
  const share = async (row: NoteRow) => {
    const book = books.find(item => item.id === row.bookId);
    const source = row.source;
    const label = row.kind === 'bookmark' ? '书签' : row.kind === 'note' ? '想法' : '书摘';
    const location = source.locator ? `第 ${source.locator.page + 1} 页` : row.chapter || (row.percent != null ? `${Math.round(row.percent * 100)}%` : undefined);
    const result = await shareCard({
      title: book?.title || '未知书籍', author: book?.author, cover: book?.cover,
      text: row.text || row.note || row.chapter || '书签', note: row.note, label, location,
      date: row.createdAt, color: (source as Annotation).color,
    }, theme);
    if (result === 'downloaded') setNotice('已生成分享卡片');
    else if (result === 'shared') setNotice('已打开系统分享');
  };
  const locate = (row: NoteRow) => {
    if (!onOpen) return;
    if (row.kind === 'bookmark') onOpen(row.bookId, { fraction: row.percent, locator: row.source.locator });
    else {
      const mark = row.source as Annotation;
      onOpen(row.bookId, { cfi: mark.cfi || undefined, fraction: row.percent, locator: mark.locator });
    }
  };
  const exportItems = [
    {
      label: '导出 Markdown', hint: shown.length ? '导出当前筛选结果' : '当前筛选没有可导出的笔记',
      icon: <Icon name="download" size={18} />, disabled: !shown.length,
      onSelect: () => download('iread-notes.md', notesToMarkdown(shown, books), 'text/markdown;charset=utf-8'),
    },
    {
      label: '导出 CSV', hint: shown.length ? '导出当前筛选结果' : '当前筛选没有可导出的笔记',
      icon: <Icon name="download" size={18} />, disabled: !shown.length,
      onSelect: () => download('iread-notes.csv', notesToCsv(shown, books), 'text/csv;charset=utf-8'),
    },
    {
      label: '导出 JSON', hint: shown.length ? '导出当前筛选结果' : '当前筛选没有可导出的笔记',
      icon: <Icon name="download" size={18} />, disabled: !shown.length,
      onSelect: () => download('iread-notes.json', notesToJson(shown, books), 'application/json;charset=utf-8'),
    },
    {
      label: '导出 Obsidian 库', hint: shown.length ? '每本书生成一个 Markdown，打包为 zip' : '当前筛选没有可导出的笔记',
      icon: <Icon name="download" size={18} />, disabled: !shown.length,
      onSelect: () => download(`iread-obsidian-${dayKey(Date.now())}.zip`, notesToObsidianZip(shown, books), 'application/zip', '已导出 Obsidian 库'),
    },
  ];

  return <section className="page-content notes-page">
    <div className="page-heading"><div><h1>我的笔记</h1>
      <p className="muted">共 {rows?.length ?? 0} 条 · 划线、想法与书签集中在这里</p></div>
      {mobile ? <ActionsMenu label="笔记操作" title="笔记操作" sections={[{ title: '导出', items: exportItems }]} /> : <div className="notes-export">
        <button disabled={!shown.length} onClick={() => exportItems[0].onSelect()}>导出 Markdown</button>
        <button disabled={!shown.length} onClick={() => exportItems[1].onSelect()}>导出 CSV</button>
        <button disabled={!shown.length} onClick={() => exportItems[2].onSelect()}>导出 JSON</button>
        <button disabled={!shown.length} onClick={() => exportItems[3].onSelect()}>导出 Obsidian</button>
      </div>}
    </div>
    <div className="notes-toolbar">
      <input className="search" aria-label="搜索笔记内容" value={query} onChange={e => setQuery(e.target.value)} placeholder="搜索笔记、划线或章节…" />
      <CustomSelect label="按书籍筛选" value={bookId} options={[
        { value: 'all', label: '全部书籍' }, ...books.map(book => ({ value: book.id, label: book.title })),
      ]} onChange={setBookId} />
      <div className="filter-tabs">{(['all', 'mark', 'note', 'bookmark'] as NoteKind[]).map(k =>
        <button key={k} className={kind === k ? 'active' : ''} aria-pressed={kind === k} onClick={() => setKind(k)}>
          {{ all: '全部', mark: '划线', note: '笔记', bookmark: '书签' }[k]}
        </button>)}</div>
    </div>
    {failed && <p role="alert">无法读取或保存笔记，请重试。</p>}
    {notice && <p role="status" className="notes-notice">{notice}</p>}
    {rows === null ? <p className="muted">正在读取笔记…</p> : !shown.length ? <div className="empty-state"><h3>{rows.length ? '没有符合条件的笔记' : '还没有笔记'}</h3><p>{rows.length ? '换个关键词或筛选条件试试。' : '阅读时选中一段文字划线，或者在阅读工具里写下想法。'}</p></div> :
      <ul className="notes-list">{shown.map(r => <li key={r.key} className="note-item" data-kind={r.kind} data-color={r.kind === 'bookmark' ? undefined : (r.source as Annotation).color}>
        <div className="note-meta"><span className="note-kind">{{ mark: '划线', note: '笔记', bookmark: '书签' }[r.kind]}</span>
          <span className="note-book">{titles.get(r.bookId) || '未知书籍'}</span>
          {r.chapter && <span>{r.chapter}</span>}
          {r.percent != null && <span>{Math.round(r.percent * 100)}%</span>}
          <span>{dayKey(r.createdAt)}</span>
          <span className="note-actions">
            {onOpen && <button className="note-locate" onClick={() => locate(r)}>查看原文</button>}
            <button onClick={() => void share(r)}>分享</button>
            <button aria-label="删除笔记" onClick={() => void remove(r)}>删除</button>
          </span></div>
        {r.text && <blockquote>{r.text}</blockquote>}
        {r.note && r.note !== r.text && <p className="note-thought">{r.note}</p>}
      </li>)}</ul>}
  </section>;
}
