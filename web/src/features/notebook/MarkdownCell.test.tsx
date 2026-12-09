import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import katex from 'katex';
import { describe, expect, it, vi } from 'vitest';
import { MarkdownCell } from '@/features/notebook/MarkdownCell';
import { MathSpan } from '@/features/notebook/MathSpan';

/**
 * The course material writes TeX two ways: the notebooks and problem
 * statements use `$...$`, the hand-written guides use `\\(...\\)` and
 * `\\[...\\]`. Both have to render, because half the formulas in the course
 * use the second convention and would otherwise appear as their source.
 */
describe('markdown formulas', () => {
  it('renders inline ${} through KaTeX instead of showing the source', async () => {
    const { container } = render(<MarkdownCell source={'到达服从参数为 $\\lambda$ 的泊松过程。'} />);
    const katex = await screen.findByText('λ', {}, { timeout: 5000 });
    expect(katex).toBeInTheDocument();
    expect(container.textContent).not.toContain('$');
    expect(container.textContent).not.toContain('\\lambda');
  });

  it('renders inline \\(\\) the same way', async () => {
    const { container } = render(
      <MarkdownCell source={'每列车需要 \\(n\\) 个工位，变量 \\(x_{ij} \\in \\{0,1\\}\\)。'} />,
    );
    expect(await screen.findByText('n', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(container.querySelector('.katex')).not.toBeNull();
    expect(container.textContent).not.toContain('\\(');
    expect(container.textContent).toContain('个工位');
  });

  it('renders display math written as \\[..\\] on its own lines', async () => {
    const { container } = render(
      <MarkdownCell
        source={'利用率定义为\n\\[\n\\rho_c=\\frac{\\text{serviceMean}}{\\text{arrivalMean}\\cdot c}.\n\\]\n其余照常。'}
      />,
    );
    expect(await screen.findByText('ρ', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(container.querySelector('.katex-display')).not.toBeNull();
    expect(container.textContent).not.toContain('\\[');
    expect(container.textContent).not.toContain('\\frac');
    expect(container.textContent).toContain('其余照常');
  });

  it('handles \\text{}, relations and braces in one formula', async () => {
    const { container } = render(
      <MarkdownCell source={'约束 $\\text{meanWip} \\ge \\text{meanQueue}$ 必须成立。'} />,
    );
    expect(await screen.findByText(/meanWip/, {}, { timeout: 5000 })).toBeInTheDocument();
    expect(container.textContent).toContain('必须成立');
    expect(container.querySelector('.katex')).not.toBeNull();
  });

  it('renders display math written as $$ on one line', async () => {
    const { container } = render(<MarkdownCell source={'$$x^2 + y^2$$'} />);
    expect(await screen.findByText('x', {}, { timeout: 5000 })).toBeInTheDocument();
    expect(container.querySelector('.katex-display')).not.toBeNull();
  });

  it('reuses KaTeX markup across mounts with distinct inline and display entries', () => {
    const tex = 'q^{127}';
    const renderMath = vi.spyOn(katex, 'renderToString');
    try {
      const first = render(<><MathSpan tex={tex} display /><MathSpan tex={tex} display={false} /></>);
      const display = first.container.children[0]!.innerHTML;
      const inline = first.container.children[1]!.innerHTML;
      expect(display).toContain('katex-display');
      expect(inline).not.toContain('katex-display');
      first.unmount();

      const repeated = render(<><MathSpan tex={tex} display={false} /><MathSpan tex={tex} display /></>);
      expect(repeated.container.children[0]!.innerHTML).toBe(inline);
      expect(repeated.container.children[1]!.innerHTML).toBe(display);
      expect(renderMath).toHaveBeenCalledTimes(2);
    } finally {
      renderMath.mockRestore();
    }
  });

  it('leaves a lone dollar sign alone', () => {
    const { container } = render(<MarkdownCell source={'单价 $ 5 元，没有闭合。'} />);
    expect(container.textContent).toContain('$');
    expect(container.querySelector('.katex')).toBeNull();
  });

  // The stock model writes its objective on its own line. A line-at-a-time
  // parser would render half a formula on each side of the split.
  it('renders a display formula spanning several lines', async () => {
    const source =
      '最小化期望持有与缺货成本：\n\n$$\n\\min \\sum_{s} p_s \\left[ c_h h_s + c_u u_s \\right]\n$$\n\n两项成本均为正。';
    const { container } = render(<MarkdownCell source={source} />);
    await waitFor(() => expect(container.querySelector('.katex-display')).not.toBeNull(), {
      timeout: 5000,
    });
    expect(container.textContent).not.toContain('$$');
    expect(container.textContent).not.toContain('\\sum_');
    expect(container.textContent).toContain('两项成本均为正');
  });

  it('renders subscripts that were typed as plain characters', async () => {
    // Before: "最小化 Σ_s p_s [c_h h_s+c_u u_s]" -- a subscript that is not a
    // subscript. The rendering has to be a real formula, not that string.
    const source = '最小化 $\\sum_{s} p_s \\left[ c_h h_s + c_u u_s \\right]$。';
    const { container } = render(<MarkdownCell source={source} />);
    await waitFor(() => expect(container.querySelector('.katex')).not.toBeNull(), {
      timeout: 5000,
    });
    expect(container.textContent).not.toContain('Σ_s');
  });

  it('renders semantic headings h1-h4 and router-aware internal links', () => {
    const { container } = render(
      <MemoryRouter>
        <MarkdownCell
          source={'# 一级\n## 二级\n### 三级\n#### 四级\n\n查看 [学习路径](/docs/learning-path) 与 [外部](https://example.com)。'}
        />
      </MemoryRouter>,
    );

    expect(container.querySelector('h1')).toHaveTextContent('一级');
    expect(container.querySelector('h2')).toHaveTextContent('二级');
    expect(container.querySelector('h3')).toHaveTextContent('三级');
    expect(container.querySelector('h4')).toHaveTextContent('四级');

    const internalLink = screen.getByRole('link', { name: '学习路径' });
    expect(internalLink).toHaveAttribute('href', '/docs/learning-path');
    expect(internalLink).not.toHaveAttribute('target');

    const externalLink = screen.getByRole('link', { name: '外部' });
    expect(externalLink).toHaveAttribute('href', 'https://example.com');
    expect(externalLink).toHaveAttribute('target', '_blank');

    // Fallback outside Router context must also render without crashing.
    const standalone = render(<MarkdownCell source={'[指南](/docs/student-guide)'} />);
    expect(standalone.getByRole('link', { name: '指南' })).toHaveAttribute('href', '/docs/student-guide');
  });

  it('renders horizontal rules instead of literal hyphens and styles blockquotes', () => {
    const { container } = render(<MarkdownCell source={'第一段\n\n---\n\n> 重点提示内容'} />);
    expect(container.querySelector('hr')).not.toBeNull();
    expect(container.querySelector('blockquote')).toHaveTextContent('重点提示内容');
    expect(container.textContent).not.toContain('---');
  });

  it('groups consecutive blockquote lines, applies table alignment, and shows fence language tag', () => {
    const { container } = render(
      <MarkdownCell
        source={[
          '> 第一行提示',
          '> 第二行补充',
          '',
          '| 维度 | 权重 | 状态 |',
          '| --- | ---: | :---: |',
          '| 格式 | 10 | 通过 |',
          '',
          '```python',
          'x = 1',
          '```',
        ].join('\n')}
      />,
    );

    const quotes = container.querySelectorAll('blockquote');
    expect(quotes).toHaveLength(1);
    expect(quotes[0]).toHaveTextContent('第一行提示');
    expect(quotes[0]).toHaveTextContent('第二行补充');

    const headers = container.querySelectorAll('th');
    expect(headers[0]).toHaveClass('text-left');
    expect(headers[1]).toHaveClass('text-right');
    expect(headers[2]).toHaveClass('text-center');

    expect(screen.getByText('python')).toBeInTheDocument();
    expect(container.querySelector('pre code')).toHaveTextContent('x = 1');
  });
});
