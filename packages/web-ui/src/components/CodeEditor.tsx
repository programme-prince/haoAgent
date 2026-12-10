import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, LanguageDescription, syntaxHighlighting } from "@codemirror/language";
import { languages } from "@codemirror/language-data";
import { Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";
import { markdownEditing } from "./markdown-editing.js";

const syntaxStyle = syntaxHighlighting(HighlightStyle.define([
  { tag: [tags.comment, tags.quote], class: "hljs-comment" },
  { tag: [tags.keyword, tags.operatorKeyword], class: "hljs-keyword" },
  { tag: [tags.string, tags.regexp], class: "hljs-string" },
  { tag: [tags.function(tags.variableName), tags.className, tags.definition(tags.typeName)], class: "hljs-title" },
  { tag: [tags.propertyName, tags.attributeName, tags.tagName], class: "hljs-attr" },
  { tag: [tags.number, tags.bool, tags.null, tags.atom], class: "hljs-number" },
  { tag: [tags.typeName, tags.standard(tags.variableName), tags.meta], class: "hljs-built_in" },
  { tag: tags.punctuation, class: "hljs-punctuation" },
  { tag: tags.inserted, class: "hljs-addition" },
  { tag: tags.deleted, class: "hljs-deletion" },
]));

function editorLanguage(fileName: string): LanguageDescription | null {
  const name = fileName.split(/[\\\\/]/).pop() ?? fileName;
  const lower = name.toLowerCase();
  // Common workspace names that the upstream registry does not match by extension.
  const variants = [
    [/^dockerfile(?:[.-].*)?$/, "Dockerfile"],
    [/^\\.env(?:\\..*)?$|\\.(?:cfg|conf)$/, "Properties files"],
    [/\\.(?:jsonc|jsonl|ndjson)$|^\\.(?:eslintrc|prettierrc)$/, "JSON"],
    [/\\.(?:zsh|bat|cmd)$|^\\.(?:zshrc|bashrc|bash_profile|profile)$/, "Shell"],
    [/\\.svelte$/, "HTML"],
  ] as const;
  const variant = variants.find(([pattern]) => pattern.test(lower));
  return LanguageDescription.matchFilename(languages, name)
    ?? LanguageDescription.matchFilename(languages, lower)
    ?? (variant ? LanguageDescription.matchLanguageName(languages, variant[1], false) : null);
}

export default function CodeEditor({ value, fileName, wrap, formattedMarkdown = false, saving, onChange }: {
  value: string;
  fileName: string;
  wrap: boolean;
  formattedMarkdown?: boolean;
  saving: boolean;
  onChange: (value: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const languageConfig = useRef(new Compartment()).current;
  const wrapping = useRef(new Compartment()).current;
  const editability = useRef(new Compartment()).current;
  const latest = useRef({ value, onChange });
  latest.current = { value, onChange };

  useEffect(() => {
    if (!host.current) return;
    const original = latest.current.value;
    const separator = original.match(/\r\n|\n|\r/)?.[0] ?? "\n";
    const editor = new EditorView({
      parent: host.current,
      state: EditorState.create({
        doc: original,
        extensions: [
          formattedMarkdown ? markdownEditing : [lineNumbers(), highlightActiveLine(), highlightActiveLineGutter()],
          history(), keymap.of([...defaultKeymap, ...historyKeymap]),
          indentOnInput(), bracketMatching(), syntaxStyle,
          languageConfig.of([]), wrapping.of([]), editability.of([]),
          EditorView.contentAttributes.of({ "aria-label": fileName, spellcheck: "false" }),
          EditorView.updateListener.of(update => {
            if (update.docChanged && !update.transactions.some(transaction => transaction.annotation(Transaction.remote))) {
              latest.current.onChange(update.state.doc.sliceString(0, undefined, separator));
            }
          }),
        ],
      }),
    });
    view.current = editor;
    return () => {
      view.current = null;
      editor.destroy();
    };
  }, [fileName, formattedMarkdown, languageConfig, wrapping, editability]);

  useEffect(() => {
    let disposed = false;
    const language = editorLanguage(fileName);
    if (language) {
      void language.load().then(support => {
        if (disposed) return;
        view.current?.dispatch({ effects: languageConfig.reconfigure(support) });
      }).catch(() => { /* The base editor is available if a grammar fails to load. */ });
    }
    return () => { disposed = true; };
  }, [fileName, formattedMarkdown, languageConfig]);

  useEffect(() => {
    view.current?.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [fileName, formattedMarkdown, wrap, wrapping]);

  useEffect(() => {
    view.current?.dispatch({ effects: editability.reconfigure(EditorState.readOnly.of(saving)) });
  }, [fileName, formattedMarkdown, saving, editability]);

  useEffect(() => {
    const editor = view.current;
    if (!editor) return;
    const doc = editor.state.toText(value);
    if (!editor.state.doc.eq(doc)) {
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: doc },
        annotations: [Transaction.addToHistory.of(false), Transaction.remote.of(true)],
      });
    }
  }, [value]);

  function formatSelection(marker: string, block: boolean) {
    const editor = view.current;
    if (!editor || saving) return;
    const { state } = editor;
    const { from, to } = state.selection.main;
    if (block) {
      const first = state.doc.lineAt(from).number;
      const last = state.doc.lineAt(to > from ? to - 1 : to).number;
      const changes = [];
      for (let number = first; number <= last; number++) {
        const line = state.doc.line(number);
        const prefix = /^(?:#{1,6} |[-*+] |> )/.exec(line.text)?.[0] ?? "";
        changes.push({ from: line.from, to: line.from + prefix.length, insert: prefix === marker ? "" : marker });
      }
      editor.dispatch({ changes, userEvent: "input.format" });
    } else {
      const selected = state.sliceDoc(from, to);
      const wrapped = from >= marker.length && state.sliceDoc(from - marker.length, from) === marker
        && state.sliceDoc(to, to + marker.length) === marker;
      const start = wrapped ? from - marker.length : from + marker.length;
      editor.dispatch({
        changes: wrapped
          ? { from: start, to: to + marker.length, insert: selected }
          : { from, to, insert: marker + selected + marker },
        selection: { anchor: start, head: start + selected.length }, userEvent: "input.format",
      });
    }
    editor.focus();
  }

  return <>
    {formattedMarkdown && (
      <div className="markdown-format-bar" role="toolbar" aria-label="Markdown 格式">
        {([
          ["H1", "一级标题", "# ", true], ["H2", "二级标题", "## ", true],
          ["B", "粗体", "**", false], ["I", "斜体", "*", false],
          ["‹›", "行内代码", "`", false], ["•", "无序列表", "- ", true], ["❝", "引用", "> ", true],
        ] as const).map(([label, title, marker, block]) => (
          <button type="button" key={title} title={title} aria-label={title} disabled={saving}
            onMouseDown={event => event.preventDefault()} onClick={() => formatSelection(marker, block)}>{label}</button>
        ))}
      </div>
    )}
    <div className={`file-code-editor${formattedMarkdown ? " markdown-edit" : ""}`} ref={host} />
  </>;
}
