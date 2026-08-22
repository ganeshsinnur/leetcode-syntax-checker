import { Parser, Language, Query } from './lib/web-tree-sitter/tree-sitter.js';

const LANGUAGE_WASM_PATHS = {
  python: 'wasm/tree-sitter-python.wasm',
  java: 'wasm/tree-sitter-java.wasm',
  cpp: 'wasm/tree-sitter-cpp.wasm',
  sql: 'wasm/tree-sitter-sql.wasm',
};

// monaco.MarkerSeverity values, duplicated here so this file has no
// dependency on the `monaco` global (which doesn't exist in the worker).
const SEVERITY = { Error: 8, Warning: 4, Info: 2, Hint: 1 };

let initPromise = null;
const languageCache = new Map();

function initParser() {
  if (!initPromise) {
    initPromise = Parser.init({
      locateFile(scriptName) {
        return chrome.runtime.getURL(`lib/web-tree-sitter/${scriptName}`);
      },
    });
  }
  return initPromise;
}

async function getLanguage(languageId) {
  if (languageCache.has(languageId)) {
    return languageCache.get(languageId);
  }
  const wasmPath = LANGUAGE_WASM_PATHS[languageId];
  if (!wasmPath) {
    throw new Error(`Unsupported language: ${languageId}`);
  }
  const language = await Language.load(chrome.runtime.getURL(wasmPath));
  languageCache.set(languageId, language);
  return language;
}

// ---------------------------------------------------------------------------
// Shared marker helpers
// ---------------------------------------------------------------------------

function nodeRange(node) {
  const { row: startRow, column: startColumn } = node.startPosition;
  let { row: endRow, column: endColumn } = node.endPosition;

  // Zero-width nodes (e.g. a MISSING token at EOF) need a visible span.
  if (startRow === endRow && startColumn === endColumn) {
    endColumn += 1;
  }

  return {
    startLineNumber: startRow + 1,
    startColumn: startColumn + 1,
    endLineNumber: endRow + 1,
    endColumn: endColumn + 1,
  };
}

function makeMarker(node, message, severity) {
  return { ...nodeRange(node), message, severity };
}

// ---------------------------------------------------------------------------
// Syntax errors (language-agnostic: works off Tree-sitter's own ERROR /
// MISSING nodes, so it needs no per-language knowledge)
// ---------------------------------------------------------------------------

function collectSyntaxErrors(node, errors) {
  if (node.type === 'ERROR' || node.isMissing) {
    errors.push(
      makeMarker(node, node.isMissing ? `Syntax error: missing "${node.type}"` : 'Syntax error', SEVERITY.Error)
    );
    return; // don't descend into an ERROR subtree, it just adds noise
  }

  for (let i = 0; i < node.childCount; i++) {
    collectSyntaxErrors(node.child(i), errors);
  }
}

// ---------------------------------------------------------------------------
// Semantic analysis (C++ proof-of-concept)
//
// Unlike the syntax check above, semantic analysis is inherently
// language-specific: "how is a variable declared" and "how is a function's
// return type spelled" are questions with a different answer in every
// grammar. This section implements one language (C++) as a template; see
// the notes at the bottom of the file for how to extend it to Python/Java.
// ---------------------------------------------------------------------------

class Scope {
  constructor(parent = null) {
    this.parent = parent;
    this.declarations = new Map(); // name -> { node, used }
  }

  declare(name, node, { startsUsed = false } = {}) {
    // Re-declaring in the same scope (e.g. a duplicate parameter name)
    // just overwrites; a real linter would flag the redeclaration too.
    this.declarations.set(name, { node, used: startsUsed });
  }

  resolve(name) {
    for (let scope = this; scope; scope = scope.parent) {
      if (scope.declarations.has(name)) return scope.declarations.get(name);
    }
    return null;
  }
}

function checkUnused(scope, errors) {
  for (const [name, entry] of scope.declarations) {
    if (!entry.used) {
      errors.push(makeMarker(entry.node, `Unused variable "${name}"`, SEVERITY.Warning));
    }
  }
}

// --- return-type / literal-type mismatch heuristic --------------------------

const CPP_INTEGER_TYPES = new Set(['int', 'short', 'long', 'long long', 'unsigned', 'unsigned int', 'size_t']);
const CPP_FLOAT_TYPES = new Set(['float', 'double', 'long double']);

