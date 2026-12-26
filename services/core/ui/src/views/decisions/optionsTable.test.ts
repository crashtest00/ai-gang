import { MENU } from './mockDecisions';
import { namedOption, ownAnswer, readOptions, withoutMarkers } from './optionsTable';

/** Decision Card REQ-05's reading of the options table, REQ-07's reading of an answer, and REQ-04's marker lines. */
const HEAD = '| # | What happens | Example | Cost |\n|---|---|---|---|\n';
const table = (...rows: string[]) => HEAD + rows.join('\n');
const A = '| 1 | Alpha | a | x |';
const B = '| 2 | Beta | b | y |';
const MORE = '| 3 | Need more info | — | — |';
const GOOD = table(A, B, MORE);

describe('REQ-05: a readable options table', () => {
  it('gives each row as an option, and marks the last as Need more info', () => {
    expect(readOptions(MENU)?.map((o) => [o.number, o.whatHappens, o.needMoreInfo])).toEqual([
      [1, 'Keep SQLite', false],
      [2, 'Move to Postgres', false],
      [3, 'Drop the store', false],
      [4, 'Need more info', true],
    ]);
  });

  it('keeps an escaped pipe inside its cell', () => {
    expect(readOptions(table('| 1 | Use a \\| b | e | c |', B, MORE))?.[0].whatHappens).toBe('Use a | b');
  });

  it('compares Need more info trimmed, with spaces collapsed and case ignored', () => {
    expect(readOptions(table(A, B, '| 3 |  need  MORE info  | — | — |'))).toHaveLength(3);
  });

  it('ignores a table with another header, and a second options table inside a code fence', () => {
    expect(readOptions(`| a | b |\n|---|---|\n| 1 | 2 |\n\n${GOOD}\n\n\`\`\`\n${GOOD}\n\`\`\``)).toHaveLength(3);
  });

  it.each([
    ['no table', 'Only words.'],
    ['no # column', `| What happens | Example | Cost |\n|---|---|---|\n| Alpha | a | x |\n| Beta | b | y |\n| Need more info | — | — |`],
    ['a renamed header', GOOD.replace('Cost', 'Price')],
    ['a row of three cells', table(A, '| 2 | Beta | b |', MORE)],
    ['a row of five cells', table(A, '| 2 | Beta | b | y | z |', MORE)],
    ['a repeated number', table(A, '| 1 | Beta | b | y |', MORE)],
    ['a skipped number', table(A, B, '| 4 | Need more info | — | — |')],
    ['no Need more info', table(A, B, '| 3 | Gamma | c | z |')],
    ['Need more info before the last row', table(A, '| 2 | Need more info | — | — |', '| 3 | Gamma | c | z |')],
    ['Need more info twice', table(A, '| 2 | Need more info | — | — |', MORE)],
    ['one option besides Need more info', table(A, '| 2 | Need more info | — | — |')],
    ['two options tables', `${GOOD}\n\nand\n\n${GOOD}`],
    ['two options tables, one in a quote', `${GOOD}\n\nand\n\n${GOOD.replace(/^/gm, '> ')}`],
    ['the only table in a code fence', `\`\`\`\n${GOOD}\n\`\`\``],
  ])('cannot read %s', (_name, text) => {
    expect(readOptions(text)).toBeNull();
  });
});

describe('REQ-07: the option an answer names', () => {
  const options = readOptions(MENU);
  it.each([
    ['2', ''],
    ['2. fits', 'fits'],
    ['option 2', ''],
    ['2) fits', 'fits'],
    ['2. 3) as before', '3) as before'],
    ['2. - a list', '- a list'],
  ])('reads option 2 from %j', (body, reason) => {
    const named = namedOption(body, options);
    expect(named?.option.number).toBe(2);
    expect(named?.reason).toBe(reason);
  });

  it.each(['looks fine to me', '9', '0', '2.5 of them', '2nd', ''])('reads no option from %j', (body) => {
    expect(namedOption(body, options)).toBeNull();
  });

  it('reads no option when the table cannot be read', () => {
    expect(namedOption('2', null)).toBeNull();
  });
});

describe('REQ-14: an own answer', () => {
  const options = readOptions(MENU);
  it('reads the text after the fixed start, and names no option, also when the text starts with a number', () => {
    expect(ownAnswer('Own answer: 2 containers at most')).toBe('2 containers at most');
    expect(namedOption('Own answer: 2 containers at most', options)).toBeNull();
    expect(namedOption('Own answer: option 2', options)).toBeNull();
  });

  it.each(['2. fits', 'own answer: x', 'Own answer:x', 'My own answer: x'])('reads no own answer from %j', (body) => {
    expect(ownAnswer(body)).toBeNull();
  });
});

describe('REQ-04: the marker lines', () => {
  const KEY = '11111111-2222-4333-8444-555555555555';
  it('drops the leading Question key line and the Re-presents line after it, with either line ending', () => {
    expect(withoutMarkers(`Question key: ${KEY}\n\n${MENU}`)).toBe(MENU);
    expect(withoutMarkers(`Question key: ${KEY}\r\nRe-presents: ${KEY}\r\n\r\nText`)).toBe('Text');
  });

  it('keeps such a line anywhere else', () => {
    expect(withoutMarkers(`Text\nQuestion key: ${KEY}`)).toBe(`Text\nQuestion key: ${KEY}`);
    expect(withoutMarkers('Question key: which one?')).toBe('Question key: which one?');
  });
});
