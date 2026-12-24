import { buildToc, findToc } from './toc';

test('nests entries by heading level, skipped levels collapse to one step', () => {
  expect(buildToc('# A\n\n## B\n\n#### C\n\n## D\n\n# E\n')).toBe(
    ['<!-- toc -->', '- [A](#a)', '  - [B](#b)', '    - [C](#c)', '  - [D](#d)', '- [E](#e)', '<!-- /toc -->'].join('\n'),
  );
});

test('repeated headings get numbered anchors; no headings gives an empty state', () => {
  expect(buildToc('## Same\n\n## Same\n')).toContain('- [Same](#same-1)');
  expect(buildToc('just text\n')).toBe('<!-- toc -->\n_No headings yet._\n<!-- /toc -->');
});

test('the block never lists itself and is found again', () => {
  const text = `# A\n\n${buildToc('# A\n')}\n\n## B\n`;
  const range = findToc(text)!;
  expect(text.slice(range.from, range.to)).toBe(buildToc('# A\n'));
  expect(buildToc(text)).toBe('<!-- toc -->\n- [A](#a)\n  - [B](#b)\n<!-- /toc -->');
});
