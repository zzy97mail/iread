import { useEffect, useRef, useState } from 'react';
import { textAnchor } from './lib/textAnchors';

export type SearchView = {
  book: { sections: { createDocument?(): Promise<Document> | Document }[] };
  getCFI(index: number, range: Range): string;
};
export type SearchHit = { anchor: string; before: string; match: string; after: string };
export type FixedSearchResult = { hits: SearchHit[]; skipped: number };
const limit = 100;

// Match literal text even across inline tags; map the endpoints back to DOM offsets.
function* matches(parts: string[], query: string, anchor: (i: number, a: number, j: number, b: number) => string) {
  const text = parts.join('');
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  let i = 0, base = 0;
  for (const result of text.matchAll(pattern)) {
    const start = result.index, end = start + result[0].length;
    while (start >= base + parts[i].length) base += parts[i++].length;
    const left = i, offset = start - base;
    while (end > base + parts[i].length) base += parts[i++].length;
    yield { anchor: anchor(left, offset, i, end - base), before: text.slice(Math.max(0, start - 26), start),
      match: result[0], after: text.slice(end, end + 26) };
  }
}

function* sectionMatches(doc: Document, query: string, view: SearchView, index: number) {
  const walker = doc.createTreeWalker(doc.body ?? doc.documentElement, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_CDATA_SECTION);
  const nodes: Node[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    if (node.nodeValue && !node.parentElement?.closest('script,style,noscript,template')) nodes.push(node);
  }
  yield* matches(nodes.map(node => node.nodeValue!), query, (i, a, j, b) => {
    const range = doc.createRange();
    range.setStart(nodes[i], a);
    range.setEnd(nodes[j], b);
    return view.getCFI(index, range);
  });
}

export function BookSearch({ pre, view, search, jump }: {
  pre: HTMLPreElement | null; view: SearchView | null; jump: (anchor: string) => void;
  /** Fixed-layout books (PDF) provide their own page-by-page search. */
  search?: (term: string, isCancelled: () => boolean, onProgress: (message: string) => void) => Promise<FixedSearchResult>;
}) {
  const [query, setQuery] = useState('');
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [status, setStatus] = useState('');
  const job = useRef(0);
  useEffect(() => () => { job.current++; }, []);
  const run = async () => {
    const term = query.trim();
    if (!term) return;
    const token = ++job.current;
    const found: SearchHit[] = [];
    let skipped = 0;
    setHits([]);
    setStatus('正在查找…');
    const collect = (iterator: Generator<SearchHit>) => {
      for (const hit of iterator) {
        found.push(hit);
        if (found.length > limit) break;
      }
    };
    if (pre) collect(matches([pre.textContent ?? ''], term, (_, a, __, b) => textAnchor(a, b)));
    if (search) {
      try {
        const result = await search(term, () => token !== job.current, setStatus);
        if (token !== job.current) return;
        found.push(...result.hits);
        skipped += result.skipped;
      } catch { skipped++; }
    } else if (view) {
      const sections = view.book.sections;
      for (const [i, section] of sections.entries()) {
        if (token !== job.current) return;
        try {
          const doc = await section.createDocument?.();
          if (token !== job.current) return;
          if (doc) collect(sectionMatches(doc, term, view, i));
          else skipped++;
        } catch { skipped++; }
        if (found.length > limit) break;
        if (i % 8 === 0) {
          setStatus(`正在查找 ${i + 1} / ${sections.length}`);
          await new Promise(resolve => setTimeout(resolve, 0));
        }
      }
    }
    if (token !== job.current) return;
    setHits(found.slice(0, limit));
    setStatus((found.length > limit ? `仅显示前 ${limit} 处` : found.length ? `找到 ${found.length} 处` : '未找到匹配内容') +
      (skipped ? (search ? `，跳过 ${skipped} 页（可能是扫描版 PDF 或无文本层）` : `，跳过 ${skipped} 个无法读取的章节`) : ''));
  };
  return <section className="book-search">
    <form onSubmit={event => { event.preventDefault(); void run(); }}>
      <input aria-label="书内搜索" placeholder="搜索本书正文" type="search" maxLength={128} value={query}
        onChange={e => { job.current++; setQuery(e.target.value); setHits([]); setStatus(''); }} />
      <button disabled={!query.trim()}>查找</button>
    </form>
    <small role="status">{status}</small>
    {hits.map(hit => <button key={hit.anchor} className="search-hit" onClick={() => jump(hit.anchor)}>
      {hit.before}<mark>{hit.match}</mark>{hit.after}
    </button>)}
  </section>;
}
