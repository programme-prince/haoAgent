import * as monaco from "monaco-editor/editor/editor.api.js";
import * as monacoTs from "monaco-editor/languages/features/typescript/register.js";
import * as monacoJson from "monaco-editor/languages/features/json/register.js";
import { StandaloneServices } from "monaco-editor/editor/standalone/browser/standaloneServices.js";
import { IHoverService } from "monaco-editor/platform/hover/browser/hover.js";
import "monaco-editor/languages/features/css/register.js";
import "monaco-editor/languages/features/html/register.js";

// Core editor widgets and everyday editing actions (excludes diff editor, LSP client, and rarely used grammars).
import "monaco-editor/editor/browser/coreCommands.js";
import "monaco-editor/editor/browser/widget/codeEditor/codeEditorWidget.js";
import "monaco-editor/editor/contrib/bracketMatching/browser/bracketMatching.js";
import "monaco-editor/editor/contrib/caretOperations/browser/caretOperations.js";
import "monaco-editor/editor/contrib/clipboard/browser/clipboard.js";
import "monaco-editor/editor/contrib/comment/browser/comment.js";
import "monaco-editor/editor/contrib/contextmenu/browser/contextmenu.js";
import "monaco-editor/editor/contrib/cursorUndo/browser/cursorUndo.js";
import "monaco-editor/editor/contrib/dnd/browser/dnd.js";
import "monaco-editor/editor/contrib/dropOrPasteInto/browser/copyPasteContribution.js";
import "monaco-editor/editor/contrib/find/browser/findController.js";
import "monaco-editor/editor/contrib/folding/browser/folding.js";
import "monaco-editor/editor/contrib/fontZoom/browser/fontZoom.js";
import "monaco-editor/editor/contrib/format/browser/formatActions.js";
import "monaco-editor/editor/contrib/gotoError/browser/gotoError.js";
import "monaco-editor/editor/contrib/hover/browser/hoverContribution.js";
import "monaco-editor/editor/contrib/indentation/browser/indentation.js";
import "monaco-editor/editor/contrib/inPlaceReplace/browser/inPlaceReplace.js";
import "monaco-editor/editor/contrib/lineSelection/browser/lineSelection.js";
import "monaco-editor/editor/contrib/linesOperations/browser/linesOperations.js";
import "monaco-editor/editor/contrib/links/browser/links.js";
import "monaco-editor/editor/contrib/longLinesHelper/browser/longLinesHelper.js";
import "monaco-editor/editor/contrib/multicursor/browser/multicursor.js";
import "monaco-editor/editor/contrib/parameterHints/browser/parameterHints.js";
import "monaco-editor/editor/contrib/readOnlyMessage/browser/contribution.js";
import "monaco-editor/editor/contrib/smartSelect/browser/smartSelect.js";
import "monaco-editor/editor/contrib/snippet/browser/snippetController2.js";
import "monaco-editor/editor/contrib/suggest/browser/suggestController.js";
import "monaco-editor/editor/contrib/toggleTabFocusMode/browser/toggleTabFocusMode.js";
import "monaco-editor/editor/contrib/tokenization/browser/tokenization.js";
import "monaco-editor/editor/contrib/unicodeHighlighter/browser/unicodeHighlighter.js";
import "monaco-editor/editor/contrib/unusualLineTerminators/browser/unusualLineTerminators.js";
import "monaco-editor/editor/contrib/wordHighlighter/browser/wordHighlighter.js";
import "monaco-editor/editor/contrib/wordOperations/browser/wordOperations.js";
import "monaco-editor/editor/contrib/wordPartOperations/browser/wordPartOperations.js";
import "monaco-editor/editor/standalone/browser/quickAccess/standaloneGotoLineQuickAccess.js";
import "monaco-editor/editor/common/standaloneStrings.js";

