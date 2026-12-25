import { fireEvent, render } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MarkdownView } from './MarkdownView';

const DECISION = [
  '### Decision 1: Which store?',
  '**Background:** Two stores exist.',
  '**Premises:** one line `choice`',
  '',
  '| # | What happens | Example | Cost |',
  '|---|---|---|---|',
  '| 1 | Keep it | a \\| b | none |',
  '| 2 | Need more info | — | — |',
  '',
  '**My pick:** 1. Least mechanism.',
  '**Where this comes from:** `x.py:1` — a reference',
].join('\n');

const content = (c: HTMLElement) => c.querySelector('.cm-content') as HTMLElement;

describe('MarkdownView', () => {
  test('shows the heading, the table and the closing lines in order, as rendered text', () => {
    const { container } = render(<MarkdownView text={DECISION} />);
    const shown = content(container).textContent ?? '';
    const at = ['Which store?', 'Background:', 'Premises:', 'Keep it', 'My pick:', 'Where this comes from:'].map((s) => shown.indexOf(s));
    expect(at.every((n) => n >= 0)).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    expect(shown).not.toContain('###');
    // jsdom has no layout, so only the first lines of a long text are in CodeMirror's viewport and styled; the rest is checked for order only.
    expect(shown.slice(0, shown.indexOf('Keep it'))).not.toContain('**');
  });

  test('a table shows as a plain table with its cells, escaped pipe included', () => {
    const { container } = render(<MarkdownView text={DECISION} />);
    const table = container.querySelector('table.cm-table') as HTMLTableElement;
    expect(table).not.toBeNull();
    expect(Array.from(table.querySelectorAll('th')).map((c) => c.textContent)).toEqual(['#', 'What happens', 'Example', 'Cost']);
    expect(table.querySelectorAll('tbody tr')).toHaveLength(2);
    expect(table.textContent).toContain('a | b');
    expect(container.querySelector('.cm-table-editable')).toBeNull();
  });

  test('the view is not editable and typing in it changes nothing', () => {
    const { container } = render(<MarkdownView text="Hello **world**" />);
    const c = content(container);
    expect(c.getAttribute('contenteditable')).toBe('false');
    const before = c.textContent;
    fireEvent.keyDown(c, { key: 'a' });
    fireEvent(c, new InputEvent('beforeinput', { data: 'x', inputType: 'insertText', bubbles: true, cancelable: true }));
    fireEvent.paste(c, { clipboardData: { getData: () => 'pasted' } });
    expect(c.textContent).toBe(before);
    expect(c.textContent).not.toContain('pasted');
  });

  test('Markdown source is not revealed, with no caret to reveal it', () => {
    const { container } = render(<MarkdownView text={'a **b** c\nnext'} />);
    const c = content(container);
    fireEvent.mouseDown(c);
    fireEvent.click(c);
    expect(c.textContent).toContain('a b c');
    expect(c.textContent).not.toContain('**b**');
  });

  test('a script element shows as characters and creates no element', () => {
    const { container } = render(<MarkdownView text={'before <script>alert(1)</script> after'} />);
    expect(container.querySelector('script')).toBeNull();
    expect(content(container).textContent).toContain('<script>alert(1)</script>');
  });

  test('an image or anchor tag in the text shows as characters too', () => {
    const { container } = render(<MarkdownView text={'<img src=x onerror=alert(1)> <a href="javascript:alert(1)">z</a>'} />);
    expect(container.querySelector('img')).toBeNull();
    expect(content(container).textContent).toContain('<img src=x onerror=alert(1)>');
  });

  test('an insertion tag shows as characters too, with no insertion mark, in text and in a table', () => {
    const { container } = render(<MarkdownView text={'a <ins>b</ins> c\n\n| x |\n|---|\n| <ins>y</ins> |\n'} />);
    expect(content(container).textContent).toContain('a <ins>b</ins> c');
    expect(content(container).textContent).toContain('<ins>y</ins>');
    expect(container.querySelector('.cm-ins, ins')).toBeNull();
  });

  test('new text replaces the old text', () => {
    const { container, rerender } = render(<MarkdownView text="first" />);
    rerender(<MarkdownView text="second" />);
    expect(content(container).textContent).toBe('second');
    expect(container.querySelectorAll('.cm-editor')).toHaveLength(1);
  });

  test('empty text shows nothing, not the editor placeholder', () => {
    const { container } = render(<MarkdownView text="" />);
    expect(container.textContent).toBe('');
  });

  test('unmounting removes the editor', () => {
    const { container, unmount } = render(<MarkdownView text="x" />);
    expect(container.querySelector('.cm-editor')).not.toBeNull();
    unmount();
    expect(document.querySelector('.cm-editor')).toBeNull();
  });

  test('no second Markdown renderer is a dependency', () => {
    const pkg = JSON.parse(readFileSync(join(process.cwd(), 'package.json'), 'utf8'));
    const names = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    const added = names.filter((n) => /markdown-it|marked|remark|react-markdown|showdown|micromark|mdast|rehype|dompurify/.test(n));
    expect(added).toEqual([]);
    expect(pkg.dependencies['@codemirror/lang-markdown']).toBeDefined();
  });
});
