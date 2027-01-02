import {
  createEmptyParsedDocument,
  shouldSkipNavParsing,
  type NavDeclaration,
  type NavExport,
  type NavImport,
  type NavImportBinding,
  type NavOccurrence,
  type NavParsedDocument,
  type NavRange,
  type NavScope,
  type NavSymbol,
  type NavSymbolKind,
} from "./types.js";

const enum TokKind {
  Ident,
  String,
  Number,
  Punct,
  EOF,
}

interface Token {
  kind: TokKind;
  value: string;
  start: number;
  end: number;
  line: number;
  col: number;
  endLine: number;
  endCol: number;
  /** True if a line break occurred between the previous token and this one. */
  lineBreakBefore: boolean;
}

const TS_KEYWORDS = new Set([
  "await", "break", "case", "catch", "class", "const", "continue", "debugger",
  "default", "delete", "do", "else", "enum", "export", "extends", "false",
  "finally", "for", "function", "if", "import", "in", "instanceof", "interface",
  "let", "new", "null", "return", "super", "switch", "this", "throw", "true",
  "try", "type", "typeof", "undefined", "var", "void", "while", "with", "yield",
  "async", "declare", "abstract", "readonly", "public", "private", "protected",
  "static", "override", "implements", "namespace", "module", "as", "from", "of",
]);

const REGEX_PREV_KEYWORDS = new Set([
  "return", "throw", "case", "in", "of", "instanceof", "typeof", "void", "delete",
  "new", "do", "else", "yield", "await",
]);

const REGEX_PREV_PUNCT = new Set([
  "(", "[", "{", ",", ";", ":", "?", "=", "==", "===", "!=", "!==", "<", ">",
  "<=", ">=", "+", "-", "*", "/", "%", "**", "&", "|", "^", "~", "!", "&&", "||",
  "??", "=>", "+=", "-=", "*=", "/=",
]);

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 || // _
    ch === 36 || // $
    ch >= 128
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function makeRange(startLine: number, startColumn: number, endLine: number, endColumn: number): NavRange {
  return { startLine, startColumn, endLine, endColumn };
}

/**
 * Strictly linear O(N) TypeScript / JavaScript / TSX / JSX tokenizer.
 * Tracks nested template literal `${...}` braces, comments, strings, and regex literals
 * without any backtracking regexes.
 */
