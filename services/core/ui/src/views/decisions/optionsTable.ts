// What the card reads from a decision's text: the options table (Decision Card REQ-05), the option an answer names
// (REQ-07) or the own answer it holds (REQ-14), and the description without its marker lines (REQ-04).
import { EditorState } from '@codemirror/state';
import { libraryMarkdown } from '../../editor/extensions';
import { parseTable } from '../../editor/tables';

export interface Option {
  number: number;
  whatHappens: string;
  needMoreInfo: boolean;
}

const HEADER = ['#', 'What happens', 'Example', 'Cost'];

/** Core's comparison (`_is_need_more_info`): trimmed, spaces collapsed, case ignored. */
const isNeedMoreInfo = (text: string) => text.trim().replace(/\s+/g, ' ').toLowerCase() === 'need more info';

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const MARKERS = new RegExp(`^Question key: ${UUID}[ \\t]*(?:\\n|$)(?:Re-presents: ${UUID}[ \\t]*(?:\\n|$))?\\n*`, 'i');

/** The description as the card shows it: without the leading `Question key:` line and the `Re-presents:` line after it. */
export function withoutMarkers(description: string): string {
  return description.replace(/\r\n?/g, '\n').replace(MARKERS, '');
}

/** Every Markdown table in the text, as rows of cells with the header first. The parser is the one that renders the text, so a table in a code fence is not one. */
function tablesOf(text: string): string[][][] {
  const tables: string[][][] = [];
  libraryMarkdown()
    .language.parser.parse(text)
    .iterate({
      enter: (node) => {
        if (node.name !== 'Table') return;
        // Each child is one line without the quote or list marks before it; the editor's own cell splitter then reads them.
        const lines: string[] = [];
        for (let line = node.node.firstChild; line !== null; line = line.nextSibling) lines.push(text.slice(line.from, line.to));
        const doc = EditorState.create({ doc: lines.join('\n') });
        tables.push(parseTable(doc, 0, doc.doc.length).rows.map((row) => row.map((cell) => cell.text)));
        return false;
      },
    });
  return tables;
}

/** The options of a description whose table is readable by all five rules of REQ-05, else null. */
export function readOptions(text: string): Option[] | null {
  const found = tablesOf(text).filter(([header]) => header.length === HEADER.length && header.every((cell, i) => cell === HEADER[i]));
  if (found.length !== 1) return null;
  const rows = found[0].slice(1);
  if (rows.length < 3 || rows.some((row) => row.length !== HEADER.length)) return null;
  if (rows.some((row, i) => row[0] !== String(i + 1))) return null;
  const options = rows.map((row, i) => ({ number: i + 1, whatHappens: row[1], needMoreInfo: isNeedMoreInfo(row[1]) }));
  return options.every((option, i) => option.needMoreInfo === (i === options.length - 1)) ? options : null;
}

/** The fixed start of an own answer's body (REQ-14), which keeps "2 containers at most" from naming option 2. */
const OWN = 'Own answer: ';

/** The text of an own answer, without its fixed start, or null when the body is not one. */
export function ownAnswer(body: string): string | null {
  return body.startsWith(OWN) ? body.slice(OWN.length) : null;
}

/**
 * The option an answer's body names, with the reason after it: a whole number at the start, alone or after the word
 * `option`, then at most one separator, as the record task's agent reads it. Null when it names none of `options`, and
 * for an own answer, which names no option whatever its text.
 */
export function namedOption(body: string, options: Option[] | null): { option: Option; reason: string } | null {
  if (ownAnswer(body) !== null) return null;
  const match = /^\s*(?:option\s+)?(\d+)(?![\w]|[.,]\d)\s*[.:,)-]?\s*/i.exec(body);
  const option = match === null ? undefined : options?.find((o) => o.number === Number(match[1]));
  return option === undefined ? null : { option, reason: body.slice(match![0].length).trimEnd() };
}