// Language grammars matching monaco-language.ts (30 common languages instead of all 81 built-in definitions).
import "monaco-editor/languages/definitions/bat/register.js";
import "monaco-editor/languages/definitions/cpp/register.js";
import "monaco-editor/languages/definitions/csharp/register.js";
import "monaco-editor/languages/definitions/css/register.js";
import "monaco-editor/languages/definitions/dockerfile/register.js";
import "monaco-editor/languages/definitions/go/register.js";
import "monaco-editor/languages/definitions/graphql/register.js";
import "monaco-editor/languages/definitions/hcl/register.js";
import "monaco-editor/languages/definitions/html/register.js";
import "monaco-editor/languages/definitions/ini/register.js";
import "monaco-editor/languages/definitions/java/register.js";
import "monaco-editor/languages/definitions/javascript/register.js";
import "monaco-editor/languages/definitions/kotlin/register.js";
import "monaco-editor/languages/definitions/less/register.js";
import "monaco-editor/languages/definitions/lua/register.js";
import "monaco-editor/languages/definitions/markdown/register.js";
import "monaco-editor/languages/definitions/php/register.js";
import "monaco-editor/languages/definitions/powershell/register.js";
import "monaco-editor/languages/definitions/protobuf/register.js";
import "monaco-editor/languages/definitions/python/register.js";
import "monaco-editor/languages/definitions/r/register.js";
import "monaco-editor/languages/definitions/ruby/register.js";
import "monaco-editor/languages/definitions/rust/register.js";
import "monaco-editor/languages/definitions/scss/register.js";
import "monaco-editor/languages/definitions/shell/register.js";
import "monaco-editor/languages/definitions/sql/register.js";
import "monaco-editor/languages/definitions/swift/register.js";
import "monaco-editor/languages/definitions/typescript/register.js";
import "monaco-editor/languages/definitions/xml/register.js";
import "monaco-editor/languages/definitions/yaml/register.js";

import { loader } from "@monaco-editor/react";
import {
  deriveThemeAccentTokens,
  readThemeAccent,
  subscribeThemeAccent,
} from "../theme-accent.js";

export const HAOAGENT_MONACO_THEME = "haoagent-vs-light";

let configured = false;
let themeSubscribed = false;
let hoverPatchRegistered = false;
const patchedHoverServices = new WeakSet<object>();

// HoverPosition.BELOW from monaco-editor/esm/vs/base/browser/ui/hover/hoverWidget.js
const MONACO_HOVER_POSITION_BELOW = 2;

interface MonacoHoverTarget {
  targetElements?: readonly unknown[];
}

interface MonacoHoverOptions {
  target?: HTMLElement | MonacoHoverTarget;
  container?: HTMLElement;
  position?: { hoverPosition?: number };
}

interface MonacoHoverServiceLike {
  showDelayedHover?: (options: MonacoHoverOptions, lifecycleOptions?: unknown) => unknown;
  showInstantHover?: (
    options: MonacoHoverOptions,
    focus?: boolean,
    skipLastFocusedUpdate?: boolean,
    dontShow?: boolean,
  ) => unknown;
}

function resolveHoverTargetElement(target: MonacoHoverOptions["target"]): HTMLElement | undefined {
  if (target instanceof HTMLElement) return target;
  const first = target?.targetElements?.[0];
  return first instanceof HTMLElement ? first : undefined;
}

function normalizeFindWidgetHoverOptions(options: MonacoHoverOptions): MonacoHoverOptions {
  const targetEl = resolveHoverTargetElement(options.target);
  if (!targetEl?.closest(".find-widget")) return options;
  const body = targetEl.ownerDocument?.body;
  if (!body) return options;
  // Standalone Monaco mounts hovers inside .monaco-editor via ContextView(ABSOLUTE) and defaults
  // to HoverPosition.ABOVE checked against the window edge (not the editor edge). In a docked
  // workbench pane with a header above and Inspector beside it, that clips tooltips at the top
  // and shrink-to-fit wraps right-edge labels (e.g. "Close\n(Escape)") onto two lines covering
  // the button itself, triggering a mouseleave/mouseover flicker loop. Mounting find-widget
  // hovers in document.body positioned BELOW avoids clipping, wrapping, and button overlap.
  return {
    ...options,
    container: options.container ?? body,
    position: {
      ...options.position,
      hoverPosition: options.position?.hoverPosition ?? MONACO_HOVER_POSITION_BELOW,
    },
  };
}

function ensureFindWidgetHoverPlacement(): void {
  if (hoverPatchRegistered) return;
  hoverPatchRegistered = true;
  StandaloneServices.withServices(() => {
    const hoverService = StandaloneServices.get<MonacoHoverServiceLike>(IHoverService);
    if (hoverService && !patchedHoverServices.has(hoverService)) {
      patchedHoverServices.add(hoverService);
      if (typeof hoverService.showDelayedHover === "function") {
        const origDelayed = hoverService.showDelayedHover.bind(hoverService);
        hoverService.showDelayedHover = (options, lifecycleOptions) =>
          origDelayed(normalizeFindWidgetHoverOptions(options), lifecycleOptions);
      }
      if (typeof hoverService.showInstantHover === "function") {
        const origInstant = hoverService.showInstantHover.bind(hoverService);
        hoverService.showInstantHover = (options, focus, skipLastFocusedUpdate, dontShow) =>
          origInstant(
            normalizeFindWidgetHoverOptions(options),
            focus,
            skipLastFocusedUpdate,
            dontShow,
          );
      }
    }
    return { dispose: () => {} };
  });
}

