import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { bracketMatching, HighlightStyle, indentOnInput, StreamLanguage, syntaxHighlighting } from "@codemirror/language";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, highlightActiveLine, highlightActiveLineGutter, keymap, lineNumbers } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { useEffect, useRef } from "react";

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

async function languageExtension(language: string, fileName: string): Promise<Extension> {
  switch (language) {
    case "typescript":
    case "javascript":
      return (await import("@codemirror/lang-javascript")).javascript({
        typescript: language === "typescript",
        jsx: /\.[jt]sx$/i.test(fileName),
      });
    case "python": return (await import("@codemirror/lang-python")).python();
    case "json": return (await import("@codemirror/lang-json")).json();
    case "markdown": return (await import("@codemirror/lang-markdown")).markdown();
    case "css": return (await import("@codemirror/lang-css")).css();
    case "xml": return (await import("@codemirror/lang-html")).html();
    case "yaml": return (await import("@codemirror/lang-yaml")).yaml();
    case "sql": return (await import("@codemirror/lang-sql")).sql();
    case "go": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/go")).go);
    case "rust": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/rust")).rust);
    case "ruby": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/ruby")).ruby);
    case "bash": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
    case "powershell": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/powershell")).powerShell);
    case "dockerfile": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile);
    case "diff": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/diff")).diff);
    case "lua": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/lua")).lua);
    case "r": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/r")).r);
    case "swift": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/swift")).swift);
    case "ini":
      return /\.toml$/i.test(fileName)
        ? StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml)
        : StreamLanguage.define((await import("@codemirror/legacy-modes/mode/properties")).properties);
    case "c":
    case "cpp":
    case "java":
    case "csharp":
    case "kotlin":
      return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike"))[language]);
    default: return [];
  }
}

export default function CodeEditor({ value, fileName, language, wrap, onChange }: {
  value: string;
  fileName: string;
  language: string;
  wrap: boolean;
  onChange: (value: string) => void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<EditorView>(null);
  const languageConfig = useRef(new Compartment()).current;
  const wrapping = useRef(new Compartment()).current;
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
          lineNumbers(), highlightActiveLine(), highlightActiveLineGutter(),
          history(), keymap.of([...defaultKeymap, ...historyKeymap]),
          indentOnInput(), bracketMatching(), syntaxStyle,
          languageConfig.of([]), wrapping.of([]),
          EditorView.contentAttributes.of({ "aria-label": fileName, spellcheck: "false" }),
          EditorView.updateListener.of(update => {
            if (update.docChanged) {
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
  }, [fileName, languageConfig, wrapping]);

  useEffect(() => {
    let disposed = false;
    void languageExtension(language, fileName).then(extension => {
      if (!disposed) view.current?.dispatch({ effects: languageConfig.reconfigure(extension) });
    }).catch(() => {});
    return () => { disposed = true; };
  }, [language, fileName, languageConfig]);

  useEffect(() => {
    view.current?.dispatch({ effects: wrapping.reconfigure(wrap ? EditorView.lineWrapping : []) });
  }, [fileName, wrap, wrapping]);

  return <div className="file-code-editor" ref={host} />;
}