function tokenize(code: string): Token[] {
  const tokens: Token[] = [];
  const len = code.length;
  let i = 0;
  let line = 1;
  let col = 1;
  let lineBreakBefore = false;
  const templateBraceDepths: number[] = [];
  let braceDepth = 0;

  const advance = () => {
    const ch = code.charCodeAt(i++);
    if (ch === 10) {
      line += 1;
      col = 1;
      lineBreakBefore = true;
    } else if (ch === 13) {
      if (i < len && code.charCodeAt(i) === 10) i += 1;
      line += 1;
      col = 1;
      lineBreakBefore = true;
    } else {
      col += 1;
    }
    return ch;
  };

  const canStartRegex = (): boolean => {
    if (tokens.length === 0) return true;
    const prev = tokens[tokens.length - 1];
    if (prev.kind === TokKind.Punct) return REGEX_PREV_PUNCT.has(prev.value);
    if (prev.kind === TokKind.Ident) return REGEX_PREV_KEYWORDS.has(prev.value);
    return false;
  };

  const scanString = (quote: number) => {
    const start = i;
    const startLine = line;
    const startCol = col;
    const hadNl = lineBreakBefore;
    lineBreakBefore = false;
    advance(); // opening quote
    while (i < len) {
      const ch = code.charCodeAt(i);
      if (ch === 92) { // backslash
        advance();
        if (i < len) advance();
        continue;
      }
      if (ch === quote) {
        advance();
        break;
      }
      advance();
    }
    const raw = code.slice(start, i);
    const inner = raw.length >= 2 && raw.charCodeAt(raw.length - 1) === quote ? raw.slice(1, -1) : raw.slice(1);
    tokens.push({
      kind: TokKind.String,
      value: inner,
      start,
      end: i,
      line: startLine,
      col: startCol,
      endLine: line,
      endCol: col,
      lineBreakBefore: hadNl,
    });
  };

  const scanTemplateChunk = (starting: boolean) => {
    const start = i;
    const startLine = line;
    const startCol = col;
    const hadNl = starting ? lineBreakBefore : false;
    if (starting) {
      lineBreakBefore = false;
      advance(); // opening backtick
    }
    while (i < len) {
      const ch = code.charCodeAt(i);
      if (ch === 92) {
        advance();
        if (i < len) advance();
        continue;
      }
      if (ch === 96) { // closing backtick
        advance();
        break;
      }
      if (ch === 36 && i + 1 < len && code.charCodeAt(i + 1) === 123) { // ${
        advance();
        advance();
        braceDepth += 1;
        templateBraceDepths.push(braceDepth);
        break;
      }
      advance();
    }
    if (starting) {
      tokens.push({
        kind: TokKind.String,
        value: code.slice(start + 1, Math.max(start + 1, i - 1)),
        start,
        end: i,
        line: startLine,
        col: startCol,
        endLine: line,
        endCol: col,
        lineBreakBefore: hadNl,
      });
    }
  };

  while (i < len) {
    const ch = code.charCodeAt(i);

    // Whitespace
    if (ch === 32 || ch === 9 || ch === 11 || ch === 12 || ch === 160 || ch === 0xfeff) {
      i += 1;
      col += 1;
      continue;
    }
    if (ch === 10 || ch === 13) {
      advance();
      continue;
    }

    // Comments
    if (ch === 47 && i + 1 < len) {
      const next = code.charCodeAt(i + 1);
      if (next === 47) {
        i += 2;
        col += 2;
        while (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) {
          i += 1;
          col += 1;
        }
        continue;
      }
      if (next === 42) {
        i += 2;
        col += 2;
        while (i < len) {
          if (code.charCodeAt(i) === 42 && i + 1 < len && code.charCodeAt(i + 1) === 47) {
            i += 2;
            col += 2;
            break;
          }
          advance();
        }
        continue;
      }
      if (canStartRegex()) {
        const hadNl = lineBreakBefore;
        lineBreakBefore = false;
        const start = i;
        const startLine = line;
        const startCol = col;
        advance(); // /
        let inClass = false;
        while (i < len) {
          const rc = code.charCodeAt(i);
          if (rc === 10 || rc === 13) break;
          if (rc === 92) {
            advance();
            if (i < len && code.charCodeAt(i) !== 10 && code.charCodeAt(i) !== 13) advance();
            continue;
          }
          if (rc === 91) inClass = true;
          else if (rc === 93) inClass = false;
          else if (rc === 47 && !inClass) {
            advance();
            while (i < len && isIdentPart(code.charCodeAt(i))) advance();
            break;
          }
          advance();
        }
        tokens.push({
          kind: TokKind.String,
          value: "",
          start,
          end: i,
          line: startLine,
          col: startCol,
          endLine: line,
          endCol: col,
          lineBreakBefore: hadNl,
        });
        continue;
      }
    }

    // Strings
    if (ch === 34 || ch === 39) {
      scanString(ch);
      continue;
    }

    // Template literal
    if (ch === 96) {
      scanTemplateChunk(true);
      continue;
    }

    // Template interpolation closing brace
    if (ch === 125 && templateBraceDepths.length > 0 && braceDepth === templateBraceDepths[templateBraceDepths.length - 1]) {
      templateBraceDepths.pop();
      braceDepth -= 1;
      advance();
      scanTemplateChunk(false);
      continue;
    }

    // Identifiers
    if (isIdentStart(ch)) {
      const hadNl = lineBreakBefore;
      lineBreakBefore = false;
      const start = i;
      const startLine = line;
      const startCol = col;
      advance();
      while (i < len && isIdentPart(code.charCodeAt(i))) {
        advance();
      }
      tokens.push({
        kind: TokKind.Ident,
        value: code.slice(start, i),
        start,
        end: i,
        line: startLine,
        col: startCol,
        endLine: line,
        endCol: col,
        lineBreakBefore: hadNl,
      });
      continue;
    }

    // Numbers
    if (ch >= 48 && ch <= 57) {
      const hadNl = lineBreakBefore;
      lineBreakBefore = false;
      const start = i;
      const startLine = line;
      const startCol = col;
      advance();
      while (i < len) {
        const nc = code.charCodeAt(i);
        if ((nc >= 48 && nc <= 57) || nc === 95 || nc === 46 || (nc >= 65 && nc <= 90) || (nc >= 97 && nc <= 122)) {
          advance();
        } else {
          break;
        }
      }
      tokens.push({
        kind: TokKind.Number,
        value: code.slice(start, i),
        start,
        end: i,
        line: startLine,
        col: startCol,
        endLine: line,
        endCol: col,
        lineBreakBefore: hadNl,
      });
      continue;
    }

    // Punctuation (multi-char operators)
    const hadNl = lineBreakBefore;
    lineBreakBefore = false;
    const start = i;
    const startLine = line;
    const startCol = col;
    const c1 = code[i];
    const c2 = code[i + 1] ?? "";
    const c3 = code[i + 2] ?? "";
    const three = c1 + c2 + c3;
    const two = c1 + c2;
    let value = c1;
    if (three === "===" || three === "!==" || three === "..." || three === "??=" || three === "&&=" || three === "||=" || three === ">>>") {
      value = three;
      i += 3;
      col += 3;
    } else if (
      two === "=>" || two === "==" || two === "!=" || two === "<=" || two === ">=" ||
      two === "&&" || two === "||" || two === "??" || two === "?." || two === "++" ||
      two === "--" || two === "+=" || two === "-=" || two === "*=" || two === "/=" ||
      two === "%=" || two === "**" || two === "<<" || two === ">>"
    ) {
      value = two;
      i += 2;
      col += 2;
    } else {
      i += 1;
      col += 1;
      if (value === "{") braceDepth += 1;
      else if (value === "}" && braceDepth > 0) braceDepth -= 1;
    }
    tokens.push({
      kind: TokKind.Punct,
      value,
      start,
      end: i,
      line: startLine,
      col: startCol,
      endLine: line,
      endCol: col,
      lineBreakBefore: hadNl,
    });
  }

  return tokens;
}

