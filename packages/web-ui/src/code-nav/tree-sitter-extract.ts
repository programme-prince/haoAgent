import {
  createEmptyParsedDocument,
  shouldSkipNavParsing,
  type NavDeclaration,
  type NavExport,
  type NavImport,
  type NavOccurrence,
  type NavParsedDocument,
  type NavRange,
  type NavScope,
  type NavSymbol,
  type NavSymbolKind,
} from "./types.js";

/** Minimal structural shape matching web-tree-sitter SyntaxNode without bundling Node types. */
export interface TsNodeLike {
  type: string;
  text: string;
  startIndex: number;
  endIndex: number;
  startPosition: { row: number; column: number };
  endPosition: { row: number; column: number };
  namedChildren: TsNodeLike[];
  childForFieldName(name: string): TsNodeLike | null;
  previousNamedSibling: TsNodeLike | null;
  parent: TsNodeLike | null;
}

export interface TsTreeLike {
  rootNode: TsNodeLike;
}

export const TREE_SITTER_LANGUAGE_GRAMMARS: Readonly<Record<string, string>> = {
  typescript: "tree-sitter-typescript.wasm",
  tsx: "tree-sitter-tsx.wasm",
  typescriptreact: "tree-sitter-tsx.wasm",
  javascript: "tree-sitter-javascript.wasm",
  javascriptreact: "tree-sitter-javascript.wasm",
  python: "tree-sitter-python.wasm",
  go: "tree-sitter-go.wasm",
  rust: "tree-sitter-rust.wasm",
  java: "tree-sitter-java.wasm",
  c: "tree-sitter-cpp.wasm",
  cpp: "tree-sitter-cpp.wasm",
  csharp: "tree-sitter-c-sharp.wasm",
  ruby: "tree-sitter-ruby.wasm",
  php: "tree-sitter-php.wasm",
  bash: "tree-sitter-bash.wasm",
  shell: "tree-sitter-bash.wasm",
};

export const TREE_SITTER_SUPPORTED_LANGUAGES = Object.keys(TREE_SITTER_LANGUAGE_GRAMMARS);

const MAX_AST_DEPTH = 96;

function nodeToRange(node: TsNodeLike): NavRange {
  return {
    startLine: node.startPosition.row + 1,
    startColumn: node.startPosition.column + 1,
    endLine: node.endPosition.row + 1,
    endColumn: node.endPosition.column + 1,
  };
}

