import React, { memo, useMemo, useRef, useState } from "react";
import type { MessageRevisionRecord } from "@haoagent/shared";
import { useTranslation } from "react-i18next";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { IconCheck } from "../icons.js";
import { i18n } from "../i18n/index.js";
import zhCNEditor from "../locales/zh-CN/editor.json";
import { remarkChatFiles, type ChatFiles } from "../chat-files.js";
import { rehypeRevisionHighlights } from "./revision-highlight.js";
import { GenUiWidget } from "./GenUiWidget.js";
import { ReferencePill } from "./ReferencePill.js";
import { useLinkRouting } from "./LinkRoutingContext.js";

function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 构建匹配已知 @bot（ID 或显示名）的正则，避免误匹配邮箱地址（如 foo@bar.com）。
 */
export function buildMentionRegex(mentionTokens: string[]): RegExp | null {
  const unique = Array.from(
    new Set(mentionTokens.map((t) => t.trim()).filter(Boolean))
  ).sort((a, b) => b.length - a.length);
  if (unique.length === 0) return null;
  const pattern = unique.map(escapeRegExp).join("|");
  return new RegExp(`(?<![A-Za-z0-9_])(@(?:${pattern}))(?![A-Za-z0-9_-])`, "gi");
}

/**
 * 将纯文本中的 @bot 片段高亮为蓝色样式。
 * mode = "pill" 用于聊天气泡/正文；mode = "inline" 用于输入框镜像层（零宽度偏移，保证光标精准对齐）。
 */
export function renderTextWithMentions(
  text: string,
  mentionTokens: string[],
  mode: "pill" | "inline" = "pill"
): React.ReactNode {
  if (!text) return text;
  const regex = buildMentionRegex(mentionTokens);
  if (!regex) return text;

  const parts: React.ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let key = 0;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) {
      parts.push(text.slice(lastIndex, match.index));
    }
    parts.push(
      <span
        key={key++}
        className={mode === "inline" ? "composer-mention-hl" : "mention-tag"}
      >
        {match[1]}
      </span>
    );
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex === 0) return text;
  if (lastIndex < text.length) {
    parts.push(text.slice(lastIndex));
  }
  return parts;
}

/**
 * 轻量 remark 插件：将段落、引用、列表项中的单个换行（soft break）转为 <br />，
 * 让用户消息里 Shift+Enter 换行（如分点 **(1)** / **(2)**）保持原有分行。
 */
interface MdastNode {
  type: string;
  value?: string;
  children?: MdastNode[];
}

function transformSoftBreaks(node: MdastNode): void {
  if (!Array.isArray(node.children) || node.children.length === 0) return;
  const nextChildren: MdastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && /[\r\n]/.test(child.value)) {
      const parts = child.value.split(/\r?\n/);
      for (let i = 0; i < parts.length; i++) {
        if (parts[i].length > 0) {
          nextChildren.push({ type: "text", value: parts[i] });
        }
        if (i < parts.length - 1) {
          nextChildren.push({ type: "break" });
        }
      }
    } else {
      transformSoftBreaks(child);
      nextChildren.push(child);
    }
  }
  node.children = nextChildren;
}

export function remarkSoftBreaks() {
  return (tree: MdastNode) => {
    transformSoftBreaks(tree);
  };
}