/** Extracts the preceding JSDoc or contiguous single-line comment block above `declStartOffset`. */
function extractPrecedingDoc(code: string, declStartOffset: number): string | undefined {
  let end = declStartOffset;
  while (end > 0) {
    const ch = code.charCodeAt(end - 1);
    if (ch === 32 || ch === 9 || ch === 10 || ch === 13) end -= 1;
    else break;
  }
  if (end <= 1) return undefined;

  // Block comment ending with */
  if (code.charCodeAt(end - 2) === 42 && code.charCodeAt(end - 1) === 47) {
    const open = code.lastIndexOf("/*", end - 2);
    if (open !== -1) {
      const between = code.slice(end, declStartOffset);
      // Ensure no blank line separates the doc comment from the declaration
      if (!/\r?\n[ \t]*\r?\n/.test(between)) {
        const body = code.slice(open + 2, end - 2);
        const cleaned = body
          .split(/\r?\n/)
          .map((line) => {
            let s = line.trim();
            if (s.startsWith("*")) s = s.slice(1).trimStart();
            return s;
          })
          .join("\n")
          .trim();
        if (cleaned) return cleaned.slice(0, 1200);
      }
    }
  }

  // Contiguous // comment lines
  const lines: string[] = [];
  let cursor = end;
  while (cursor > 0) {
    const prevNl = code.lastIndexOf("\n", cursor - 1);
    const lineStart = prevNl === -1 ? 0 : prevNl + 1;
    const rawLine = code.slice(lineStart, cursor).trim();
    if (rawLine.startsWith("//")) {
      lines.push(rawLine.replace(/^\/\/+\s?/, ""));
      if (prevNl === -1) break;
      cursor = prevNl;
    } else {
      break;
    }
  }
  if (lines.length > 0) {
    lines.reverse();
    return lines.join("\n").trim().slice(0, 1200);
  }
  return undefined;
}

/** Extracts a concise multi-line signature starting at `startOffset` up to body `{` or `;`. */
function extractSignature(code: string, startOffset: number): string {
  const maxEnd = Math.min(code.length, startOffset + 420);
  let i = startOffset;
  let parenDepth = 0;
  let angleDepth = 0;
  let bracketDepth = 0;
  while (i < maxEnd) {
    const ch = code[i];
    if (ch === "'" || ch === "\"" || ch === "`") {
      const q = ch;
      i += 1;
      while (i < maxEnd && code[i] !== q) {
        if (code[i] === "\\") i += 1;
        i += 1;
      }
      i += 1;
      continue;
    }
    if (ch === "(") parenDepth += 1;
    else if (ch === ")" && parenDepth > 0) parenDepth -= 1;
    else if (ch === "<") angleDepth += 1;
    else if (ch === ">" && angleDepth > 0 && code[i - 1] !== "=") angleDepth -= 1;
    else if (ch === "[") bracketDepth += 1;
    else if (ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    else if (parenDepth === 0 && angleDepth === 0 && bracketDepth === 0) {
      if (ch === "{" || ch === ";" || (ch === "=" && code[i + 1] !== ">")) {
        break;
      }
    }
    i += 1;
  }
  return code.slice(startOffset, i).trim().replace(/[ \t]+/g, " ");
}

function findMatchingBrace(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].kind === TokKind.Punct) {
      if (tokens[i].value === "{") depth += 1;
      else if (tokens[i].value === "}") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return tokens.length - 1;
}

function findMatchingParen(tokens: Token[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i += 1) {
    if (tokens[i].kind === TokKind.Punct) {
      if (tokens[i].value === "(") depth += 1;
      else if (tokens[i].value === ")") {
        depth -= 1;
        if (depth === 0) return i;
      }
    }
  }
  return tokens.length - 1;
}

function skipTypeParams(tokens: Token[], idx: number): number {
  if (tokens[idx]?.kind !== TokKind.Punct || tokens[idx].value !== "<") return idx;
  let depth = 0;
  for (let i = idx; i < tokens.length; i += 1) {
    if (tokens[i].kind === TokKind.Punct) {
      if (tokens[i].value === "<") depth += 1;
      else if (tokens[i].value === ">") {
        depth -= 1;
        if (depth === 0) return i + 1;
      } else if (tokens[i].value === ">>") {
        depth -= 2;
        if (depth <= 0) return i + 1;
      }
    }
  }
  return idx;
}