function applyMonacoAccentTheme(accentHex: string): void {
  // Inherit VS Code / Orca's built-in `vs` syntax palette while harmonizing chrome with DESIGN.md.
  monaco.editor.defineTheme(HAOAGENT_MONACO_THEME, {
    base: "vs",
    inherit: true,
    rules: [],
    colors: {
      "editor.background": "#ffffff",
      "editor.foreground": "#161616",
      "editorGutter.background": "#ffffff",
      "editor.lineHighlightBackground": "#f7f5f4",
      "editor.lineHighlightBorder": "#00000000",
      "editorLineNumber.foreground": "#91888b",
      "editorLineNumber.activeForeground": accentHex,
      "editorCursor.foreground": "#161616",
      "editor.selectionBackground": "#3366d030",
      "editor.inactiveSelectionBackground": "#3366d018",
      "editorIndentGuide.background1": "#eae7e5",
      "editorIndentGuide.activeBackground1": "#cfc9c6",
      "editorWidget.background": "#ffffff",
      "editorWidget.border": "#dedad8",
      "input.background": "#ffffff",
      "input.border": "#dedad8",
      "focusBorder": accentHex,
      "scrollbarSlider.background": "#1414131c",
      "scrollbarSlider.hoverBackground": "#14141333",
      "scrollbarSlider.activeBackground": "#1414134d",
    },
  });
}

export function ensureMonacoConfigured(): typeof monaco {
  if (configured) return monaco;
  configured = true;

  const globalScope = globalThis as typeof globalThis & {
    MonacoEnvironment?: monaco.Environment;
  };

  if (!globalScope.MonacoEnvironment) {
    // Load each worker lazily via dynamic import while keeping `?worker&inline` (Blob URL)
    // so Electron's `file://` production build works without keeping 9+ MiB of worker code
    // inside the main MonacoCodeEditor chunk or JS heap before a language is opened.
    globalScope.MonacoEnvironment = {
      async getWorker(_workerId: string, label: string): Promise<Worker> {
        switch (label) {
          case "json": {
            const { default: JsonWorker } = await import(
              "monaco-editor/language/json/json.worker.js?worker&inline"
            );
            return new JsonWorker();
          }
          case "css":
          case "scss":
          case "less": {
            const { default: CssWorker } = await import(
              "monaco-editor/language/css/css.worker.js?worker&inline"
            );
            return new CssWorker();
          }
          case "html":
          case "handlebars":
          case "razor": {
            const { default: HtmlWorker } = await import(
              "monaco-editor/language/html/html.worker.js?worker&inline"
            );
            return new HtmlWorker();
          }
          case "typescript":
          case "javascript": {
            const { default: TsWorker } = await import(
              "monaco-editor/language/typescript/ts.worker.js?worker&inline"
            );
            return new TsWorker();
          }
          default: {
            const { default: EditorWorker } = await import(
              "monaco-editor/editor/editor.worker.js?worker&inline"
            );
            return new EditorWorker();
          }
        }
      },
    };
  }

  loader.config({ monaco: monaco as unknown as Parameters<typeof loader.config>[0]["monaco"] });

  // Single-file IDE mode: keep syntax validation while avoiding false module-resolution errors.
  monacoTs.typescriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false,
  });
  monacoTs.javascriptDefaults.setDiagnosticsOptions({
    noSemanticValidation: true,
    noSyntaxValidation: false,
  });
  monacoTs.typescriptDefaults.setCompilerOptions({
    target: monacoTs.ScriptTarget.ESNext,
    module: monacoTs.ModuleKind.ESNext,
    moduleResolution: monacoTs.ModuleResolutionKind.NodeJs,
    jsx: monacoTs.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
  });
  monacoTs.javascriptDefaults.setCompilerOptions({
    target: monacoTs.ScriptTarget.ESNext,
    module: monacoTs.ModuleKind.ESNext,
    moduleResolution: monacoTs.ModuleResolutionKind.NodeJs,
    jsx: monacoTs.JsxEmit.ReactJSX,
    allowJs: true,
    allowNonTsExtensions: true,
  });
  monacoJson.jsonDefaults.setDiagnosticsOptions({
    validate: true,
    allowComments: true,
    trailingCommas: "ignore",
  });

  applyMonacoAccentTheme(deriveThemeAccentTokens(readThemeAccent().color).accent);
  ensureFindWidgetHoverPlacement();
  if (!themeSubscribed) {
    themeSubscribed = true;
    subscribeThemeAccent(() => {
      applyMonacoAccentTheme(deriveThemeAccentTokens(readThemeAccent().color).accent);
      monaco.editor.setTheme(HAOAGENT_MONACO_THEME);
    });
  }

  return monaco;
}
