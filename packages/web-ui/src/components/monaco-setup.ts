import * as monaco from "monaco-editor";
import EditorWorker from "monaco-editor/editor/editor.worker.js?worker&inline";
import CssWorker from "monaco-editor/language/css/css.worker.js?worker&inline";
import HtmlWorker from "monaco-editor/language/html/html.worker.js?worker&inline";
import JsonWorker from "monaco-editor/language/json/json.worker.js?worker&inline";
import TsWorker from "monaco-editor/language/typescript/ts.worker.js?worker&inline";
import { loader } from "@monaco-editor/react";

export const HAOAGENT_MONACO_THEME = "haoagent-vs-light";

let configured = false;

export function ensureMonacoConfigured(): typeof monaco {
  if (configured) return monaco;
  configured = true;

  const globalScope = globalThis as typeof globalThis & {
    MonacoEnvironment?: monaco.Environment;
  };

  if (!globalScope.MonacoEnvironment) {
    globalScope.MonacoEnvironment = {
      getWorker(_workerId: string, label: string): Worker {
        switch (label) {
          case "json":
            return new JsonWorker();
          case "css":
          case "scss":
          case "less":
            return new CssWorker();
          case "html":
          case "handlebars":
          case "razor":
            return new HtmlWorker();
          case "typescript":
          case "javascript":
            return new TsWorker();
          default:
            return new EditorWorker();
        }
      },
    };
  }

  loader.config({ monaco });

  // Single-file IDE mode: keep syntax validation while avoiding false module-resolution errors.
  monaco.typescript.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false,
  });
  monaco.typescript.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false,
  });
  monaco.typescript.typescriptDefaults.setCompilerOptions({
    target: monaco.typescript.ScriptTarget.ESNext,
    module: monaco.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
    jsx: monaco.typescript.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
  });
  monaco.typescript.javascriptDefaults.setCompilerOptions({
    target: monaco.typescript.ScriptTarget.ESNext,
    module: monaco.typescript.ModuleKind.ESNext,
    moduleResolution: monaco.typescript.ModuleResolutionKind.NodeJs,
    jsx: monaco.typescript.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
  });
  monaco.json.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: true,
    trailingCommas: "ignore",
  });

  // Inherit VS Code / Orca's built-in `vs` syntax palette while harmonizing chrome with DESIGN.md.
  monaco.editor.defineTheme(HAOAGENT_MONACO_THEME, {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#fefefe",
      "editor.foreground": "#14262b",
      "editorGutter.background": "#fefefe",
      "editor.lineHighlightBackground": "#f5f4f0",
      "editor.lineHighlightBorder": "#00000000",
      "editorLineNumber.foreground": "#237893",
      "editorLineNumber.activeForeground": "#0f766e",
      "editorCursor.foreground": "#14262b",
      "editor.selectionBackground": "#0f766e26",
      "editor.inactiveSelectionBackground": "#0f766e14",
      "editorIndentGuide.background1": "#ebeae4",
      "editorIndentGuide.activeBackground1": "#cfcEC6",
      "editorWidget.background": "#ffffff",
      "editorWidget.border": "#dcdad2",
      "input.background": "#ffffff",
      "input.border": "#dcdad2",
      "focusBorder": "#0f766e",
      "scrollbarSlider.background": "#14262b1c",
      "scrollbarSlider.hoverBackground": "#14262b33",
      "scrollbarSlider.activeBackground": "#14262b4d",
    },
  });

  return monaco;
}
