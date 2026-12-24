import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useEffect, useRef } from 'react';
import { createEditorState } from '../editor/extensions';

interface Props {
  /** The Markdown to show. HTML in it appears as characters. */
  text: string;
}

/** What makes the editor's view a reader: no editing, and no caret to reveal Markdown source. */
const READ_ONLY = [EditorView.editable.of(false), EditorState.readOnly.of(true)];

/**
 * The UI's one read-only Markdown rendering: the editor's Markdown language and live preview in a view that is not
 * editable. Tables show as plain tables and Markdown source is never revealed. Empty text shows nothing, not the editor's placeholder.
 */
export function MarkdownView({ text }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView | null>(null);

  useEffect(() => {
    if (text === '') return;
    const v = new EditorView({ state: createEditorState(text, false, READ_ONLY), parent: host.current! });
    view.current = v;
    return () => {
      v.destroy();
      view.current = null;
    };
  }, [text]);

  return <div ref={host} className="doc-editor markdown-view" data-testid="markdown-view" />;
}
