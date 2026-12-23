/**
 * Tiptap / ProseMirror 自定义扩展：
 * 1. InlineMath / BlockMath — 使用 KaTeX 在输入框内直接渲染实时数学公式，支持点击编辑 LaTeX 源码与 $...$ / $$...$$ 输入规则。
 * 2. MentionHighlight — 使用 ProseMirror Inline Decoration 高亮已知 @Bot / @所有人，零布局抖动。
 * 3. GhostCompletion — 使用 ProseMirror Widget Decoration 在文末渲染淡色 Tab 补全建议。
 */

import { Extension, InputRule, mergeAttributes, Node } from "@tiptap/core";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import katex from "katex";
import { i18n } from "../i18n/index.js";
import zhCNEditor from "../locales/zh-CN/editor.json";
import { buildMentionRegex } from "./MarkdownContent.js";

function editorText(getter: () => string, fallback: string): string {
  return i18n.isInitialized ? getter() : fallback;
}

export interface MathEditRequest {
  pos: number;
  latex: string;
  display: boolean;
}

function renderKatexSafe(latex: string, displayMode: boolean): string {
  const trimmed = latex.trim();
  if (!trimmed) {
    const label = displayMode
      ? editorText(() => i18n.t("editor:composerExtensions.emptyBlockMath"), zhCNEditor.composerExtensions.emptyBlockMath)
      : editorText(() => i18n.t("editor:composerExtensions.emptyInlineMath"), zhCNEditor.composerExtensions.emptyInlineMath);
    return `<span class="composer-math-empty">${label}</span>`;
  }
  try {
    return katex.renderToString(trimmed, {
      displayMode,
      throwOnError: false,
      strict: false,
    });
  } catch {
    const escaped = trimmed
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    return `<code>${escaped}</code>`;
  }
}

export interface MathNodeOptions {
  onEditMath?: (req: MathEditRequest) => void;
}

export const InlineMath = Node.create<MathNodeOptions>({
  name: "inlineMath",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,

  addOptions() {
    return {
      onEditMath: undefined,
    };
  },

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("data-latex") ||
          el.getAttribute("data-math") ||
          el.textContent?.trim() ||
          "",
        renderHTML: (attrs) => ({
          "data-latex": String(attrs.latex || ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'span[data-type="inline-math"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "span",
      mergeAttributes(HTMLAttributes, { "data-type": "inline-math" }),
    ];
  },

  addNodeView() {
    return ({ node, getPos }) => {
      const dom = document.createElement("span");
      dom.className = "composer-math-inline";
      dom.setAttribute("data-type", "inline-math");
      dom.setAttribute("data-latex", String(node.attrs.latex || ""));
      dom.contentEditable = "false";
      dom.title = editorText(
        () => i18n.t("editor:composerExtensions.editInlineMathTitle"),
        zhCNEditor.composerExtensions.editInlineMathTitle
      );
      dom.innerHTML = renderKatexSafe(String(node.attrs.latex || ""), false);

      let currentLatex = String(node.attrs.latex || "");
      const handleClick = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos === "number") {
          this.options.onEditMath?.({ pos, latex: currentLatex, display: false });
        }
      };
      dom.addEventListener("click", handleClick);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "inlineMath") return false;
          const nextLatex = String(updatedNode.attrs.latex || "");
          if (nextLatex !== currentLatex) {
            currentLatex = nextLatex;
            dom.setAttribute("data-latex", nextLatex);
            dom.innerHTML = renderKatexSafe(nextLatex, false);
          }
          return true;
        },
        destroy() {
          dom.removeEventListener("click", handleClick);
        },
      };
    };
  },

  addInputRules() {
    return [
      // 匹配 $x^2$ 等非纯数字金额的行内公式
      new InputRule({
        find: /(?:^|[^\\$])\$(?!\s)((?=[^$\r\n]*[A-Za-z\\_^=+\-*/{}()])[^$\r\n]+?(?<!\s))\$$/,
        handler: ({ state, range, match }) => {
          const full = match[0];
          const latex = match[1]?.trim();
          if (!latex) return;
          const leadingOffset = full.startsWith("$") ? 0 : 1;
          const from = range.from + leadingOffset;
          const to = range.to;
          const mathNode = this.type.create({ latex });
          state.tr.replaceWith(from, to, mathNode);
        },
      }),
    ];
  },
});