export function parseTsDocument(code: string, language = "typescript"): NavParsedDocument {
  const skip = shouldSkipNavParsing(code);
  if (skip) return createEmptyParsedDocument(language, skip);

  const tokens = tokenize(code);
  const rootScope: NavScope = {
    id: 0,
    parentId: null,
    startOffset: 0,
    endOffset: code.length,
    declarations: new Map(),
  };
  const scopes: NavScope[] = [rootScope];
  const symbols: NavSymbol[] = [];
  const declarations: NavDeclaration[] = [];
  const imports: NavImport[] = [];
  const exports: NavExport[] = [];
  const occurrences: NavOccurrence[] = [];

  const createScope = (parentId: number, startOffset: number, endOffset: number): NavScope => {
    const scope: NavScope = {
      id: scopes.length,
      parentId,
      startOffset,
      endOffset,
      declarations: new Map(),
    };
    scopes.push(scope);
    return scope;
  };

  // Track scope by token index range
  const scopeStack: Array<{ scope: NavScope; closeBraceIdx: number }> = [
    { scope: rootScope, closeBraceIdx: tokens.length },
  ];

  const currentScope = () => scopeStack[scopeStack.length - 1].scope;

  const registerDecl = (
    name: string,
    kind: NavSymbolKind,
    nameTok: Token,
    declStartTok: Token,
    declEndTok: Token,
    scope: NavScope,
    exported: boolean,
    parentSymbol: NavSymbol | null,
    overrideSig?: string,
  ): NavSymbol => {
    const selectionRange = makeRange(nameTok.line, nameTok.col, nameTok.endLine, nameTok.endCol);
    const range = makeRange(declStartTok.line, declStartTok.col, declEndTok.endLine, declEndTok.endCol);
    const signature = overrideSig ?? extractSignature(code, declStartTok.start);
    const doc = extractPrecedingDoc(code, declStartTok.start);
    const decl: NavDeclaration = {
      name,
      kind,
      selectionRange,
      range,
      signature,
      doc,
      scopeId: scope.id,
      exported,
    };
    declarations.push(decl);
    if (!scope.declarations.has(name)) {
      scope.declarations.set(name, decl);
    }
    const sym: NavSymbol = {
      name,
      kind,
      range,
      selectionRange,
      signature,
      doc,
      scopeId: scope.id,
      exported,
      children: [],
    };
    if (parentSymbol) parentSymbol.children.push(sym);
    else symbols.push(sym);
    return sym;
  };

  // Track enclosing container symbol (class, interface, enum, namespace, object literal) for outline nesting
  const containerStack: Array<{ symbol: NavSymbol | null; closeBraceIdx: number; isClassLike: boolean; isObjectLike: boolean }> = [
    { symbol: null, closeBraceIdx: tokens.length, isClassLike: false, isObjectLike: false },
  ];

  const popEndedScopes = (idx: number) => {
    while (scopeStack.length > 1 && idx > scopeStack[scopeStack.length - 1].closeBraceIdx) {
      scopeStack.pop();
    }
    while (containerStack.length > 1 && idx > containerStack[containerStack.length - 1].closeBraceIdx) {
      containerStack.pop();
    }
  };

  const parseImportBindings = (startIdx: number, endIdx: number): NavImportBinding[] => {
    const bindings: NavImportBinding[] = [];
    let i = startIdx;
    let isTypeOnly = false;
    if (tokens[i]?.kind === TokKind.Ident && tokens[i].value === "type") {
      isTypeOnly = true;
      i += 1;
    }
    while (i < endIdx) {
      const tok = tokens[i];
      if (!tok) break;
      if (tok.kind === TokKind.Punct && tok.value === ",") {
        i += 1;
        continue;
      }
      if (tok.kind === TokKind.Punct && tok.value === "*") {
        if (tokens[i + 1]?.value === "as" && tokens[i + 2]?.kind === TokKind.Ident) {
          bindings.push({ local: tokens[i + 2].value, imported: "*", isTypeOnly });
          i += 3;
          continue;
        }
      }
      if (tok.kind === TokKind.Punct && tok.value === "{") {
        i += 1;
        while (i < endIdx && tokens[i]?.value !== "}") {
          if (tokens[i]?.kind === TokKind.Punct && tokens[i].value === ",") {
            i += 1;
            continue;
          }
          let itemTypeOnly = isTypeOnly;
          if (tokens[i]?.kind === TokKind.Ident && tokens[i].value === "type" && tokens[i + 1]?.kind === TokKind.Ident && tokens[i + 1].value !== "as") {
            itemTypeOnly = true;
            i += 1;
          }
          const importedTok = tokens[i];
          if (importedTok?.kind === TokKind.Ident) {
            if (tokens[i + 1]?.kind === TokKind.Ident && tokens[i + 1].value === "as" && tokens[i + 2]?.kind === TokKind.Ident) {
              bindings.push({ imported: importedTok.value, local: tokens[i + 2].value, isTypeOnly: itemTypeOnly });
              i += 3;
            } else {
              bindings.push({ imported: importedTok.value, local: importedTok.value, isTypeOnly: itemTypeOnly });
              i += 1;
            }
          } else {
            i += 1;
          }
        }
        i += 1;
        continue;
      }
      if (tok.kind === TokKind.Ident && tok.value !== "from") {
        bindings.push({ local: tok.value, imported: "default", isTypeOnly });
        i += 1;
        continue;
      }
      i += 1;
    }
    return bindings;
  };

  const registerParamsInScope = (openParenIdx: number, closeParenIdx: number, fnScope: NavScope) => {
    let depth = 0;
    for (let p = openParenIdx + 1; p < closeParenIdx; p += 1) {
      const pt = tokens[p];
      if (pt.kind === TokKind.Punct) {
        if (pt.value === "(" || pt.value === "[" || pt.value === "{") depth += 1;
        else if (pt.value === ")" || pt.value === "]" || pt.value === "}") depth = Math.max(0, depth - 1);
        continue;
      }
      if (depth === 0 && pt.kind === TokKind.Ident && !TS_KEYWORDS.has(pt.value)) {
        const prev = tokens[p - 1];
        const next = tokens[p + 1];
        const isParamName =
          (prev?.value === "(" || prev?.value === "," || prev?.value === "..." ||
            prev?.value === "public" || prev?.value === "private" || prev?.value === "protected" || prev?.value === "readonly") &&
          (!next || next.value === ":" || next.value === "?" || next.value === "," || next.value === "=" || next.value === ")");
        if (isParamName) {
          const range = makeRange(pt.line, pt.col, pt.endLine, pt.endCol);
          if (!fnScope.declarations.has(pt.value)) {
            fnScope.declarations.set(pt.value, {
              name: pt.value,
              kind: "variable",
              selectionRange: range,
              range,
              scopeId: fnScope.id,
            });
          }
        }
      }
    }
  };

  const modifiers = new Set(["export", "default", "async", "declare", "abstract", "public", "private", "protected", "static", "readonly", "override"]);

  for (let i = 0; i < tokens.length; i += 1) {
    popEndedScopes(i);
    const tok = tokens[i];
    const prev = i > 0 ? tokens[i - 1] : undefined;
    const next = i + 1 < tokens.length ? tokens[i + 1] : undefined;

    // 1. Dynamic import('...') and require('...')
    if (
      tok.kind === TokKind.Ident &&
      (tok.value === "import" || tok.value === "require") &&
      next?.kind === TokKind.Punct &&
      next.value === "(" &&
      tokens[i + 2]?.kind === TokKind.String &&
      tokens[i + 3]?.kind === TokKind.Punct &&
      tokens[i + 3].value === ")"
    ) {
      const strTok = tokens[i + 2];
      imports.push({
        specifier: strTok.value,
        specifierRange: makeRange(strTok.line, strTok.col + 1, strTok.endLine, Math.max(strTok.col + 1, strTok.endCol - 1)),
        bindings: [],
      });
    }

    // 2. Static `import ... from 'spec'` or side-effect `import 'spec'`
    if (tok.kind === TokKind.Ident && tok.value === "import" && next?.value !== "(" && next?.value !== ".") {
      let j = i + 1;
      if (tokens[j]?.kind === TokKind.String) {
        const strTok = tokens[j];
        imports.push({
          specifier: strTok.value,
          specifierRange: makeRange(strTok.line, strTok.col + 1, strTok.endLine, Math.max(strTok.col + 1, strTok.endCol - 1)),
          bindings: [],
        });
        i = j;
        continue;
      }
      while (j < tokens.length && !(tokens[j].kind === TokKind.Ident && tokens[j].value === "from") && tokens[j].value !== ";") {
        j += 1;
      }
      if (tokens[j]?.value === "from" && tokens[j + 1]?.kind === TokKind.String) {
        const strTok = tokens[j + 1];
        const bindings = parseImportBindings(i + 1, j);
        imports.push({
          specifier: strTok.value,
          specifierRange: makeRange(strTok.line, strTok.col + 1, strTok.endLine, Math.max(strTok.col + 1, strTok.endCol - 1)),
          bindings,
        });
        for (const b of bindings) {
          // Record local import binding occurrence for highlighting/references
          for (let k = i + 1; k < j; k += 1) {
            if (tokens[k].kind === TokKind.Ident && tokens[k].value === b.local) {
              const r = makeRange(tokens[k].line, tokens[k].col, tokens[k].endLine, tokens[k].endCol);
              occurrences.push({
                name: b.local,
                range: r,
                offset: tokens[k].start,
                scopeId: currentScope().id,
                isWrite: true,
                isDeclaration: true,
                isMemberAccess: false,
              });
              break;
            }
          }
        }
        i = j + 1;
        continue;
      }
    }

    // 3. Export statements (`export { ... } from '...'`, `export * from '...'`, `export default ...`)
    if (tok.kind === TokKind.Ident && tok.value === "export") {
      if (next?.value === "*" && (tokens[i + 2]?.value === "from" || tokens[i + 2]?.value === "as")) {
        let j = i + 2;
        let namespaceAlias: string | undefined;
        if (tokens[j]?.value === "as" && tokens[j + 1]?.kind === TokKind.Ident) {
          namespaceAlias = tokens[j + 1].value;
          j += 2;
        }
        if (tokens[j]?.value === "from" && tokens[j + 1]?.kind === TokKind.String) {
          const strTok = tokens[j + 1];
          const specRange = makeRange(strTok.line, strTok.col + 1, strTok.endLine, Math.max(strTok.col + 1, strTok.endCol - 1));
          imports.push({
            specifier: strTok.value,
            specifierRange: specRange,
            isReExport: true,
            isExportAll: !namespaceAlias,
            bindings: namespaceAlias ? [{ local: namespaceAlias, imported: "*" }] : [],
          });
          exports.push({
            exported: namespaceAlias ?? "*",
            local: namespaceAlias ? "*" : "*",
            source: strTok.value,
          });
          i = j + 1;
          continue;
        }
      }
      if (next?.value === "{" || (next?.value === "type" && tokens[i + 2]?.value === "{")) {
        const braceStart = next.value === "{" ? i + 1 : i + 2;
        const braceEnd = findMatchingBrace(tokens, braceStart);
        const bindings = parseImportBindings(braceStart, braceEnd + 1);
        const afterBrace = tokens[braceEnd + 1];
        if (afterBrace?.value === "from" && tokens[braceEnd + 2]?.kind === TokKind.String) {
          const strTok = tokens[braceEnd + 2];
          imports.push({
            specifier: strTok.value,
            specifierRange: makeRange(strTok.line, strTok.col + 1, strTok.endLine, Math.max(strTok.col + 1, strTok.endCol - 1)),
            isReExport: true,
            bindings: bindings.map((b) => ({ imported: b.imported, local: b.local, isTypeOnly: b.isTypeOnly })),
          });
          for (const b of bindings) {
            exports.push({ exported: b.local, local: b.imported, source: strTok.value });
          }
          i = braceEnd + 2;
          continue;
        }
        for (const b of bindings) {
          exports.push({ exported: b.local, local: b.imported });
        }
      }
    }

    // Track whether `export` / `default` modifiers precede the current declaration
    const lookbackMods = new Set<string>();
    let declStartIdx = i;
    for (let m = i - 1; m >= 0; m -= 1) {
      const mt = tokens[m];
      if (mt.kind === TokKind.Ident && modifiers.has(mt.value)) {
        lookbackMods.add(mt.value);
        declStartIdx = m;
      } else if (mt.kind === TokKind.Punct && mt.value === "*") {
        continue;
      } else {
        break;
      }
    }
    const isExported = lookbackMods.has("export");
    const isDefault = lookbackMods.has("default");
    const declStartTok = tokens[declStartIdx] ?? tok;
    const activeContainer = containerStack[containerStack.length - 1];

    // 4. Function declaration: `function name(...) {`
    if (tok.kind === TokKind.Ident && tok.value === "function" && prev?.value !== ".") {
      let nameIdx = i + 1;
      if (tokens[nameIdx]?.value === "*") nameIdx += 1;
      const nameTok = tokens[nameIdx];
      if (nameTok?.kind === TokKind.Ident) {
        const afterName = skipTypeParams(tokens, nameIdx + 1);
        const openParen = tokens[afterName]?.value === "(" ? afterName : -1;
        const closeParen = openParen !== -1 ? findMatchingParen(tokens, openParen) : -1;
        let bodyOpen = -1;
        if (closeParen !== -1) {
          for (let k = closeParen + 1; k < Math.min(tokens.length, closeParen + 40); k += 1) {
            if (tokens[k].value === "{") { bodyOpen = k; break; }
            if (tokens[k].value === ";") break;
          }
        }
        const closeBrace = bodyOpen !== -1 ? findMatchingBrace(tokens, bodyOpen) : Math.max(nameIdx, closeParen);
        const sym = registerDecl(
          nameTok.value,
          "function",
          nameTok,
          declStartTok,
          tokens[closeBrace] ?? nameTok,
          currentScope(),
          isExported,
          activeContainer.symbol,
        );
        if (isExported) {
          exports.push({
            exported: isDefault ? "default" : nameTok.value,
            local: nameTok.value,
            range: sym.range,
            selectionRange: sym.selectionRange,
          });
        }
        if (bodyOpen !== -1) {
          const fnScope = createScope(currentScope().id, tokens[bodyOpen].start, tokens[closeBrace].end);
          if (openParen !== -1 && closeParen !== -1) registerParamsInScope(openParen, closeParen, fnScope);
          scopeStack.push({ scope: fnScope, closeBraceIdx: closeBrace });
          containerStack.push({ symbol: sym, closeBraceIdx: closeBrace, isClassLike: false, isObjectLike: false });
        }
        occurrences.push({
          name: nameTok.value,
          range: sym.selectionRange,
          offset: nameTok.start,
          scopeId: sym.scopeId,
          isWrite: true,
          isDeclaration: true,
          isMemberAccess: false,
        });
        i = nameIdx;
        continue;
      }
    }

    // 5. Class / Interface / Enum / Namespace declarations
    if (
      tok.kind === TokKind.Ident &&
      (tok.value === "class" || tok.value === "interface" || tok.value === "enum" || tok.value === "namespace") &&
      prev?.value !== "." &&
      next?.kind === TokKind.Ident
    ) {
      const kind: NavSymbolKind = tok.value === "class"
        ? "class"
        : tok.value === "interface"
          ? "interface"
          : tok.value === "enum"
            ? "enum"
            : "namespace";
      const nameTok = next;
      let bodyOpen = -1;
      for (let k = i + 2; k < Math.min(tokens.length, i + 40); k += 1) {
        if (tokens[k].value === "{") { bodyOpen = k; break; }
        if (tokens[k].value === ";") break;
      }
      const closeBrace = bodyOpen !== -1 ? findMatchingBrace(tokens, bodyOpen) : nameTok ? i + 1 : i;
      const sym = registerDecl(
        nameTok.value,
        kind,
        nameTok,
        declStartTok,
        tokens[closeBrace] ?? nameTok,
        currentScope(),
        isExported,
        activeContainer.symbol,
      );
      if (isExported) {
        exports.push({
          exported: isDefault ? "default" : nameTok.value,
          local: nameTok.value,
          range: sym.range,
          selectionRange: sym.selectionRange,
        });
      }
      if (bodyOpen !== -1) {
        const clsScope = createScope(currentScope().id, tokens[bodyOpen].start, tokens[closeBrace].end);
        scopeStack.push({ scope: clsScope, closeBraceIdx: closeBrace });
        containerStack.push({ symbol: sym, closeBraceIdx: closeBrace, isClassLike: true, isObjectLike: false });
      }
      occurrences.push({
        name: nameTok.value,
        range: sym.selectionRange,
        offset: nameTok.start,
        scopeId: sym.scopeId,
        isWrite: true,
        isDeclaration: true,
        isMemberAccess: false,
      });
      i += 1;
      continue;
    }

    // 6. Type alias: `type Foo = ...`
    if (tok.kind === TokKind.Ident && tok.value === "type" && prev?.value !== "." && next?.kind === TokKind.Ident && !TS_KEYWORDS.has(next.value)) {
      const nameTok = next;
      const afterName = skipTypeParams(tokens, i + 2);
      if (tokens[afterName]?.value === "=") {
        let endIdx = afterName + 1;
        let depth = 0;
        while (endIdx < tokens.length) {
          const et = tokens[endIdx];
          if (et.value === "{" || et.value === "(" || et.value === "[") depth += 1;
          else if (et.value === "}" || et.value === ")" || et.value === "]") depth = Math.max(0, depth - 1);
          else if (depth === 0 && (et.value === ";" || (et.lineBreakBefore && !et.value.startsWith("|") && !et.value.startsWith("&")))) {
            break;
          }
          endIdx += 1;
        }
        const sym = registerDecl(
          nameTok.value,
          "type",
          nameTok,
          declStartTok,
          tokens[Math.max(i + 1, endIdx - 1)] ?? nameTok,
          currentScope(),
          isExported,
          activeContainer.symbol,
        );
        if (isExported) {
          exports.push({
            exported: nameTok.value,
            local: nameTok.value,
            range: sym.range,
            selectionRange: sym.selectionRange,
          });
        }
        occurrences.push({
          name: nameTok.value,
          range: sym.selectionRange,
          offset: nameTok.start,
          scopeId: sym.scopeId,
          isWrite: true,
          isDeclaration: true,
          isMemberAccess: false,
          isTypePosition: true,
        });
        i += 1;
        continue;
      }
    }

    // 7. Variable declarations: `const/let/var name = ...`
    if (tok.kind === TokKind.Ident && (tok.value === "const" || tok.value === "let" || tok.value === "var") && prev?.value !== ".") {
      const isConst = tok.value === "const";
      const nameTok = next;
      if (nameTok?.kind === TokKind.Ident && !TS_KEYWORDS.has(nameTok.value)) {
        let endIdx = i + 2;
        if (tokens[endIdx]?.value === ":") {
          endIdx += 1;
          let depth = 0;
          while (endIdx < tokens.length) {
            const et = tokens[endIdx];
            if (et.value === "{" || et.value === "(" || et.value === "[" || et.value === "<") depth += 1;
            else if (et.value === "}" || et.value === ")" || et.value === "]" || et.value === ">") depth = Math.max(0, depth - 1);
            else if (depth === 0 && (et.value === "=" || et.value === ";")) break;
            endIdx += 1;
          }
        }
        const isArrowOrFn = tokens[endIdx]?.value === "=" && (
          (tokens[endIdx + 1]?.value === "async" && (tokens[endIdx + 2]?.value === "(" || tokens[endIdx + 2]?.value === "function" || tokens[endIdx + 2]?.kind === TokKind.Ident)) ||
          tokens[endIdx + 1]?.value === "function" ||
          (tokens[endIdx + 1]?.value === "(" && (() => {
            const cp = findMatchingParen(tokens, endIdx + 1);
            return tokens[cp + 1]?.value === "=>" || tokens[cp + 1]?.value === ":";
          })())
        );
        const symKind: NavSymbolKind = isArrowOrFn ? "function" : isConst ? "constant" : "variable";
        const isTopOrExported = currentScope().id === 0 || isExported;
        const selRange = makeRange(nameTok.line, nameTok.col, nameTok.endLine, nameTok.endCol);
        if (isTopOrExported) {
          const sym = registerDecl(
            nameTok.value,
            symKind,
            nameTok,
            declStartTok,
            nameTok,
            currentScope(),
            isExported,
            activeContainer.symbol,
          );
          if (isExported) {
            exports.push({
              exported: nameTok.value,
              local: nameTok.value,
              range: sym.range,
              selectionRange: sym.selectionRange,
            });
          }
        } else {
          // Local variable: record in scope so clicking it resolves locally instead of jumping cross-file
          currentScope().declarations.set(nameTok.value, {
            name: nameTok.value,
            kind: symKind,
            selectionRange: selRange,
            range: selRange,
            scopeId: currentScope().id,
          });
        }
        occurrences.push({
          name: nameTok.value,
          range: selRange,
          offset: nameTok.start,
          scopeId: currentScope().id,
          isWrite: true,
          isDeclaration: true,
          isMemberAccess: false,
        });
        i += 1;
        continue;
      }
    }

    // 8. Class / interface / enum members (methods, properties, enum members)
    if (
      activeContainer.isClassLike &&
      activeContainer.symbol &&
      tok.kind === TokKind.Ident &&
      !TS_KEYWORDS.has(tok.value) &&
      (prev?.value === "{" || prev?.value === ";" || prev?.value === "}" || prev?.value === "," || (prev && modifiers.has(prev.value)) || tok.lineBreakBefore)
    ) {
      const containerKind = activeContainer.symbol.kind;
      const afterName = skipTypeParams(tokens, i + 1);
      if (containerKind === "enum" && (next?.value === "=" || next?.value === "," || next?.value === "}" || next?.lineBreakBefore)) {
        const sym = registerDecl(tok.value, "enumMember", tok, tok, tok, currentScope(), false, activeContainer.symbol);
        occurrences.push({ name: tok.value, range: sym.selectionRange, offset: tok.start, scopeId: sym.scopeId, isWrite: true, isDeclaration: true, isMemberAccess: false });
        continue;
      }
      if (tokens[afterName]?.value === "(") {
        const openParen = afterName;
        const closeParen = findMatchingParen(tokens, openParen);
        let bodyOpen = -1;
        for (let k = closeParen + 1; k < Math.min(tokens.length, closeParen + 30); k += 1) {
          if (tokens[k].value === "{") { bodyOpen = k; break; }
          if (tokens[k].value === ";") break;
        }
        const closeBrace = bodyOpen !== -1 ? findMatchingBrace(tokens, bodyOpen) : closeParen;
        const sym = registerDecl(
          tok.value,
          tok.value === "constructor" ? "constructor" : "method",
          tok,
          declStartTok,
          tokens[closeBrace] ?? tok,
          currentScope(),
          false,
          activeContainer.symbol,
        );
        if (bodyOpen !== -1) {
          const mScope = createScope(currentScope().id, tokens[bodyOpen].start, tokens[closeBrace].end);
          registerParamsInScope(openParen, closeParen, mScope);
          scopeStack.push({ scope: mScope, closeBraceIdx: closeBrace });
          containerStack.push({ symbol: sym, closeBraceIdx: closeBrace, isClassLike: false, isObjectLike: false });
        }
        occurrences.push({ name: tok.value, range: sym.selectionRange, offset: tok.start, scopeId: sym.scopeId, isWrite: true, isDeclaration: true, isMemberAccess: false });
        continue;
      }
      if (next?.value === ":" || next?.value === "?" || next?.value === "=" || next?.value === ";") {
        const sym = registerDecl(tok.value, "property", tok, declStartTok, tok, currentScope(), false, activeContainer.symbol);
        occurrences.push({ name: tok.value, range: sym.selectionRange, offset: tok.start, scopeId: sym.scopeId, isWrite: true, isDeclaration: true, isMemberAccess: false });
        continue;
      }
    }

    // 9. Arrow function scope push: `(...) => {`
    if (tok.kind === TokKind.Punct && tok.value === "=>" && next?.value === "{") {
      const closeBrace = findMatchingBrace(tokens, i + 1);
      const arrowScope = createScope(currentScope().id, next.start, tokens[closeBrace].end);
      if (prev?.value === ")") {
        let depth = 0;
        let openParen = -1;
        for (let b = i - 1; b >= 0; b -= 1) {
          if (tokens[b].value === ")") depth += 1;
          else if (tokens[b].value === "(") {
            depth -= 1;
            if (depth === 0) { openParen = b; break; }
          }
        }
        if (openParen !== -1) registerParamsInScope(openParen, i - 1, arrowScope);
      } else if (prev?.kind === TokKind.Ident && !TS_KEYWORDS.has(prev.value)) {
        const range = makeRange(prev.line, prev.col, prev.endLine, prev.endCol);
        arrowScope.declarations.set(prev.value, {
          name: prev.value,
          kind: "variable",
          selectionRange: range,
          range,
          scopeId: arrowScope.id,
        });
      }
      scopeStack.push({ scope: arrowScope, closeBraceIdx: closeBrace });
      i += 1;
      continue;
    }

    // 10. Regular identifier occurrence
    if (tok.kind === TokKind.Ident && !TS_KEYWORDS.has(tok.value)) {
      const isMemberAccess = prev?.kind === TokKind.Punct && (prev.value === "." || prev.value === "?.");
      const isWrite = Boolean(
        next?.kind === TokKind.Punct &&
        (next.value === "=" || next.value === "+=" || next.value === "-=" || next.value === "*=" || next.value === "/=" || next.value === "++" || next.value === "--")
      ) || Boolean(prev?.kind === TokKind.Punct && (prev.value === "++" || prev.value === "--"));
      occurrences.push({
        name: tok.value,
        range: makeRange(tok.line, tok.col, tok.endLine, tok.endCol),
        offset: tok.start,
        scopeId: currentScope().id,
        isWrite,
        isDeclaration: false,
        isMemberAccess,
      });
    }
  }

  return {
    language,
    symbols,
    declarations,
    imports,
    exports,
    occurrences,
    scopes,
  };
}
