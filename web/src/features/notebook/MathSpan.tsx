import { memo } from 'react';
import katex from 'katex';
import 'katex/dist/katex.min.css';
import './math.css';

const MAX_CACHE_ENTRIES = 500;
const renderCache = new Map<string, string>();

/**
 * One formula, rendered by KaTeX.
 *
 * This module is loaded lazily (see MarkdownCell) so the KaTeX bundle and its
 * fonts are only fetched by pages that actually contain math. Most of the
 * course material has none.
 *
 * The strict: 'ignore' setting suppresses strictness warnings for course TeX.
 * With trust: false, KaTeX blocks commands that require trusted input.
 */
export const MathSpan = memo(function MathSpan({ tex, display }: { tex: string; display: boolean }) {
  const key = `${display ? 'D' : 'I'}:${tex}`;
  let html = renderCache.get(key);
  if (html === undefined) {
    html = katex.renderToString(tex, {
      displayMode: display,
      throwOnError: false,
      strict: 'ignore',
      trust: false,
      output: 'html',
    });
    if (renderCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = renderCache.keys().next();
      if (!oldest.done) renderCache.delete(oldest.value);
    }
    renderCache.set(key, html);
  }

  if (display) {
    // leading-none matters: the block inherits the prose line-height, and a
    // 45px formula in a 77px box reads as a gap above and below the formula
    // rather than as spacing around it.
    return (
      <span
        className="my-3 block overflow-x-auto text-center leading-none"
        dangerouslySetInnerHTML={{ __html: html }}
      />
    );
  }
  return <span className="align-baseline" dangerouslySetInnerHTML={{ __html: html }} />;
});

export default MathSpan;