export const BlockMath = Node.create<MathNodeOptions>({
  name: "blockMath",
  group: "block",
  atom: true,
  selectable: true,

  addOptions() {
    return {
      onEditMath: undefined,
    };
  },

  addAttributes() {
    return {
      latex: {
        default: "",
        parseHTML: (el) =>
          el.getAttribute("data-latex") ||
          el.getAttribute("data-math") ||
          el.textContent?.trim() ||
          "",
        renderHTML: (attrs) => ({
          "data-latex": String(attrs.latex || ""),
        }),
      },
    };
  },

  parseHTML() {
    return [{ tag: 'div[data-type="block-math"]' }];
  },

  renderHTML({ HTMLAttributes }) {
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-type": "block-math" }),
    ];
  },

  addNodeView() {
    return ({ node, getPos }) => {
      const dom = document.createElement("div");
      dom.className = "composer-math-block";
      dom.setAttribute("data-type", "block-math");
      dom.setAttribute("data-latex", String(node.attrs.latex || ""));
      dom.contentEditable = "false";
      dom.title = editorText(
        () => i18n.t("editor:composerExtensions.editBlockMathTitle"),
        zhCNEditor.composerExtensions.editBlockMathTitle
      );
      dom.innerHTML = renderKatexSafe(String(node.attrs.latex || ""), true);

      let currentLatex = String(node.attrs.latex || "");
      const handleClick = (event: MouseEvent) => {
        event.preventDefault();
        event.stopPropagation();
        const pos = typeof getPos === "function" ? getPos() : undefined;
        if (typeof pos === "number") {
          this.options.onEditMath?.({ pos, latex: currentLatex, display: true });
        }
      };
      dom.addEventListener("click", handleClick);

      return {
        dom,
        update(updatedNode) {
          if (updatedNode.type.name !== "blockMath") return false;
          const nextLatex = String(updatedNode.attrs.latex || "");
          if (nextLatex !== currentLatex) {
            currentLatex = nextLatex;
            dom.setAttribute("data-latex", nextLatex);
            dom.innerHTML = renderKatexSafe(nextLatex, true);
          }
          return true;
        },
        destroy() {
          dom.removeEventListener("click", handleClick);
        },
      };
    };
  },

  addInputRules() {
    return [
      // 单行输入 $$S = a + b$$ 时直接渲染为块级公式
      new InputRule({
        find: /^\$\$([^$\r\n]+?)\$\$$/,
        handler: ({ state, range, match }) => {
          const latex = match[1]?.trim();
          if (!latex) return;
          const $from = state.doc.resolve(range.from);
          if ($from.parent.type.name !== "paragraph") return;
          const blockStart = $from.before($from.depth);
          const blockEnd = $from.after($from.depth);
          const mathNode = this.type.create({ latex });
          state.tr.replaceWith(blockStart, blockEnd, mathNode);
        },
      }),
    ];
  },
});

// ── Mention Highlight Decoration Plugin ───────────────────────────────────

export const MENTION_PLUGIN_KEY = new PluginKey<string[]>("composerMentionHighlight");

export const MentionHighlight = Extension.create<{ tokens: string[] }>({
  name: "mentionHighlight",

  addOptions() {
    return { tokens: [] };
  },

  addProseMirrorPlugins() {
    const initialTokens = this.options.tokens;
    return [
      new Plugin<string[]>({
        key: MENTION_PLUGIN_KEY,
        state: {
          init: () => initialTokens,
          apply: (tr, prev) => {
            const next = tr.getMeta(MENTION_PLUGIN_KEY) as string[] | undefined;
            return next !== undefined ? next : prev;
          },
        },
        props: {
          decorations(state) {
            const tokens = MENTION_PLUGIN_KEY.getState(state) ?? [];
            const regex = buildMentionRegex(tokens);
            if (!regex) return DecorationSet.empty;

            const decos: Decoration[] = [];
            state.doc.descendants((node, pos) => {
              if (node.type.name === "codeBlock") return false;
              if (!node.isText || !node.text) return;
              if (node.marks.some((m) => m.type.name === "code")) return;

              regex.lastIndex = 0;
              let match: RegExpExecArray | null;
              while ((match = regex.exec(node.text)) !== null) {
                const from = pos + match.index;
                const to = from + match[0].length;
                decos.push(Decoration.inline(from, to, { class: "composer-mention-hl" }));
              }
            });
            return DecorationSet.create(state.doc, decos);
          },
        },
      }),
    ];
  },
});

// ── Ghost Tab Completion Decoration Plugin ────────────────────────────────

export const COMPLETION_PLUGIN_KEY = new PluginKey<string>("composerGhostCompletion");

export const GhostCompletion = Extension.create({
  name: "ghostCompletion",

  addProseMirrorPlugins() {
    return [
      new Plugin<string>({
        key: COMPLETION_PLUGIN_KEY,
        state: {
          init: () => "",
          apply: (tr, prev) => {
            const next = tr.getMeta(COMPLETION_PLUGIN_KEY) as string | undefined;
            return next !== undefined ? next : prev;
          },
        },
        props: {
          decorations(state) {
            const completion = COMPLETION_PLUGIN_KEY.getState(state) || "";
            if (!completion) return DecorationSet.empty;
            const { selection, doc } = state;
            if (!selection.empty) return DecorationSet.empty;
            const endPos = Math.max(0, doc.content.size - 1);
            if (selection.from !== endPos) return DecorationSet.empty;

            const widget = Decoration.widget(
              selection.from,
              () => {
                const span = document.createElement("span");
                span.className = "composer-completion";
                span.contentEditable = "false";
                span.appendChild(document.createTextNode(completion));
                span.appendChild(document.createTextNode(" "));
                const kbd = document.createElement("kbd");
                kbd.textContent = "Tab";
                span.appendChild(kbd);
                return span;
              },
              { side: 1, key: `completion:${completion}` }
            );
            return DecorationSet.create(doc, [widget]);
          },
        },
      }),
    ];
  },
});
