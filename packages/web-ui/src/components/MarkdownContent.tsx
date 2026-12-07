import React, { useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import rehypeKatex from "rehype-katex";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import { IconCheck } from "../icons.js";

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
 * 将非代码区域内的 LaTeX 定界符 \[...\] 和 \(...\) 转为 remark-math 原生支持的 $$...$$ 和 $...$。
 */
export function normalizeLatexDelimiters(markdown: string): string {
  if (!markdown || (!markdown.includes("\\(") && !markdown.includes("\\["))) {
    return markdown;
  }

  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let inFence = false;
  let fenceChar = "";

  const replaceOutsideInlineCode = (line: string): string => {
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

  let inDisplayBracket = false;
  for (const line of lines) {
    const fenceMatch = line.match(/^\s*(```+|~~~+)/);
    if (fenceMatch) {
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

    const trimmed = line.trim();
    const singleLineDisplay = trimmed.match(/^\\\[([\s\S]+)\\\]$/);
    if (singleLineDisplay) {
      out.push("");
      out.push("$$");
      out.push(singleLineDisplay[1].trim());
      out.push("$$");
      out.push("");
      continue;
    }
    if (trimmed === "\\[") {
      inDisplayBracket = true;
      out.push("");
      out.push("$$");
      continue;
    }
    if (inDisplayBracket && trimmed === "\\]") {
      inDisplayBracket = false;
      out.push("$$");
      out.push("");
      continue;
    }
    if (inDisplayBracket) {
      out.push(line);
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
  const [copied, setCopied] = useState(false);

  const codeElement = React.Children.toArray(props.children).find((child) =>
    React.isValidElement(child)
  ) as React.ReactElement<{ className?: string; children?: React.ReactNode }> | undefined;

  const className = codeElement?.props?.className || "";
  const langMatch = className.match(/language-([A-Za-z0-9_+-]+)/);
  const lang = langMatch ? langMatch[1] : "";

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

  return (
    <div className="md-code-shell">
      <div className="md-code-bar">
        <span className="md-code-lang-label">{lang || "text"}</span>
        <button type="button" className="md-code-copy-btn" onClick={() => void handleCopy()}>
          {copied ? (
            <>
              <IconCheck size={12} /> 已复制
            </>
          ) : (
            "复制"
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

export function MarkdownContent(props: {
  content: string;
  mentionTokens?: string[];
  className?: string;
}) {
  const mentionTokens = props.mentionTokens ?? [];
  const normalized = useMemo(() => normalizeLatexDelimiters(props.content), [props.content]);

  const components = useMemo(
    () => ({
      pre: (p: React.HTMLAttributes<HTMLPreElement>) => <CodeBlockPre {...p} />,
      a: (p: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
        <a {...p} target="_blank" rel="noreferrer" />
      ),
      table: (p: React.TableHTMLAttributes<HTMLTableElement>) => (
        <div className="md-table-wrap">
          <table {...p} />
        </div>
      ),
      p: ({ children, ...rest }: React.HTMLAttributes<HTMLParagraphElement>) => (
        <p {...rest}>{highlightChildrenMentions(children, mentionTokens)}</p>
      ),
      li: ({ children, ...rest }: React.LiHTMLAttributes<HTMLLIElement>) => (
        <li {...rest}>{highlightChildrenMentions(children, mentionTokens)}</li>
      ),
      strong: ({ children, ...rest }: React.HTMLAttributes<HTMLElement>) => (
        <strong {...rest}>{highlightChildrenMentions(children, mentionTokens)}</strong>
      ),
      em: ({ children, ...rest }: React.HTMLAttributes<HTMLElement>) => (
        <em {...rest}>{highlightChildrenMentions(children, mentionTokens)}</em>
      ),
      blockquote: ({ children, ...rest }: React.BlockquoteHTMLAttributes<HTMLQuoteElement>) => (
        <blockquote {...rest}>{highlightChildrenMentions(children, mentionTokens)}</blockquote>
      ),
      td: ({ children, ...rest }: React.TdHTMLAttributes<HTMLTableCellElement>) => (
        <td {...rest}>{highlightChildrenMentions(children, mentionTokens)}</td>
      ),
      th: ({ children, ...rest }: React.ThHTMLAttributes<HTMLTableCellElement>) => (
        <th {...rest}>{highlightChildrenMentions(children, mentionTokens)}</th>
      ),
    }),
    [mentionTokens]
  );

  return (
    <div className={`md-body ${props.className || ""}`.trim()}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm, remarkMath]}
        rehypePlugins={[
          [rehypeKatex, { strict: false, throwOnError: false }],
          [rehypeHighlight, { detect: false, ignoreMissing: true }],
        ]}
        components={components}
      >
        {normalized}
      </ReactMarkdown>
    </div>
  );
}
