// The script tools the Archivist module declares (Archivist Agent REQ-04). A
// script tool is a command a session runs through the shell, from the
// session's PATH; the binding's tool table maps it to no harness tool. Each
// `script` is the executable wrapper that runs the tool's Python file with the
// interpreter's isolated mode.
import type { ScriptTool } from '../core/tools.ts';

export const scriptTools: ScriptTool[] = [
  {
    name: 'tweet',
    description: "Prints a tweet's text exactly as returned: reads the JSON the status mirror returns on standard input and prints `tweet.text`.",
    script: 'setup/modules/archivist/tools/tweet',
  },
  {
    name: 'xarticle',
    description: 'Converts an X Article to markdown: reads the JSON the status mirror returns on standard input and prints headings, bold, code blocks and dividers, with images dropped.',
    script: 'setup/modules/archivist/tools/xarticle',
  },
  {
    name: 'html2md',
    description: "Converts a saved web page's `<article>` element to markdown, figures dropped: `html2md <page.html> [css-class]`.",
    script: 'setup/modules/archivist/tools/html2md',
  },
  {
    name: 'alphaxiv',
    description: "Prints a saved paper page's abstract and body as markdown, or its title, date and authors with `--meta`: `alphaxiv [--meta] <page.html>`.",
    script: 'setup/modules/archivist/tools/alphaxiv',
  },
];