/**
 * 规范化非代码区域内的 LaTeX 定界符：
 * 1. 将 \[...\] 和 \(...\) 转为 remark-math 原生支持的 $$...$$ 和 $...$；
 * 2. 支持引用块（> ...）内的块级公式，以及紧邻正文的独立单行 $$...$$ 块级公式。
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (
    !markdown ||
    (!markdown.includes("\\(") && !markdown.includes("\\[") && !markdown.includes("$$"))
  ) {
    return markdown;
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let inDisplayBracket = false;
  let inDisplayDollar = false;
  let pendingTrailingBlank: string | null = null;

  const ensurePrecedingBlank = (quoteBlank: string) => {
    if (out.length === 0) return;
    if (out[out.length - 1].trim() !== quoteBlank) {
      out.push(quoteBlank);
    }
  };

  const replaceOutsideInlineCode = (line: string): string => {
    if (!line.includes("\\(") && !line.includes("\\[")) return line;
    const segments = line.split(/(`+[^`]*`+)/g);
    return segments
      .map((seg, idx) => {
        if (idx % 2 === 1) return seg;
        return seg
          .replace(/\\\[([\s\S]*?)\\\]/g, (_m, inner: string) => `$$${inner}$$`)
          .replace(/\\\(([\s\S]*?)\\\)/g, (_m, inner: string) => `$${inner}$`);
      })
      .join("");
  };

  const splitQuotePrefix = (line: string): [string, string] => {
    let i = 0;
    let prefixEnd = 0;
    while (i < line.length) {
      let j = i;
      while (j < line.length && /\s/.test(line[j])) j++;
      if (j < line.length && line[j] === ">") {
        j++;
        while (j < line.length && /\s/.test(line[j])) j++;
        prefixEnd = j;
        i = j;
      } else {
        break;
      }
    }
    return [line.slice(0, prefixEnd), line.slice(prefixEnd)];
  };

  for (const line of lines) {
    const [quotePrefix, rest] = splitQuotePrefix(line);
    const quoteBlank = quotePrefix.trimEnd();
    const trimmed = rest.trim();

    if (pendingTrailingBlank !== null) {
      const sameQuoteContext =
        pendingTrailingBlank === ""
          ? trimmed !== ""
          : quoteBlank === pendingTrailingBlank && trimmed !== "";
      if (sameQuoteContext) {
        out.push(pendingTrailingBlank);
      }
      pendingTrailingBlank = null;
    }

    const fenceMatch = rest.match(/^\s*(```+|~~~+)/);
    if (fenceMatch && !inDisplayBracket && !inDisplayDollar) {
      const marker = fenceMatch[1][0];
      if (!inFence) {
        inFence = true;
        fenceChar = marker;
      } else if (marker === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      out.push(line);
      continue;
    }

    if (inFence) {
      out.push(line);
      continue;
    }

    if (inDisplayBracket) {
      if (trimmed === "\\]") {
        inDisplayBracket = false;
        out.push(`${quotePrefix}$$`);
        pendingTrailingBlank = quoteBlank;
      } else {
        out.push(line);
      }
      continue;
    }

    if (inDisplayDollar) {
      if (trimmed === "$$") {
        inDisplayDollar = false;
        out.push(`${quotePrefix}$$`);
        pendingTrailingBlank = quoteBlank;
      } else {
        out.push(line);
      }
      continue;
    }

    const singleLineBracket = trimmed.match(/^\\\[([\s\S]+)\\\]$/);
    if (singleLineBracket && !singleLineBracket[1].includes("\\]")) {
      ensurePrecedingBlank(quoteBlank);
      out.push(`${quotePrefix}$$`);
      out.push(`${quotePrefix}${singleLineBracket[1].trim()}`);
      out.push(`${quotePrefix}$$`);
      pendingTrailingBlank = quoteBlank;
      continue;
    }

    const singleLineDollar = trimmed.match(/^\$\$(.+)\$\$$/);
    if (
      singleLineDollar &&
      !singleLineDollar[1].includes("$$") &&
      singleLineDollar[1].trim().length > 0
    ) {
      ensurePrecedingBlank(quoteBlank);
      out.push(`${quotePrefix}$$`);
      out.push(`${quotePrefix}${singleLineDollar[1].trim()}`);
      out.push(`${quotePrefix}$$`);
      pendingTrailingBlank = quoteBlank;
      continue;
    }

    if (trimmed === "\\[") {
      inDisplayBracket = true;
      ensurePrecedingBlank(quoteBlank);
      out.push(`${quotePrefix}$$`);
      continue;
    }

    if (trimmed === "$$") {
      inDisplayDollar = true;
      ensurePrecedingBlank(quoteBlank);
      out.push(`${quotePrefix}$$`);
      continue;
    }

    out.push(replaceOutsideInlineCode(line));
  }

  return out.join("\n");
}

function extractTextFromReactNode(node: React.ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractTextFromReactNode).join("");
  if (React.isValidElement<{ children?: React.ReactNode }>(node)) {
    return extractTextFromReactNode(node.props.children);
  }
  return "";
}

function CodeBlockPre(props: React.HTMLAttributes<HTMLPreElement>) {
  const { t } = useTranslation("editor");
  const [copied, setCopied] = useState(false);

  const codeElement = React.Children.toArray(props.children).find((child) =>
    React.isValidElement(child)
  ) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;

  const className = codeElement?.props?.className || "";
  const langMatch = className.match(/language-([A-Za-z0-9_+-]+)/);
  const lang = langMatch ? langMatch[1] : "";

  if (lang === "html-widget") {
    const rawHtml = extractTextFromReactNode(codeElement?.props?.children ?? props.children);
    return <GenUiWidget html={rawHtml} title={i18n.t("activity:widget.title", { defaultValue: "Interactive Widget" })} />;
  }

  const handleCopy = async () => {
    const raw = extractTextFromReactNode(codeElement?.props?.children ?? props.children);
    try {
      await navigator.clipboard.writeText(raw.replace(/\n$/, ""));
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  const copiedLabel = i18n.isInitialized ? t("markdown.copied") : zhCNEditor.markdown.copied;
  const copyLabel = i18n.isInitialized ? t("markdown.copy") : zhCNEditor.markdown.copy;

  return (
    <div className="md-code-shell">
      <div className="md-code-bar">
        <span className="md-code-lang-label">{lang || "text"}</span>
        <button type="button" className="md-code-copy-btn" onClick={() => void handleCopy()}>
          {copied ? (
            <>
              <IconCheck size={12} /> {copiedLabel}
            </>
          ) : (
            copyLabel
          )}
        </button>
      </div>
      <pre {...props} className={`md-pre ${props.className || ""}`.trim()} />
    </div>
  );
}

function highlightChildrenMentions(
  children: React.ReactNode,
  mentionTokens: string[]
): React.ReactNode {
  if (mentionTokens.length === 0) return children;
  return React.Children.map(children, (child) => {
    if (typeof child === "string") {
      return renderTextWithMentions(child, mentionTokens, "pill");
    }
    return child;
  });
}

const EMPTY_MENTION_TOKENS: string[] = [];

export interface MarkdownContentProps {
  content: string;
  mentionTokens?: string[];
  className?: string;
  preserveLineBreaks?: boolean;
  files?: ChatFiles;
  revisions?: MessageRevisionRecord[];
  onClickRevision?: (revisionId: string, rect: DOMRect) => void;
}

function areStringArraysEqual(a?: string[], b?: string[]): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areChatFilesEqual(a?: ChatFiles, b?: ChatFiles): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.root === b.root && a.index === b.index && areStringArraysEqual(a.paths, b.paths);
}

function areMarkdownPropsEqual(prev: MarkdownContentProps, next: MarkdownContentProps): boolean {
  return (
    prev.content === next.content &&
    prev.className === next.className &&
    prev.preserveLineBreaks === next.preserveLineBreaks &&
    prev.revisions === next.revisions &&
    areStringArraysEqual(prev.mentionTokens, next.mentionTokens) &&
    areChatFilesEqual(prev.files, next.files)
  );
}

function MarkdownContentImpl(props: MarkdownContentProps) {
  const mentionTokens = props.mentionTokens ?? EMPTY_MENTION_TOKENS;
  const onClickRevisionRef = useRef(props.onClickRevision);
  onClickRevisionRef.current = props.onClickRevision;
  const openFileRef = useRef(props.files?.open);
  openFileRef.current = props.files?.open;
  const linkRouting = useLinkRouting();
  const linkRoutingRef = useRef(linkRouting);
  linkRoutingRef.current = linkRouting;
  const normalized = useMemo(() => normalizeLatexDelimiters(props.content), [props.content]);
  const remarkPlugins = useMemo(
    () => {
      const files = props.files;
      return [remarkGfm, remarkMath, ...(props.preserveLineBreaks ? [remarkSoftBreaks] : []),
        ...(files ? [() => remarkChatFiles(files)] : [])];
    },
    [props.preserveLineBreaks, props.files]
  );
  const rehypePlugins = useMemo(() => {
    const base: Array<unknown> = [
      [rehypeKatex, { strict: false, throwOnError: false }],
      [rehypeHighlight, { detect: false, ignoreMissing: true }],
    ];
    const revisions = props.revisions;
    if (revisions && revisions.some((r) => r.status === "applied")) {
      // KaTeX 会替换带源位置的公式节点，必须先在外层标注修订。
      base.unshift(() => rehypeRevisionHighlights(revisions, normalizeLatexDelimiters));
    }
    return base as React.ComponentProps<typeof ReactMarkdown>["rehypePlugins"];
  }, [props.revisions]);

  const components = useMemo(
    () => ({
      button: ({ node: _node, ...p }: React.ButtonHTMLAttributes<HTMLButtonElement> & { node?: unknown; "data-chat-file"?: string }) => (
        <button
          {...p}
          type="button"
          onClick={(event) => {
            const filePath = p["data-chat-file"];
            if (!filePath) return;
            const line = Number(event.currentTarget.dataset.chatLine) || undefined;
            const openFn = () => openFileRef.current?.(filePath, line);
            if (linkRoutingRef.current) {
              linkRoutingRef.current.handleFileLinkEvent(filePath, event, openFn, line, "primary");
              return;
            }
            openFn();
          }}
          onAuxClick={(event) => {
            if (event.button !== 1) return;
            const filePath = p["data-chat-file"];
            if (!filePath) return;
            const line = Number(event.currentTarget.dataset.chatLine) || undefined;
            const openFn = () => openFileRef.current?.(filePath, line);
            linkRoutingRef.current?.handleFileLinkEvent(filePath, event, openFn, line, "middle");
          }}
        />
      ),
      pre: ({ node: _node, ...p }: React.HTMLAttributes<HTMLPreElement> & { node?: unknown }) => (
        <CodeBlockPre {...p} />
      ),
      a: ({ node: _node, ...p }: React.AnchorHTMLAttributes<HTMLAnchorElement> & { node?: unknown }) => {
        if (typeof p.href === "string" && p.href.startsWith("hao://")) {
          return (
            <ReferencePill
              uri={p.href}
              onOpenFile={(filePath) => openFileRef.current?.(filePath)}
            >
              {p.children}
            </ReferencePill>
          );
        }
        const href = typeof p.href === "string" ? p.href : "";
        return (
          <a
            {...p}
            target="_blank"
            rel="noreferrer"
            onClick={(event) => {
              p.onClick?.(event);
              if (event.defaultPrevented || !href) return;
              linkRoutingRef.current?.handleHttpLinkEvent(href, event, "primary");
            }}
            onAuxClick={(event) => {
              p.onAuxClick?.(event);
              if (event.defaultPrevented || event.button !== 1 || !href) return;
              linkRoutingRef.current?.handleHttpLinkEvent(href, event, "middle");
            }}
          />
        );
      },
      table: ({ node: _node, ...p }: React.TableHTMLAttributes<HTMLTableElement> & { node?: unknown }) => (
        <div className="md-table-wrap">
          <table {...p} />
        </div>
      ),
      p: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLParagraphElement> & { node?: unknown }) => (
        <p {...rest}>{highlightChildrenMentions(children, mentionTokens)}</p>
      ),
      li: ({ node: _node, children, ...rest }: React.LiHTMLAttributes<HTMLLIElement> & { node?: unknown }) => (
        <li {...rest}>{highlightChildrenMentions(children, mentionTokens)}</li>
      ),
      strong: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLElement> & { node?: unknown }) => (
        <strong {...rest}>{highlightChildrenMentions(children, mentionTokens)}</strong>
      ),
      em: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLElement> & { node?: unknown }) => (
        <em {...rest}>{highlightChildrenMentions(children, mentionTokens)}</em>
      ),
      del: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLElement> & { node?: unknown }) => (
        <del {...rest}>{highlightChildrenMentions(children, mentionTokens)}</del>
      ),
      h1: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h1 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h1>
      ),
      h2: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h2 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h2>
      ),
      h3: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h3 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h3>
      ),
      h4: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h4 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h4>
      ),
      h5: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h5 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h5>
      ),
      h6: ({ node: _node, children, ...rest }: React.HTMLAttributes<HTMLHeadingElement> & { node?: unknown }) => (
        <h6 {...rest}>{highlightChildrenMentions(children, mentionTokens)}</h6>
      ),
      blockquote: ({ node: _node, children, ...rest }: React.BlockquoteHTMLAttributes<HTMLQuoteElement> & { node?: unknown }) => (
        <blockquote {...rest}>{highlightChildrenMentions(children, mentionTokens)}</blockquote>
      ),
      td: ({ node: _node, children, ...rest }: React.TdHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
        <td {...rest}>{highlightChildrenMentions(children, mentionTokens)}</td>
      ),
      th: ({ node: _node, children, ...rest }: React.ThHTMLAttributes<HTMLTableCellElement> & { node?: unknown }) => (
        <th {...rest}>{highlightChildrenMentions(children, mentionTokens)}</th>
      ),
    }),
    [mentionTokens]
  );

  const handleRevisionTrigger = (target: EventTarget | null) => {
    if (!onClickRevisionRef.current || !(target instanceof Element)) return;
    const mark = target.closest<HTMLElement>(".msg-revision-mark[data-revision-id]");
    const revisionId = mark?.dataset.revisionId;
    if (!mark || !revisionId) return;
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    onClickRevisionRef.current(revisionId, mark.getBoundingClientRect());
  };

  return (
    <div
      className={`md-body ${props.className || ""}`.trim()}
      onClick={(e) => handleRevisionTrigger(e.target)}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          const target = e.target as HTMLElement | null;
          if (target?.classList.contains("msg-revision-mark")) {
            e.preventDefault();
            handleRevisionTrigger(target);
          }
        }
      }}
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}

export const MarkdownContent = memo(MarkdownContentImpl, areMarkdownPropsEqual);