function unquote(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === "'" && last === "'") || (first === '"' && last === '"') || (first === "<" && last === ">")) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function extractLeadingComment(node: TsNodeLike): string | undefined {
  const lines: string[] = [];
  let prev = node.previousNamedSibling;
  // Walk up export wrappers (e.g. `/** doc */ export function foo() {}`)
  if (!prev && node.parent && (node.parent.type === "export_statement" || node.parent.type === "decorated_definition")) {
    prev = node.parent.previousNamedSibling;
  }
  let guard = 0;
  while (prev && guard < 12) {
    const t = prev.type;
    if (t === "comment" || t === "line_comment" || t === "block_comment") {
      lines.push(prev.text);
      prev = prev.previousNamedSibling;
      guard += 1;
    } else {
      break;
    }
  }
  if (lines.length === 0) return undefined;
  lines.reverse();
  const cleaned = lines
    .map((raw) =>
      raw
        .split(/\r?\n/)
        .map((line) => line.trim().replace(/^(?:\/\*\*?|\*\/|\*|\/\/+|#+)\s?/, "").replace(/\s*\*\/$/, ""))
        .filter((line) => line.length > 0)
        .join("\n"),
    )
    .filter(Boolean)
    .join("\n")
    .trim();
  return cleaned ? cleaned.slice(0, 1200) : undefined;
}

function extractNodeSignature(code: string, node: TsNodeLike): string {
  const maxEnd = Math.min(node.endIndex, node.startIndex + 360);
  const raw = code.slice(node.startIndex, maxEnd);
  const nl = raw.indexOf("\n");
  const brace = raw.indexOf("{");
  let cut = raw.length;
  if (brace !== -1 && brace < cut) cut = brace;
  if (nl !== -1 && nl < cut && raw.slice(0, nl).trimEnd().endsWith(":")) cut = nl;
  else if (nl !== -1 && nl < cut && brace === -1) cut = nl;
  return raw.slice(0, cut).trim().replace(/[ \t]+/g, " ");
}

function firstNamedChildOfTypes(node: TsNodeLike, types: readonly string[]): TsNodeLike | null {
  for (const child of node.namedChildren) {
    if (types.includes(child.type)) return child;
  }
  return null;
}

const COMMENT_AND_STRING_TYPES = new Set([
  "comment",
  "line_comment",
  "block_comment",
  "string",
  "string_literal",
  "string_fragment",
  "template_string",
  "raw_string_literal",
  "interpreted_string_literal",
  "char_literal",
  "encapsed_string",
  "heredoc",
]);

const IDENT_TYPES = new Set([
  "identifier",
  "type_identifier",
  "field_identifier",
  "property_identifier",
  "constant",
  "name",
  "word",
]);

const SCOPE_NODE_TYPES = new Set([
  "function_declaration",
  "function_definition",
  "function_item",
  "method_declaration",
  "method_definition",
  "method",
  "class_declaration",
  "class_definition",
  "class",
  "struct_item",
  "struct_specifier",
  "interface_declaration",
  "impl_item",
  "block",
  "statement_block",
  "arrow_function",
]);

const DECL_KIND_MAP: Record<string, NavSymbolKind> = {
  // Functions / methods
  function_declaration: "function",
  function_definition: "function",
  function_item: "function",
  function_signature: "function",
  generator_function_declaration: "function",
  method_declaration: "method",
  method_definition: "method",
  method_signature: "method",
  method: "method",
  singleton_method: "method",
  // Classes / structs / traits / interfaces / enums
  class_declaration: "class",
  class_definition: "class",
  class: "class",
  class_specifier: "class",
  struct_item: "struct",
  struct_specifier: "struct",
  struct_declaration: "struct",
  interface_declaration: "interface",
  interface_type: "interface",
  trait_item: "interface",
  trait_declaration: "interface",
  enum_declaration: "enum",
  enum_item: "enum",
  enum_specifier: "enum",
  module: "module",
  mod_item: "module",
  namespace_definition: "namespace",
  namespace_declaration: "namespace",
  internal_module: "namespace",
  // Types
  type_alias_declaration: "type",
  type_item: "type",
  type_spec: "type",
  // Properties / fields
  public_field_definition: "property",
  property_signature: "property",
  field_declaration: "field",
  // Constants / vars
  const_item: "constant",
  static_item: "variable",
};

function isExportedNode(node: TsNodeLike, name: string, language: string): boolean {
  if (language === "go") {
    return name.length > 0 && name[0] >= "A" && name[0] <= "Z";
  }
  if (language === "rust") {
    return node.namedChildren.some((c) => c.type === "visibility_modifier");
  }
  if (language === "python") {
    return !name.startsWith("_");
  }
  if (node.parent?.type === "export_statement") return true;
  const textStart = node.text.slice(0, 24);
  return textStart.startsWith("export ") || textStart.startsWith("public ");
}

/**
 * Extracts symbols, declarations, imports, exports, scopes, and identifier occurrences
 * from any Tree-sitter AST across all 12 supported languages.
 */
export function extractNavFromTree(
  tree: TsTreeLike,
  code: string,
  language: string,
): NavParsedDocument {
  const skip = shouldSkipNavParsing(code);
  if (skip) return createEmptyParsedDocument(language, skip);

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

  const registerSymbol = (
    name: string,
    kind: NavSymbolKind,
    nameNode: TsNodeLike,
    declNode: TsNodeLike,
    scope: NavScope,
    parentSymbol: NavSymbol | null,
    exported: boolean,
  ): NavSymbol => {
    const selectionRange = nodeToRange(nameNode);
    const range = nodeToRange(declNode);
    const doc = extractLeadingComment(declNode);
    const signature = extractNodeSignature(code, declNode);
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
    if (exported) {
      exports.push({ exported: name, local: name, range, selectionRange });
    }
    occurrences.push({
      name,
      range: selectionRange,
      offset: nameNode.startIndex,
      scopeId: scope.id,
      isWrite: true,
      isDeclaration: true,
      isMemberAccess: false,
    });
    return sym;
  };

  const extractNameNode = (node: TsNodeLike): TsNodeLike | null => {
    const byField = node.childForFieldName("name") ?? node.childForFieldName("type");
    if (byField) {
      if (byField.type === "function_declarator" || byField.type === "pointer_declarator") {
        return byField.childForFieldName("declarator") ?? firstNamedChildOfTypes(byField, ["identifier", "field_identifier"]);
      }
      if (IDENT_TYPES.has(byField.type) || byField.type === "variable_name") return byField;
      const nested = firstNamedChildOfTypes(byField, ["identifier", "type_identifier", "field_identifier"]);
      if (nested) return nested;
    }
    const declarator = node.childForFieldName("declarator");
    if (declarator) {
      if (IDENT_TYPES.has(declarator.type)) return declarator;
      const inner = declarator.childForFieldName("declarator") ?? firstNamedChildOfTypes(declarator, ["identifier", "field_identifier"]);
      if (inner) return inner;
    }
    return firstNamedChildOfTypes(node, ["identifier", "type_identifier", "field_identifier", "property_identifier", "constant", "word"]);
  };

  const visit = (node: TsNodeLike, scope: NavScope, parentSymbol: NavSymbol | null, depth: number) => {
    if (depth > MAX_AST_DEPTH) return;
    const t = node.type;

    if (COMMENT_AND_STRING_TYPES.has(t)) return;

    // Imports across languages
    if (t === "import_statement" || t === "import_from_statement") {
      const source = node.childForFieldName("source") ?? node.childForFieldName("module_name");
      if (source) {
        const spec = unquote(source.text);
        const bindings: NavImport["bindings"] = [];
        for (const child of node.namedChildren) {
          if (child === source) continue;
          if (child.type === "dotted_name" || child.type === "identifier") {
            bindings.push({ local: child.text, imported: child.text });
          } else if (child.type === "aliased_import") {
            const orig = child.childForFieldName("name");
            const alias = child.childForFieldName("alias");
            if (orig) bindings.push({ imported: orig.text, local: alias?.text ?? orig.text });
          }
        }
        imports.push({ specifier: spec, specifierRange: nodeToRange(source), bindings });
      }
      return;
    }
    if (t === "import_spec") {
      const pathNode = node.childForFieldName("path");
      if (pathNode) {
        imports.push({ specifier: unquote(pathNode.text), specifierRange: nodeToRange(pathNode), bindings: [] });
      }
      return;
    }
    if (t === "use_declaration") {
      const arg = node.childForFieldName("argument") ?? node.namedChildren[0];
      if (arg) {
        const text = arg.text.replace(/^::/, "").trim();
        const leaf = text.split("::").pop()?.replace(/[{}*]/g, "").trim() || text;
        imports.push({
          specifier: text,
          specifierRange: nodeToRange(arg),
          bindings: leaf ? [{ local: leaf, imported: leaf }] : [],
        });
      }
      return;
    }
    if (t === "preproc_include") {
      const pathNode = node.childForFieldName("path");
      if (pathNode) {
        imports.push({ specifier: unquote(pathNode.text), specifierRange: nodeToRange(pathNode), bindings: [] });
      }
      return;
    }
    if (t === "import_declaration" && language === "java") {
      const pkg = node.namedChildren.find((c) => c.type === "scoped_identifier" || c.type === "identifier");
      if (pkg) {
        const leaf = pkg.text.split(".").pop() ?? pkg.text;
        imports.push({
          specifier: pkg.text,
          specifierRange: nodeToRange(pkg),
          bindings: leaf && leaf !== "*" ? [{ local: leaf, imported: leaf }] : [],
        });
      }
      return;
    }
    if (t === "namespace_use_clause" && language === "php") {
      imports.push({ specifier: node.text.trim(), specifierRange: nodeToRange(node), bindings: [] });
      return;
    }

    // Track lexical scope
    let nextScope = scope;
    if (SCOPE_NODE_TYPES.has(t) && depth > 0) {
      nextScope = {
        id: scopes.length,
        parentId: scope.id,
        startOffset: node.startIndex,
        endOffset: node.endIndex,
        declarations: new Map(),
      };
      scopes.push(nextScope);
    }

    // Named declarations & outline hierarchy
    let nextParent = parentSymbol;
    const mappedKind = DECL_KIND_MAP[t];
    if (mappedKind) {
      const nameNode = extractNameNode(node);
      if (nameNode && nameNode.text) {
        const exported = isExportedNode(node, nameNode.text, language);
        nextParent = registerSymbol(nameNode.text, mappedKind, nameNode, node, scope, parentSymbol, exported);
      }
    } else if (t === "variable_declarator" && (scope.id === 0 || node.parent?.parent?.type === "export_statement")) {
      const nameNode = node.childForFieldName("name");
      if (nameNode && IDENT_TYPES.has(nameNode.type)) {
        const valueNode = node.childForFieldName("value");
        const isFn = valueNode && (valueNode.type === "arrow_function" || valueNode.type === "function_expression");
        const kind: NavSymbolKind = isFn ? "function" : "variable";
        registerSymbol(nameNode.text, kind, nameNode, node.parent ?? node, scope, parentSymbol, isExportedNode(node.parent ?? node, nameNode.text, language));
      }
    } else if (t === "assignment" && scope.id === 0 && language === "python") {
      const left = node.childForFieldName("left");
      if (left && left.type === "identifier") {
        registerSymbol(left.text, "variable", left, node, scope, parentSymbol, !left.text.startsWith("_"));
      }
    } else if (t === "call" && language === "ruby") {
      const methodNode = node.childForFieldName("method");
      if (methodNode && (methodNode.text === "require" || methodNode.text === "require_relative")) {
        const args = node.childForFieldName("arguments");
        const strArg = args?.namedChildren.find((c) => c.type === "string");
        if (strArg) {
          imports.push({ specifier: unquote(strArg.text), specifierRange: nodeToRange(strArg), bindings: [] });
        }
      }
    }

    // Identifier occurrences for References & DocumentHighlight
    if (IDENT_TYPES.has(t)) {
      const cleanName = node.text;
      if (cleanName && !cleanName.includes("\n")) {
        const isMemberAccess =
          node.type === "property_identifier" ||
          node.type === "field_identifier" ||
          (node.parent?.type === "attribute" && node.parent.childForFieldName("attribute") === node) ||
          (node.parent?.type === "selector_expression" && node.parent.childForFieldName("field") === node);
        const isWrite = Boolean(
          (node.parent?.type === "assignment_expression" || node.parent?.type === "assignment") &&
          node.parent.childForFieldName("left") === node,
        );
        occurrences.push({
          name: cleanName,
          range: nodeToRange(node),
          offset: node.startIndex,
          scopeId: nextScope.id,
          isWrite,
          isDeclaration: false,
          isMemberAccess,
        });
      }
      return;
    }

    for (const child of node.namedChildren) {
      visit(child, nextScope, nextParent, depth + 1);
    }
  };

  visit(tree.rootNode, rootScope, null, 0);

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
