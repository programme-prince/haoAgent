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

export default function CodeEditor({ value, fileName, wrap, formattedMarkdown = false, saving, onChange, onLanguageChange }: {
  value: string;
  fileName: string;
  wrap: boolean;
  formattedMarkdown?: boolean;
  saving: boolean;
  onChange: (value: string) => void;
  onLanguageChange: (label: string) => void;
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
    onLanguageChange("");
    if (language) {
      void language.load().then(support => {
        if (disposed) return;
        view.current?.dispatch({ effects: languageConfig.reconfigure(support) });
        onLanguageChange(language.name);
      }).catch(() => { /* The base editor is available if a grammar fails to load. */ });
    }
    return () => { disposed = true; };
  }, [fileName, formattedMarkdown, languageConfig, onLanguageChange]);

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

  return <div className={`file-code-editor${formattedMarkdown ? " markdown-edit" : ""}`} ref={host} />;
}