// Tree-sitter parses source text only — it never runs the preprocessor, so
// macro constants from <climits>/<cfloat>/<cstddef> etc. show up as bare
// `identifier` nodes just like a real variable would. Without this list
// every use of INT_MAX, NULL, and friends would false-positive as
// "undefined variable". This is a stopgap, not a real symbol table: it
// won't catch a project's own macros or `#define`s.
const CPP_KNOWN_GLOBALS = new Set([
  'INT_MIN', 'INT_MAX', 'UINT_MAX',
  'LONG_MIN', 'LONG_MAX', 'ULONG_MAX',
  'LLONG_MIN', 'LLONG_MAX', 'ULLONG_MAX',
  'SHRT_MIN', 'SHRT_MAX', 'USHRT_MAX',
  'CHAR_MIN', 'CHAR_MAX', 'UCHAR_MAX',
  'FLT_MIN', 'FLT_MAX', 'DBL_MIN', 'DBL_MAX',
  'NULL', 'EOF', 'RAND_MAX',
]);

function inferLiteralKind(exprNode) {
  switch (exprNode.type) {
    case 'true':
    case 'false':
      return 'bool';
    case 'number_literal': {
      const isFloatLiteral = /[.eE]/.test(exprNode.text) && !/^0[xX]/.test(exprNode.text);
      return isFloatLiteral ? 'float' : 'int';
    }
    case 'string_literal':
    case 'char_literal':
      return 'string';
    default:
      // Anything more complex (a variable, a call, an expression) isn't
      // worth guessing about here — false positives are worse than a miss.
      return null;
  }
}

function checkReturnTypeMismatch(returnType, exprNode) {
  const kind = inferLiteralKind(exprNode);
  if (!kind) return null;

  const rt = returnType.replace(/\s+/g, ' ').trim();

  if (rt === 'void') {
    return `Function returns void but a value is being returned here`;
  }
  if (rt === 'bool') {
    return kind === 'string' ? `Function returns bool but a string literal is being returned` : null;
  }
  if (CPP_INTEGER_TYPES.has(rt) || CPP_FLOAT_TYPES.has(rt)) {
    if (kind === 'bool') return `Function is declared to return "${rt}" but returns a boolean literal`;
    if (kind === 'string') return `Function is declared to return "${rt}" but returns a string literal`;
  }
  return null;
}

// --- scope-aware AST walk ----------------------------------------------------

function visitCpp(node, scope, ctx, errors) {
  switch (node.type) {
    case 'function_definition': {
      visitFunctionDefinition(node, scope, errors);
      break;
    }

    case 'compound_statement': {
      // A generic `{ ... }` block (if/while/else/bare braces). The function's
      // own top-level body is handled directly in visitFunctionDefinition so
      // that parameters and top-level locals share one scope; this branch
      // only fires for *nested* blocks, which is why it's fine to nest.
      const blockScope = new Scope(scope);
      for (const child of node.namedChildren) visitCpp(child, blockScope, ctx, errors);
      checkUnused(blockScope, errors);
      break;
    }

    case 'for_statement': {
      // The loop variable in `for (int i = 0; ...)` is scoped to the loop,
      // not the enclosing block, so it gets its own Scope.
      const loopScope = new Scope(scope);
      for (const child of node.namedChildren) visitCpp(child, loopScope, ctx, errors);
      checkUnused(loopScope, errors);
      break;
    }

    case 'declaration': {
      // Handles both `int x;` (declarator: identifier) and
      // `int x = 5, y = 6;` (declarator: init_declarator, possibly repeated).
      for (const declarator of node.childrenForFieldName('declarator')) {
        if (declarator.type === 'init_declarator') {
          const nameNode = declarator.childForFieldName('declarator');
          const valueNode = declarator.childForFieldName('value');
          // Resolve references in the initializer *before* the new name
          // exists, so `int x = x;` correctly flags the right-hand `x` as
          // undefined rather than resolving to itself.
          if (valueNode) visitCpp(valueNode, scope, ctx, errors);
          if (nameNode && nameNode.type === 'identifier') {
            scope.declare(nameNode.text, nameNode);
          }
        } else if (declarator.type === 'identifier') {
          scope.declare(declarator.text, declarator);
        }
        // NOTE (PoC limitation): pointer/reference/array declarators
        // (`int* p`, `int& r`, `int arr[3]`) wrap the identifier one level
        // deeper and aren't unwrapped here — see the scaling notes below.
      }
      break;
    }

    case 'return_statement': {
      const exprNode = node.namedChildCount > 0 ? node.namedChild(0) : null;
      if (exprNode) {
        visitCpp(exprNode, scope, ctx, errors);
        if (ctx.returnType) {
          const message = checkReturnTypeMismatch(ctx.returnType, exprNode);
          if (message) errors.push(makeMarker(exprNode, message, SEVERITY.Warning));
        }
      }
      break;
    }

    case 'identifier': {
      // By the time an `identifier` node reaches this generic branch, it's
      // being *read*: declaration sites (declarator names, parameter names,
      // function names) are all consumed by their own cases above and never
      // recurse into this one.
      const entry = scope.resolve(node.text);
      if (entry) {
        entry.used = true;
      } else if (!CPP_KNOWN_GLOBALS.has(node.text)) {
        errors.push(makeMarker(node, `Undefined variable "${node.text}"`, SEVERITY.Error));
      }
      break;
    }

    default: {
      for (const child of node.namedChildren) visitCpp(child, scope, ctx, errors);
    }
  }
}

