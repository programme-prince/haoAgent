import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Range } from "@codemirror/state";
import { Decoration, EditorView, ViewPlugin, WidgetType, type ViewUpdate } from "@codemirror/view";

const inlineStyles: Record<string, string> = {
  StrongEmphasis: "markdown-edit-strong",
  Emphasis: "markdown-edit-emphasis",
  InlineCode: "markdown-edit-code",
  Link: "markdown-edit-link",
  Autolink: "markdown-edit-link",
};

const inlineMarkers = new Set(["EmphasisMark", "CodeMark"]);

class Bullet extends WidgetType {
  toDOM() {
    const span = document.createElement("span");
    span.textContent = "•";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

const hidden = Decoration.replace({});
const bullet = Decoration.replace({ widget: new Bullet() });

function decorate(view: EditorView) {
  const { state } = view;
  const ranges: Range<Decoration>[] = [];
  const seen = new Set<string>();
  for (const visible of view.visibleRanges) {
    syntaxTree(state).iterate({
      from: visible.from,
      to: visible.to,
      enter(node) {
        const { name, from, to } = node;
        const key = `${name}:${from}:${to}`;
        if (seen.has(key)) return;
        seen.add(key);

        const heading = /^(?:ATX|Setext)Heading([1-6])$/.exec(name);
        if (heading) {
          const line = state.doc.lineAt(from);
          ranges.push(Decoration.line({ class: `markdown-edit-heading markdown-edit-h${heading[1]}` }).range(line.from));
        }

        const inlineStyle = inlineStyles[name];
        if (inlineStyle && from < to) {
          ranges.push(Decoration.mark({ class: inlineStyle }).range(from, to));
        }

        if (name === "Blockquote" || name === "FencedCode" || name === "CodeBlock") {
          const className = name === "Blockquote" ? "markdown-edit-quote" : "markdown-edit-code-block";
          const start = state.doc.lineAt(Math.max(from, visible.from)).number;
          const end = state.doc.lineAt(Math.min(to, visible.to)).number;
          for (let i = start; i <= end; i++) {
            ranges.push(Decoration.line({ class: className }).range(state.doc.line(i).from));
          }
        }

        const line = state.doc.lineAt(from);
        const activeLine = view.hasFocus && state.selection.ranges.some(selection => selection.from <= line.to && selection.to >= line.from);
        if (activeLine) return;

        // A link's label stays editable. Its destination reappears on the active line.
        if (name === "Link" && to <= line.to) {
          const [opening, closing] = node.node.getChildren("LinkMark");
          if (opening && closing && opening.to < closing.from) {
            ranges.push(hidden.range(opening.from, opening.to), hidden.range(closing.from, to));
          }
        }

        const parent = node.node.parent?.name;
        const hideMarker = name === "HeaderMark" || name === "QuoteMark"
          || (inlineMarkers.has(name) && parent !== "FencedCode");
        const unorderedMarker = name === "ListMark" && to - from === 1;
        if (!hideMarker && !unorderedMarker) return;

        const end = name === "HeaderMark" || name === "QuoteMark"
          ? to + (state.sliceDoc(to, Math.min(to + 1, line.to)) === " " ? 1 : 0)
          : to;
        ranges.push((unorderedMarker ? bullet : hidden).range(from, end));
      },
    });
  }
  const builder = new RangeSetBuilder<Decoration>();
  ranges.sort((a, b) => a.from - b.from || a.value.startSide - b.value.startSide);
  for (const range of ranges) builder.add(range.from, range.to, range.value);
  return builder.finish();
}

export const markdownEditing = ViewPlugin.fromClass(class {
  decorations;

  constructor(view: EditorView) {
    this.decorations = decorate(view);
  }

  update(update: ViewUpdate) {
    if (update.docChanged || update.viewportChanged || update.selectionSet || update.focusChanged
      || syntaxTree(update.startState) !== syntaxTree(update.state)) {
      this.decorations = decorate(update.view);
    }
  }
}, { decorations: plugin => plugin.decorations });
