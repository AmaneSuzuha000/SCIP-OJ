import { useEffect, useRef } from 'react';
import { Annotation, Compartment, EditorState, Prec } from '@codemirror/state';
import {
  EditorView,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, indentWithTab } from '@codemirror/commands';
import { python } from '@codemirror/lang-python';
import { oneDark } from '@codemirror/theme-one-dark';
import { useTheme } from '@/store/theme';

const lightEditorTheme = EditorView.theme(
  {
    '&': {
      backgroundColor: 'var(--bg-surface)',
      color: 'var(--text-primary)',
    },
    '.cm-gutters': {
      backgroundColor: 'var(--bg-raised)',
      color: 'var(--text-tertiary)',
      borderRight: '1px solid var(--border-subtle)',
      paddingRight: '4px',
    },
    '.cm-activeLine': {
      backgroundColor: 'color-mix(in srgb, var(--brand-50) 55%, transparent)',
    },
    '.cm-activeLineGutter': {
      backgroundColor: 'var(--bg-muted)',
      color: 'var(--text-primary)',
      fontWeight: '600',
    },
    '.cm-cursor': {
      borderLeftColor: 'var(--brand-500)',
    },
    '&.cm-focused .cm-selectionBackground, ::selection': {
      backgroundColor: 'var(--brand-50)',
    },
  },
  { dark: false },
);

const externalValue = Annotation.define<boolean>();

interface CodeEditorProps {
  value: string;
  onChange: (next: string) => void;
  onRun?: () => void;
  runOnShiftEnter?: boolean;
  readOnly?: boolean;
  ariaLabel?: string;
  blockPaste?: boolean;
  minHeight?: number;
  onSignal?: (kind: 'input' | 'paste' | 'blocked_paste' | 'copy' | 'drop') => void;
}

/** CodeMirror 6 wrapper. Created once; external value changes are reconciled
 *  without recreating the view so cursor and undo history survive re-renders. */
export function CodeEditor({
  value,
  onChange,
  onRun,
  runOnShiftEnter = false,
  readOnly = false,
  ariaLabel,
  blockPaste = false,
  minHeight = 320,
  onSignal,
}: CodeEditorProps) {
  const host = useRef<HTMLDivElement | null>(null);
  const view = useRef<EditorView | null>(null);
  const themeSlot = useRef(new Compartment());
  const readOnlySlot = useRef(new Compartment());
  const onChangeRef = useRef(onChange);
  const onRunRef = useRef(onRun);
  const runOnShiftEnterRef = useRef(runOnShiftEnter);
  const onSignalRef = useRef(onSignal);
  const blockPasteRef = useRef(blockPaste);
  // Read resolved ('light' | 'dark') so system preference switches update CodeMirror cleanly.
  const resolvedTheme = useTheme((state) => state.resolved);

  onChangeRef.current = onChange;
  onRunRef.current = onRun;
  runOnShiftEnterRef.current = runOnShiftEnter;
  onSignalRef.current = onSignal;
  blockPasteRef.current = blockPaste;

  useEffect(() => {
    if (!host.current) return;
    const run = () => {
      if (!onRunRef.current) return false;
      onRunRef.current();
      return true;
    };
    const state = EditorState.create({
      doc: value,
      extensions: [
        lineNumbers(),
        highlightActiveLineGutter(),
        highlightActiveLine(),
        history(),
        Prec.highest(keymap.of([
          { key: 'Mod-Enter', run },
          { key: 'Shift-Enter', run: () => runOnShiftEnterRef.current && run() },
        ])),
        keymap.of([...defaultKeymap, ...historyKeymap, indentWithTab]),
        python(),
        EditorView.lineWrapping,
        themeSlot.current.of(resolvedTheme === 'dark' ? oneDark : lightEditorTheme),
        readOnlySlot.current.of(EditorState.readOnly.of(readOnly)),
        EditorView.domEventHandlers({
          paste: (event) => {
            if (blockPasteRef.current) {
              event.preventDefault();
              onSignalRef.current?.('blocked_paste');
              return true;
            }
            onSignalRef.current?.('paste');
            return false;
          },
          copy: () => {
            onSignalRef.current?.('copy');
            return false;
          },
          drop: (event) => {
            if (blockPasteRef.current) {
              event.preventDefault();
              onSignalRef.current?.('blocked_paste');
              return true;
            }
            onSignalRef.current?.('drop');
            return false;
          },
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !update.transactions.some((tr) => tr.annotation(externalValue))) {
            onChangeRef.current(update.state.doc.toString());
            if (update.transactions.some((tr) => tr.isUserEvent('input'))) {
              onSignalRef.current?.('input');
            }
          }
        }),
        EditorView.theme({
          '&': { fontSize: '13px', minHeight: `${minHeight}px` },
          '.cm-scroller': { fontFamily: 'var(--font-mono)', lineHeight: '1.65' },
        }),
      ],
    });
    const instance = new EditorView({ state, parent: host.current });
    view.current = instance;
    return () => {
      instance.destroy();
      view.current = null;
    };
    // Mount once; theme and value are reconciled by the effects below.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    view.current?.dispatch({
      effects: themeSlot.current.reconfigure(resolvedTheme === 'dark' ? oneDark : lightEditorTheme),
    });
  }, [resolvedTheme]);

  useEffect(() => {
    view.current?.dispatch({
      effects: readOnlySlot.current.reconfigure(EditorState.readOnly.of(readOnly)),
    });
  }, [readOnly]);

  useEffect(() => {
    const instance = view.current;
    if (!instance) return;
    const current = instance.state.doc.toString();
    if (current !== value) {
      instance.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        annotations: externalValue.of(true),
      });
    }
  }, [value]);

  return (
    <div
      ref={host}
      role="textbox"
      aria-label={ariaLabel ?? '代码编辑器'}
      aria-multiline="true"
      className="overflow-hidden rounded-[var(--radius-md)] border border-subtle bg-surface shadow-[var(--shadow-sm)]"
    />
  );
}