function visitFunctionDefinition(node, scope, errors) {
  const typeNode = node.childForFieldName('type');
  const declarator = node.childForFieldName('declarator');
  const body = node.childForFieldName('body');
  if (!declarator || declarator.type !== 'function_declarator' || !body) return;

  const returnType = typeNode ? typeNode.text : null;
  const funcScope = new Scope(scope);

  const paramList = declarator.childForFieldName('parameters');
  if (paramList) {
    for (const param of paramList.namedChildren) {
      if (param.type !== 'parameter_declaration') continue;
      const paramName = param.childForFieldName('declarator');
      if (paramName && paramName.type === 'identifier') {
        // Parameters start "used" — flagging every unused parameter would be
        // noisy for LeetCode-style signatures where not every argument is
        // needed by a given solution. Flip `startsUsed` to false to enable it.
        funcScope.declare(paramName.text, paramName, { startsUsed: true });
      }
    }
  }

  const ctx = { returnType };
  for (const stmt of body.namedChildren) {
    visitCpp(stmt, funcScope, ctx, errors);
  }
  checkUnused(funcScope, errors);
}

// Tree-sitter's Query API is a clean fit for a flat "find me all nodes
// matching this shape" lookup, which is exactly what hoisting top-level
// function names is. It's a poor fit for the scope walk itself: captures
// come back as a flat list with parent/child nesting discarded, and scope
// analysis is fundamentally about *nesting and source order* — so the walk
// above stays a manual traversal, and the query is used only for this one
// self-contained sub-problem.
const CPP_FUNCTION_QUERY_SRC = `
  (function_definition
    declarator: (function_declarator
      declarator: (identifier) @function.name)) @function.def
`;

function hoistFunctionNames(language, rootNode, globalScope) {
  const query = new Query(language, CPP_FUNCTION_QUERY_SRC);
  try {
    for (const { name, node } of query.captures(rootNode)) {
      if (name === 'function.name') {
        // Declared as "used" because call sites are ordinary identifier
        // reads, not variable declarations — we're only hoisting so forward
        // references and mutual recursion don't false-positive as undefined.
        globalScope.declare(node.text, node, { startsUsed: true });
      }
    }
  } finally {
    query.delete();
  }
}

function analyzeCppSemantics(language, rootNode) {
  const errors = [];
  const globalScope = new Scope(null);

  hoistFunctionNames(language, rootNode, globalScope);

  for (const child of rootNode.namedChildren) {
    visitCpp(child, globalScope, { returnType: null }, errors);
  }

  return errors;
}

const SEMANTIC_ANALYZERS = {
  cpp: analyzeCppSemantics,
};

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

async function analyzeCode(code, languageId) {
  await initParser();

  const language = await getLanguage(languageId);
  const parser = new Parser();
  try {
    parser.setLanguage(language);
    const tree = parser.parse(code);
    try {
      const errors = [];
      collectSyntaxErrors(tree.rootNode, errors);

      const semanticAnalyzer = SEMANTIC_ANALYZERS[languageId];
      if (semanticAnalyzer) {
        try {
          errors.push(...semanticAnalyzer(language, tree.rootNode));
        } catch (semanticError) {
          // Semantic analysis is best-effort on top of real syntax checking;
          // a bug or unhandled grammar shape here shouldn't take down the
          // (already-working) syntax markers.
          console.warn('[LeetCode Linter] semantic analysis failed:', semanticError);
        }
      }

      return errors;
    } finally {
      tree.delete();
    }
  } finally {
    parser.delete();
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || message.type !== 'LEETCODE_LINT_REQUEST') {
    return false;
  }

  analyzeCode(message.code, message.language)
    .then((errors) => {
      sendResponse({ type: 'LEETCODE_LINT_RESPONSE', requestId: message.requestId, errors });
    })
    .catch((error) => {
      console.error('[LeetCode Linter] analyzeCode failed:', error);
      sendResponse({
        type: 'LEETCODE_LINT_RESPONSE',
        requestId: message.requestId,
        errors: [],
        error: String(error && error.message ? error.message : error),
      });
    });

  return true; // keep the message channel open for the async sendResponse
});
