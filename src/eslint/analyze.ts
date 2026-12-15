import { createRequire } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type ts from "typescript";

type TypeScript = typeof ts;

export type DiscoveryResult = {
  /**
   * - `"ok"`: every `defineCascade(...)` call and the schema fields its rules
   *   name were read. `tables` is the full set of protected tables (it can be empty).
   * - `"incomplete"`: something could not be read (see `reasons`). `tables` holds
   *   what was found, and more tables may be protected.
   * - `"none"`: no `defineCascade(...)` call was found at all (see `reasons`).
   *
   * Only `"ok"` means the rule knows which tables are protected. The lint rule
   * reports every database delete it cannot verify under the other two.
   */
  status: "none" | "ok" | "incomplete";
  tables: Set<string>;
  reasons: string[];
  /**
   * What to do about a status other than `"ok"`, when the usual advice (fix the
   * reasons, or list the tables with `tables`) does not apply to the file.
   */
  advice?: string;
};

/** One declaration of a name, in one scope. */
type Declaration =
  /** `const name = <initializer>`: the only kind whose value can be read. */
  | { kind: "const"; name: ts.Identifier; initializer: ts.Expression }
  /** A parameter, `let`, `var`, function and so on: the value is not known from the source. */
  | { kind: "opaque"; name: ts.Identifier; what: string };

/** Where every name in a file is declared and used. Built on first use. */
type ModuleIndex = {
  /** Name -> the scope node it is declared in -> the declaration. */
  declarations: Map<string, Map<ts.Node, Declaration>>;
  /** Name -> every identifier in the file with that text. */
  identifiers: Map<string, ts.Identifier[]>;
  /** A const's or import's name -> why its value cannot be trusted, or null when it can. */
  changes: Map<ts.Identifier, string | null>;
};

/** One parsed source file, and what its imports and exports stand for. */
export type SourceModule = {
  compiler: TypeScript;
  /** The name used in messages, such as `convex/schema.ts`. */
  label: string;
  /** The absolute path when the source came from disk, so relative imports can be followed. */
  filePath: string | null;
  sourceFile: ts.SourceFile;
  /** The first syntax error, if the file does not parse. */
  syntaxError: string | null;
  index: ModuleIndex | null;
  /**
   * Local name -> where it was imported from. `imported` is a name, `"default"`
   * or `"*"`, and `name` is the identifier that declares the local name.
   */
  imports: Map<
    string,
    { specifier: string; imported: string; name: ts.Identifier }
  >;
  /** Exported name -> the expression it stands for in this file. */
  exports: Map<string, ts.Expression>;
  /** Exported name -> `export { imported as name } from specifier`. */
  reexports: Map<string, { specifier: string; imported: string }>;
  /** Specifiers of `export * from specifier`. */
  starReexports: string[];
  defaultExport: ts.Expression | null;
};

/**
 * Finds the module an import points at. `problem` says why it could not be
 * read, worded to follow `"x" is imported from "y", ...`.
 */
export type ModuleLoader = (
  fromFile: string,
  specifier: string,
) => SourceModule | { problem: string };

type Located<N extends ts.Node = ts.Expression> = {
  node: N;
  module: SourceModule;
};
type Context = { loader: ModuleLoader | null };
type Hops = { left: number };

/** How many references one lookup may follow before it gives up (guards against cycles). */
const MAX_HOPS = 200;

const TYPESCRIPT_USE =
  "needed to read schema.ts and the defineCascade(...) rules";
/** How long a failed lookup is reused, so an install is picked up without a restart. */
const FAILURE_CACHE_MS = 1000;

const compilers = new Map<string, TypeScript>();
const failures = new Map<string, { at: number; problem: string }>();

/**
 * Loads the TypeScript compiler, used here as a parser only: the linted
 * project's own copy first, then the one next to this package. `problem` says
 * what is wrong when neither has a parser API.
 */
export function loadTypeScript(
  cwd: string = process.cwd(),
): { compiler: TypeScript } | { problem: string } {
  const loaded = compilers.get(cwd);
  if (loaded) return { compiler: loaded };
  const failed = failures.get(cwd);
  if (failed && Date.now() - failed.at < FAILURE_CACHE_MS)
    return { problem: failed.problem };

  let unusable: string | null = null;
  for (const base of [
    pathToFileURL(path.join(cwd, "package.json")).href,
    import.meta.url,
  ]) {
    let candidate: any;
    try {
      candidate = createRequire(base)("typescript");
    } catch {
      continue; // Not installed here: try the next place.
    }
    if (typeof candidate?.createSourceFile === "function") {
      compilers.set(cwd, candidate);
      failures.delete(cwd);
      return { compiler: candidate };
    }
    unusable ??= String(candidate?.version ?? "unknown");
  }
  const problem =
    unusable === null
      ? `the "typescript" package could not be found from ${cwd} or next to this plugin, and it is ${TYPESCRIPT_USE}; install it as a devDependency`
      : `the "typescript" package that was found (version ${unusable}) has no createSourceFile(...) parser API, which is ${TYPESCRIPT_USE}; add a typescript release that has it (5.x or 6.x) to the project's devDependencies`;
  failures.set(cwd, { at: Date.now(), problem });
  return { problem };
}

/**
 * The first syntax error in a parsed file. The parser keeps its errors in an
 * internal field, so when that is not there the public transpile API is asked
 * instead, and when neither answers the file counts as broken: a file that
 * does not parse must never be read as fine.
 */
function findSyntaxError(
  compiler: TypeScript,
  sourceFile: ts.SourceFile,
  text: string,
): string | null {
  let diagnostics: readonly ts.Diagnostic[] | undefined = (sourceFile as any)
    .parseDiagnostics;
  if (!Array.isArray(diagnostics)) {
    try {
      diagnostics = compiler
        .transpileModule(text, {
          fileName: sourceFile.fileName,
          reportDiagnostics: true,
        })
        .diagnostics?.filter((each) => each.file !== undefined);
    } catch {
      diagnostics = undefined;
    }
    if (!Array.isArray(diagnostics))
      return "this version of typescript does not say whether the file parsed";
  }
  const first = diagnostics[0];
  if (!first) return null;
  const { line } = sourceFile.getLineAndCharacterOfPosition(first.start ?? 0);
  return `line ${line + 1}: ${compiler.flattenDiagnosticMessageText(first.messageText, " ")}`;
}

/** Parses `text` and indexes its imports and exports. */
export function parseSourceModule(
  compiler: TypeScript,
  text: string,
  label: string,
  filePath: string | null,
): SourceModule {
  const sourceFile = compiler.createSourceFile(
    filePath ?? label,
    text,
    compiler.ScriptTarget.Latest,
    true, // parent pointers, which scope lookups walk
  );
  const module: SourceModule = {
    compiler,
    label,
    filePath,
    sourceFile,
    syntaxError: findSyntaxError(compiler, sourceFile, text),
    index: null,
    imports: new Map(),
    exports: new Map(),
    reexports: new Map(),
    starReexports: [],
    defaultExport: null,
  };

  for (const statement of sourceFile.statements) {
    if (compiler.isImportDeclaration(statement)) {
      if (!compiler.isStringLiteral(statement.moduleSpecifier)) continue;
      const specifier = statement.moduleSpecifier.text;
      const clause = statement.importClause;
      if (clause?.name)
        module.imports.set(clause.name.text, {
          specifier,
          imported: "default",
          name: clause.name,
        });
      const bindings = clause?.namedBindings;
      if (bindings && compiler.isNamespaceImport(bindings)) {
        module.imports.set(bindings.name.text, {
          specifier,
          imported: "*",
          name: bindings.name,
        });
      } else if (bindings) {
        for (const element of bindings.elements) {
          module.imports.set(element.name.text, {
            specifier,
            imported: (element.propertyName ?? element.name).text,
            name: element.name,
          });
        }
      }
    } else if (compiler.isVariableStatement(statement)) {
      const exported = statement.modifiers?.some(
        (modifier) => modifier.kind === compiler.SyntaxKind.ExportKeyword,
      );
      if (!exported) continue;
      // The name, not its initializer: what it holds is decided like any other name.
      for (const declaration of statement.declarationList.declarations) {
        if (compiler.isIdentifier(declaration.name))
          module.exports.set(declaration.name.text, declaration.name);
      }
    } else if (compiler.isExportAssignment(statement)) {
      if (!statement.isExportEquals)
        module.defaultExport = statement.expression;
    } else if (compiler.isExportDeclaration(statement)) {
      // `export type { x } from "./types"` exports no value, and must not
      // hide a value of the same name that `export * from` brings in.
      if (statement.isTypeOnly) continue;
      const specifier =
        statement.moduleSpecifier &&
        compiler.isStringLiteral(statement.moduleSpecifier)
          ? statement.moduleSpecifier.text
          : null;
      const clause = statement.exportClause;
      if (!clause) {
        if (specifier !== null) module.starReexports.push(specifier);
      } else if (compiler.isNamedExports(clause)) {
        for (const element of clause.elements) {
          if (element.isTypeOnly) continue;
          const local = element.propertyName ?? element.name;
          if (specifier !== null) {
            module.reexports.set(element.name.text, {
              specifier,
              imported: local.text,
            });
          } else if (compiler.isIdentifier(local)) {
            module.exports.set(element.name.text, local);
          }
        }
      }
    }
  }
  return module;
}

/** The node's source text on one line, shortened for a message. */
function describeNode(node: ts.Node, module: SourceModule): string {
  const text = node.getText(module.sourceFile).replace(/\s+/g, " ");
  return text.length > 60 ? `${text.slice(0, 57)}...` : text;
}

function describeLocation(node: ts.Node, module: SourceModule): string {
  const start = node.getStart(module.sourceFile);
  return `${module.label}:${module.sourceFile.getLineAndCharacterOfPosition(start).line + 1}`;
}

function isObjectLiteral(
  value: Located<ts.Node>,
): value is Located<ts.ObjectLiteralExpression> {
  return value.module.compiler.isObjectLiteralExpression(value.node);
}

function listBoundNames(
  compiler: TypeScript,
  name: ts.BindingName,
): ts.Identifier[] {
  if (compiler.isIdentifier(name)) return [name];
  const names: ts.Identifier[] = [];
  for (const element of name.elements) {
    if (compiler.isBindingElement(element))
      names.push(...listBoundNames(compiler, element.name));
  }
  return names;
}

/** Indexes every declaration and identifier in the file, once. */
function getIndex(module: SourceModule): ModuleIndex {
  if (module.index) return module.index;
  const compiler = module.compiler;
  const index: ModuleIndex = {
    declarations: new Map(),
    identifiers: new Map(),
    changes: new Map(),
  };
  module.index = index;

  const isFunctionScope = (node: ts.Node) =>
    compiler.isSourceFile(node) ||
    compiler.isFunctionLike(node) ||
    compiler.isModuleBlock(node) ||
    compiler.isClassStaticBlockDeclaration(node);
  const isBlockScope = (node: ts.Node) =>
    isFunctionScope(node) ||
    compiler.isBlock(node) ||
    compiler.isCaseBlock(node) ||
    compiler.isCatchClause(node) ||
    compiler.isForStatement(node) ||
    compiler.isForInStatement(node) ||
    compiler.isForOfStatement(node);
  const findScope = (from: ts.Node, isScope: (node: ts.Node) => boolean) => {
    let scope = from;
    while (scope.parent && !isScope(scope)) scope = scope.parent;
    return scope;
  };
  const declare = (scope: ts.Node, declaration: Declaration) => {
    const name = declaration.name.text;
    let scopes = index.declarations.get(name);
    if (!scopes) index.declarations.set(name, (scopes = new Map()));
    // Declared twice in one scope (`var`, or a function and a var): not a plain const.
    const earlier = scopes.get(scope);
    scopes.set(
      scope,
      earlier && declaration.kind === "const"
        ? { kind: "opaque", name: earlier.name, what: "declared twice" }
        : declaration,
    );
  };
  const declareOpaque = (
    scope: ts.Node,
    names: ts.Identifier[],
    what: string,
  ) => {
    for (const name of names) declare(scope, { kind: "opaque", name, what });
  };

  const declareVariable = (node: ts.VariableDeclaration) => {
    const names = listBoundNames(compiler, node.name);
    const list = node.parent;
    if (compiler.isCatchClause(list)) {
      declareOpaque(list, names, "a catch variable");
      return;
    }
    if (!compiler.isVariableDeclarationList(list)) return;
    const blockFlags = list.flags & compiler.NodeFlags.BlockScoped;
    const scope = findScope(
      list.parent,
      blockFlags !== 0 ? isBlockScope : isFunctionScope,
    );
    const inLoopHead =
      compiler.isForInStatement(list.parent) ||
      compiler.isForOfStatement(list.parent);
    if (inLoopHead) {
      declareOpaque(scope, names, "a loop variable");
    } else if (!compiler.isIdentifier(node.name)) {
      declareOpaque(scope, names, "destructured from another value");
    } else if (blockFlags !== compiler.NodeFlags.Const) {
      // A `let` or `var` can be reassigned, so its initializer proves nothing.
      declareOpaque(scope, names, "declared with let or var");
    } else if (!node.initializer) {
      declareOpaque(scope, names, "declared without a value");
    } else {
      declare(scope, {
        kind: "const",
        name: node.name,
        initializer: node.initializer,
      });
    }
  };

  const visit = (node: ts.Node) => {
    if (compiler.isIdentifier(node)) {
      const same = index.identifiers.get(node.text);
      if (same) same.push(node);
      else index.identifiers.set(node.text, [node]);
    } else if (compiler.isVariableDeclaration(node)) {
      declareVariable(node);
    } else if (compiler.isParameter(node)) {
      declareOpaque(
        node.parent,
        listBoundNames(compiler, node.name),
        "a parameter",
      );
    } else if (
      (compiler.isFunctionDeclaration(node) ||
        compiler.isClassDeclaration(node) ||
        compiler.isEnumDeclaration(node) ||
        compiler.isModuleDeclaration(node)) &&
      node.name &&
      compiler.isIdentifier(node.name)
    ) {
      declareOpaque(
        findScope(node.parent, isBlockScope),
        [node.name],
        compiler.isFunctionDeclaration(node)
          ? "a function"
          : "a class, enum or namespace",
      );
    } else if (
      (compiler.isFunctionExpression(node) ||
        compiler.isClassExpression(node)) &&
      node.name
    ) {
      declareOpaque(node, [node.name], "a function or class");
    }
    compiler.forEachChild(node, visit);
  };
  visit(module.sourceFile);
  return index;
}

/** The declaration an identifier refers to: the innermost one in scope, as JavaScript resolves it. */
function findDeclaration(
  identifier: ts.Identifier,
  module: SourceModule,
): Declaration | null {
  const scopes = getIndex(module).declarations.get(identifier.text);
  if (!scopes) return null;
  for (let node: ts.Node = identifier.parent; node; node = node.parent) {
    const declaration = scopes.get(node);
    if (declaration) return declaration;
  }
  return null;
}

/** Imports whose functions only read what they are given. */
const READ_ONLY_PACKAGES =
  /^(convex|convex-helpers|@convex-dev\/cascade-delete)(\/|$)/;
/** `./_generated/server`, where `query`, `mutation` and the like come from. */
const GENERATED_SERVER = /(^|\/)_generated\/server(\.[cm]?js)?$/;
const BUILDER_NAMES = new Set(["defineSchema", "defineTable", "defineCascade"]);
const READ_ONLY_GLOBALS = new Set(["structuredClone", "String", "Boolean"]);
const OBJECT_READERS = new Set([
  "getOwnPropertyNames",
  "getPrototypeOf",
  "hasOwn",
  "isFrozen",
  "isSealed",
  "keys",
]);
/** These hand back a new list or object that holds the same inner objects. */
const OBJECT_HOLDERS = new Set(["entries", "fromEntries", "values"]);
/** `Object.freeze(x)` and friends hand back `x` itself. */
const OBJECT_IDENTITIES = new Set(["freeze", "seal", "preventExtensions"]);

function isReadOnlyImport(module: SourceModule, name: string): boolean {
  const specifier = module.imports.get(name)?.specifier;
  return (
    specifier !== undefined &&
    (READ_ONLY_PACKAGES.test(specifier) || GENERATED_SERVER.test(specifier))
  );
}

/** A name that is neither declared nor imported in the file, such as `Object`. */
function isGlobalName(identifier: ts.Identifier, module: SourceModule) {
  return (
    !module.imports.has(identifier.text) &&
    findDeclaration(identifier, module) === null
  );
}

/** `Object.<method>(...)` on the real `Object`: the method name, else null. */
function readObjectMethod(
  call: ts.CallExpression,
  module: SourceModule,
): string | null {
  const compiler = module.compiler;
  const callee = call.expression;
  return compiler.isPropertyAccessExpression(callee) &&
    compiler.isIdentifier(callee.expression) &&
    callee.expression.text === "Object" &&
    isGlobalName(callee.expression, module)
    ? callee.name.text
    : null;
}

/**
 * What a call does with its argument number `position`: only "reads" it,
 * "returns" that very object, "holds" it in what it returns, "writes" to it,
 * or "unknown" for any function this reader has no knowledge of.
 */
function readCallEffect(
  call: ts.CallExpression | ts.NewExpression,
  position: number,
  module: SourceModule,
): "reads" | "returns" | "holds" | "writes" | "unknown" {
  const compiler = module.compiler;
  if (!compiler.isCallExpression(call)) return "unknown";
  const callee = call.expression;
  if (compiler.isIdentifier(callee)) {
    if (findDeclaration(callee, module)) return "unknown";
    if (isReadOnlyImport(module, callee.text)) return "reads";
    if (BUILDER_NAMES.has(readCalleeName(call, module) ?? "")) return "reads";
    return isGlobalName(callee, module) && READ_ONLY_GLOBALS.has(callee.text)
      ? "reads"
      : "unknown";
  }
  if (!compiler.isPropertyAccessExpression(callee)) return "unknown";
  const method = callee.name.text;
  if (BUILDER_NAMES.has(method)) return "reads";
  const objectMethod = readObjectMethod(call, module);
  if (objectMethod !== null) {
    if (OBJECT_IDENTITIES.has(objectMethod)) return "returns";
    if (objectMethod === "assign") {
      if (position === 0) return "writes";
      // The target gets the same inner objects. A new `{}` can only be reached
      // through what the call returns; any other target is out of sight.
      const target = call.arguments[0];
      return compiler.isObjectLiteralExpression(target) ? "holds" : "unknown";
    }
    if (OBJECT_HOLDERS.has(objectMethod)) return "holds";
    return OBJECT_READERS.has(objectMethod) ? "reads" : "unknown";
  }
  const owner = callee.expression;
  if (!compiler.isIdentifier(owner)) return "unknown";
  if (isReadOnlyImport(module, owner.text)) return "reads";
  if (!isGlobalName(owner, module)) return "unknown";
  // `v` with no import is the validator builder in a pasted snippet.
  if (owner.text === "v" || owner.text === "console" || owner.text === "JSON")
    return "reads";
  return owner.text === "Array" && method === "isArray" ? "reads" : "unknown";
}

type Change = { node: ts.Node; what: string };

/**
 * Follows one use of a value outward and says whether it can change the value
 * or hand it to code that might: an assignment through it, a `delete`, or being
 * passed to a function that is not known to only read. Reading, spreading into
 * another object and passing to the Convex builders are fine. An alias
 * (`const copy = value`, `const { users } = value`, a `for...of` variable) is
 * checked the same way.
 */
function findChangeThrough(
  reference: ts.Node,
  module: SourceModule,
  visiting: Set<ts.Identifier>,
): Change | null {
  const compiler = module.compiler;
  const kinds = compiler.SyntaxKind;
  const findAliasChange = (names: ts.Identifier[]) => {
    for (const alias of names) {
      const change = findChange(alias, module, visiting);
      if (change) return change;
    }
    return null;
  };
  let top = reference;
  // True once `top` is a list or object that holds the value, not the value itself.
  let held = false;
  for (;;) {
    const parent = top.parent;
    if (!parent) return null;
    if (
      compiler.isParenthesizedExpression(parent) ||
      compiler.isAsExpression(parent) ||
      compiler.isNonNullExpression(parent) ||
      compiler.isTypeAssertionExpression(parent) ||
      compiler.isSatisfiesExpression?.(parent) ||
      compiler.isSpreadElement(parent)
    ) {
      top = parent;
    } else if (compiler.isArrayLiteralExpression(parent)) {
      top = parent;
      held = true;
    } else if (
      compiler.isPropertyAccessExpression(parent) ||
      compiler.isElementAccessExpression(parent)
    ) {
      if (parent.expression !== top) return null; // used as a key
      top = parent;
    } else if (
      compiler.isCallExpression(parent) ||
      compiler.isNewExpression(parent)
    ) {
      const position = parent.arguments?.indexOf(top as ts.Expression) ?? -1;
      if (position < 0) {
        // `value.method(...)` reads the value. A method of a list that holds it
        // (`[value].forEach(...)`) hands it to the callback.
        return held ? { node: parent, what: "passed to other code" } : null;
      }
      const effect = readCallEffect(parent, position, module);
      if (effect === "reads") return null;
      if (effect === "writes" || effect === "unknown") {
        return {
          node: parent,
          what: effect === "writes" ? "written to" : "passed to other code",
        };
      }
      top = parent;
      held ||= effect === "holds";
    } else if (compiler.isBinaryExpression(parent)) {
      const operator = parent.operatorToken.kind;
      if (operator >= kinds.FirstAssignment && operator <= kinds.LastAssignment)
        return {
          node: parent,
          what: parent.left === top ? "written to" : "stored somewhere else",
        };
      if (
        operator !== kinds.BarBarToken &&
        operator !== kinds.AmpersandAmpersandToken &&
        operator !== kinds.QuestionQuestionToken &&
        operator !== kinds.CommaToken
      )
        return null; // compared or computed with
      top = parent;
    } else if (compiler.isConditionalExpression(parent)) {
      if (parent.condition === top) return null;
      top = parent;
    } else if (compiler.isDeleteExpression(parent)) {
      return { node: parent, what: "written to" };
    } else if (
      (compiler.isPrefixUnaryExpression(parent) ||
        compiler.isPostfixUnaryExpression(parent)) &&
      (parent.operator === kinds.PlusPlusToken ||
        parent.operator === kinds.MinusMinusToken)
    ) {
      return { node: parent, what: "written to" };
    } else if (compiler.isPropertyAssignment(parent)) {
      if (parent.initializer !== top) return null;
      top = parent.parent; // the object it is placed in
      held = true;
    } else if (
      compiler.isShorthandPropertyAssignment(parent) ||
      compiler.isSpreadAssignment(parent)
    ) {
      top = parent.parent;
      held = true;
    } else if (
      compiler.isVariableDeclaration(parent) &&
      parent.initializer === top
    ) {
      return findAliasChange(listBoundNames(compiler, parent.name));
    } else if (compiler.isForOfStatement(parent) && parent.expression === top) {
      // `for (const each of Object.values(value))`: the loop variable is an alias.
      return compiler.isVariableDeclarationList(parent.initializer)
        ? findAliasChange(
            parent.initializer.declarations.flatMap((declaration) =>
              listBoundNames(compiler, declaration.name),
            ),
          )
        : null;
    } else {
      return null;
    }
  }
}

/** Is this identifier a use of a variable, rather than a property name or the declaration itself? */
function isValueReference(
  identifier: ts.Identifier,
  module: SourceModule,
): boolean {
  const compiler = module.compiler;
  const parent = identifier.parent as ts.Node & {
    name?: ts.Node;
    propertyName?: ts.Node;
  };
  if (compiler.isShorthandPropertyAssignment(parent)) return true;
  return parent.name !== identifier && parent.propertyName !== identifier;
}

/** The first place anywhere in the file where the variable declared at `name` may be changed. */
function findChange(
  name: ts.Identifier,
  module: SourceModule,
  visiting: Set<ts.Identifier>,
): Change | null {
  if (visiting.has(name)) return null;
  visiting.add(name);
  for (const reference of getIndex(module).identifiers.get(name.text) ?? []) {
    // Only uses of this very variable: not a property of the same name, and
    // not another variable that shadows it.
    const declared =
      findDeclaration(reference, module)?.name ??
      module.imports.get(reference.text)?.name;
    if (
      reference === name ||
      declared !== name ||
      !isValueReference(reference, module)
    )
      continue;
    const change = findChangeThrough(reference, module, visiting);
    if (change) return change;
  }
  return null;
}

/** Strings, numbers and the like cannot be changed in place. */
function isFixedValue(compiler: TypeScript, node: ts.Expression): boolean {
  const kinds = compiler.SyntaxKind;
  return (
    compiler.isStringLiteralLike(node) ||
    compiler.isNumericLiteral(node) ||
    compiler.isTemplateExpression(node) ||
    node.kind === kinds.TrueKeyword ||
    node.kind === kinds.FalseKeyword ||
    node.kind === kinds.NullKeyword
  );
}

/**
 * Why the value a const or an import was given is not proof of what it holds,
 * or null when it is: the object is written to, or reaches code that could
 * write to it, anywhere in the file. `value` is what the name was given.
 */
function findNameChange(
  name: ts.Identifier,
  value: ts.Expression,
  module: SourceModule,
): string | null {
  const index = getIndex(module);
  const known = index.changes.get(name);
  if (known !== undefined) return known;
  const change = isFixedValue(module.compiler, value)
    ? null
    : findChange(name, module, new Set());
  const why = change
    ? `"${name.text}" is ${change.what} at ${describeLocation(change.node, module)}, so it may no longer hold what it was declared with`
    : null;
  index.changes.set(name, why);
  return why;
}

type Found = Located | { problem: string };

/** Follows `specifier` from `from` to what it exports as `name`. */
function findExport(
  from: SourceModule,
  specifier: string,
  name: string,
  context: Context,
  hops: Hops,
): Found {
  if (hops.left-- <= 0)
    return { problem: "which took too many steps to follow" };
  if (!context.loader || !from.filePath)
    return { problem: "and imports are only followed for files on disk" };
  const target = context.loader(from.filePath, specifier);
  if ("problem" in target) return target;
  if (target.syntaxError) {
    return {
      problem: `which has a syntax error (${target.label}, ${target.syntaxError})`,
    };
  }
  const local =
    (name === "default" ? target.defaultExport : null) ??
    target.exports.get(name);
  if (local) return { node: local, module: target };
  const reexport = target.reexports.get(name);
  if (reexport) {
    const found = findExport(
      target,
      reexport.specifier,
      reexport.imported,
      context,
      hops,
    );
    return "problem" in found
      ? {
          problem: `which re-exports it from "${reexport.specifier}" (${target.label}), ${found.problem}`,
        }
      : found;
  }
  for (const star of target.starReexports) {
    const found = findExport(target, star, name, context, hops);
    if (!("problem" in found)) return found;
  }
  return {
    problem: `where no ${name === "default" ? "default export" : `"${name}" export`} could be read (${target.label})`,
  };
}

type Binding =
  | { kind: "value"; value: Located }
  /** The name is known, and what it holds is not: `why` says so. */
  | { kind: "blocked"; why: string }
  /** Not declared or imported here, such as a global. */
  | { kind: "unknown" };

/**
 * What an identifier stands for where it is used: the initializer of the
 * innermost `const` in scope, or an import. Anything else in scope (a
 * parameter, a `let`), and a const whose object is changed somewhere, blocks.
 */
function findBinding(
  identifier: Located<ts.Identifier>,
  context: Context,
  hops: Hops,
): Binding {
  const { node, module } = identifier;
  const declaration = findDeclaration(node, module);
  if (declaration?.kind === "opaque") {
    return {
      kind: "blocked",
      why: `"${node.text}" is ${declaration.what} (${describeLocation(declaration.name, module)}), so its value is not known`,
    };
  }
  if (declaration) {
    const why = findNameChange(
      declaration.name,
      declaration.initializer,
      module,
    );
    return why
      ? { kind: "blocked", why }
      : { kind: "value", value: { node: declaration.initializer, module } };
  }
  const imported = module.imports.get(node.text);
  if (!imported) return { kind: "unknown" };
  if (imported.imported === "*") {
    // A namespace import only means something with a member name: see
    // findMember. This file can still write to the objects it holds.
    const why = findNameChange(imported.name, imported.name, module);
    return why ? { kind: "blocked", why } : { kind: "unknown" };
  }
  const found = findExport(
    module,
    imported.specifier,
    imported.imported,
    context,
    hops,
  );
  if ("problem" in found) {
    return {
      kind: "blocked",
      why: `"${node.text}" is imported from "${imported.specifier}", ${found.problem}`,
    };
  }
  // The importing file can write to the object too.
  const settled = resolveExpression(found, context, hops);
  const why = findNameChange(imported.name, settled.node, module);
  return why ? { kind: "blocked", why } : { kind: "value", value: found };
}

/** What `object.name` stands for, when `object` is a namespace import or an object literal. */
function findMember(
  object: Located,
  name: string,
  context: Context,
  hops: Hops,
): Located | null {
  const compiler = object.module.compiler;
  if (
    compiler.isIdentifier(object.node) &&
    findDeclaration(object.node, object.module) === null
  ) {
    const binding = object.module.imports.get(object.node.text);
    if (binding?.imported === "*") {
      // `R.rules.users = ...` in this file changes what `R.rules` holds.
      if (findNameChange(binding.name, binding.name, object.module) !== null)
        return null;
      const found = findExport(
        object.module,
        binding.specifier,
        name,
        context,
        hops,
      );
      return "problem" in found ? null : found;
    }
  }
  const target = resolveExpression(object, context, hops);
  if (!isObjectLiteral(target)) return null;
  return readObject(target, context, hops).certain.get(name) ?? null;
}

/**
 * Follows an expression to the value it stands for: through parentheses and
 * type-only wrappers (`as`, `satisfies`, `!`, `<T>x`), `Object.freeze(...)`,
 * `const` names, imports, and members of object literals. Stops at the first
 * thing it cannot follow and returns that.
 */
function resolveExpression(
  value: Located,
  context: Context,
  hops: Hops = { left: MAX_HOPS },
): Located {
  let { node, module } = value;
  while (hops.left-- > 0) {
    const compiler = module.compiler;
    if (
      compiler.isParenthesizedExpression(node) ||
      compiler.isAsExpression(node) ||
      compiler.isNonNullExpression(node) ||
      compiler.isTypeAssertionExpression(node) ||
      compiler.isSatisfiesExpression?.(node)
    ) {
      node = (node as ts.ParenthesizedExpression).expression;
      continue;
    }
    if (
      compiler.isCallExpression(node) &&
      node.arguments.length === 1 &&
      !compiler.isSpreadElement(node.arguments[0]) &&
      OBJECT_IDENTITIES.has(readObjectMethod(node, module) ?? "")
    ) {
      node = node.arguments[0];
      continue;
    }
    let next: Located | null = null;
    if (compiler.isIdentifier(node)) {
      const binding = findBinding({ node, module }, context, hops);
      if (binding.kind === "value") next = binding.value;
    } else if (compiler.isPropertyAccessExpression(node)) {
      next = findMember(
        { node: node.expression, module },
        node.name.text,
        context,
        hops,
      );
    } else if (compiler.isElementAccessExpression(node)) {
      const key = readString(
        { node: node.argumentExpression, module },
        context,
        hops,
      );
      if (key !== null)
        next = findMember(
          { node: node.expression, module },
          key,
          context,
          hops,
        );
    }
    if (!next) break;
    ({ node, module } = next);
  }
  return { node, module };
}

/**
 * Why `resolveExpression` stopped at `stuck`, when a name is the cause: it is
 * a parameter, an import that could not be read, an object that is changed.
 * Comes back as text to add to a reason (`: "x" is a parameter ...`), or "".
 */
function describeBlocker(stuck: Located, context: Context, depth = 0): string {
  let { node } = stuck;
  const { module } = stuck;
  const compiler = module.compiler;
  // Down to the name the expression starts from: `x` in `x.users`, `x["a"]`, `x.index(...)`.
  for (;;) {
    if (
      compiler.isParenthesizedExpression(node) ||
      compiler.isAsExpression(node) ||
      compiler.isNonNullExpression(node) ||
      compiler.isPropertyAccessExpression(node) ||
      compiler.isElementAccessExpression(node) ||
      compiler.isSpreadElement(node)
    ) {
      node = node.expression;
    } else if (
      compiler.isCallExpression(node) &&
      compiler.isPropertyAccessExpression(node.expression)
    ) {
      node = node.expression.expression;
    } else {
      break;
    }
  }
  if (!compiler.isIdentifier(node)) return "";
  const binding = findBinding({ node, module }, context, { left: MAX_HOPS });
  if (binding.kind === "blocked") return `: ${binding.why}`;
  if (binding.kind !== "value" || depth >= 5) return "";
  return describeBlocker(
    resolveExpression(binding.value, context),
    context,
    depth + 1,
  );
}

/** The string an expression stands for, or null when it is not a plain string. */
function readString(
  value: Located,
  context: Context,
  hops?: Hops,
): string | null {
  const { node, module } = resolveExpression(value, context, hops);
  const compiler = module.compiler;
  return compiler.isStringLiteral(node) ||
    compiler.isNoSubstitutionTemplateLiteral(node)
    ? node.text
    : null;
}

type ObjectShape = {
  /** Keys whose value is settled: nothing written after them can replace it. */
  certain: Map<string, Located | null>;
  /** Keys written before a hole, which that hole may replace. */
  shadowed: Map<string, Located | null>;
  /** Spreads and computed keys that could not be read. */
  holes: Hole[];
};
/** `text` is the source of the unread part, `why` what stopped the reader (or ""). */
type Hole = { text: string; why: string };

/**
 * Reads an object literal's keys in order, following spreads of readable
 * objects. A value of null is a key that is there but is not an expression
 * (a method or accessor).
 */
function readObject(
  object: Located<ts.ObjectLiteralExpression>,
  context: Context,
  hops: Hops = { left: MAX_HOPS },
): ObjectShape {
  const { module } = object;
  const compiler = module.compiler;
  const shape: ObjectShape = {
    certain: new Map(),
    shadowed: new Map(),
    holes: [],
  };
  const setKey = (key: string, value: Located | null) => {
    shape.shadowed.delete(key);
    shape.certain.set(key, value);
  };
  const addHoles = (holes: Hole[]) => {
    for (const [key, value] of shape.certain) shape.shadowed.set(key, value);
    shape.certain.clear();
    shape.holes.push(...holes);
  };

  for (const property of object.node.properties) {
    if (compiler.isSpreadAssignment(property)) {
      const spread = resolveExpression(
        { node: property.expression, module },
        context,
        hops,
      );
      if (!isObjectLiteral(spread)) {
        addHoles([
          {
            text: describeNode(property, module),
            why: describeBlocker(spread, context),
          },
        ]);
        continue;
      }
      const inner = readObject(spread, context, hops);
      if (inner.holes.length > 0) addHoles(inner.holes);
      for (const [key, value] of inner.shadowed) {
        shape.certain.delete(key);
        shape.shadowed.set(key, value);
      }
      for (const [key, value] of inner.certain) setKey(key, value);
      continue;
    }
    const name = property.name;
    const key =
      compiler.isIdentifier(name) ||
      compiler.isStringLiteral(name) ||
      compiler.isNoSubstitutionTemplateLiteral(name) ||
      compiler.isNumericLiteral(name)
        ? name.text
        : compiler.isComputedPropertyName(name)
          ? readString({ node: name.expression, module }, context, hops)
          : null;
    if (key === null) {
      addHoles([
        {
          text: describeNode(name, module),
          why: compiler.isComputedPropertyName(name)
            ? describeBlocker(
                resolveExpression({ node: name.expression, module }, context),
                context,
              )
            : "",
        },
      ]);
    } else if (compiler.isPropertyAssignment(property)) {
      setKey(key, { node: property.initializer, module });
    } else if (compiler.isShorthandPropertyAssignment(property)) {
      setKey(key, { node: property.name, module });
    } else {
      setKey(key, null);
    }
  }
  return shape;
}

type Lookup =
  | { kind: "found"; value: Located | null }
  | { kind: "uncertain"; hole: Hole }
  | { kind: "missing" };

function lookUpKey(shape: ObjectShape, key: string): Lookup {
  if (shape.certain.has(key))
    return { kind: "found", value: shape.certain.get(key) ?? null };
  if (shape.holes.length > 0)
    return { kind: "uncertain", hole: shape.holes[0] };
  return { kind: "missing" };
}

/**
 * The function a call names: `defineTable(...)`, an import alias of it, or
 * `anything.defineTable(...)`. Null for any other kind of callee.
 */
function readCalleeName(
  call: ts.CallExpression,
  module: SourceModule,
): string | null {
  const compiler = module.compiler;
  const callee = call.expression;
  if (compiler.isIdentifier(callee)) {
    const binding = module.imports.get(callee.text);
    return binding && binding.imported !== "default" && binding.imported !== "*"
      ? binding.imported
      : callee.text;
  }
  return compiler.isPropertyAccessExpression(callee) ? callee.name.text : null;
}

/** Every call to `name` in the file's code (never one in a comment or a string). */
function listCalls(module: SourceModule, name: string): ts.CallExpression[] {
  const compiler = module.compiler;
  const calls: ts.CallExpression[] = [];
  const visit = (node: ts.Node) => {
    if (
      compiler.isCallExpression(node) &&
      readCalleeName(node, module) === name
    )
      calls.push(node);
    compiler.forEachChild(node, visit);
  };
  visit(module.sourceFile);
  return calls;
}

/** One `app.use(component)` of a `convex.config.ts`. */
export type Install = {
  /** What the config file imports the component from, such as `@convex-dev/workpool/convex.config`. */
  specifier: string;
  /**
   * The `defineComponent("name")` call that import leads to: its name and the
   * file it is in. Or why the import could not be followed there.
   */
  definition: { name: string; filePath: string | null } | { problem: string };
};

/**
 * True for a call to one of `names` as `convex/server` exports them: imported
 * from there under any name, or `server.defineApp()` on its namespace. A
 * function of the project's own that shares the name is not it. A name that
 * nothing in the file declares or imports counts, as in a pasted snippet.
 */
function isServerCall(
  value: Located<ts.Node>,
  names: string[],
): value is Located<ts.CallExpression> {
  const { node, module } = value;
  const compiler = module.compiler;
  if (!compiler.isCallExpression(node)) return false;
  const callee = node.expression;
  const member = compiler.isPropertyAccessExpression(callee)
    ? callee.name.text
    : null;
  const owner = compiler.isPropertyAccessExpression(callee)
    ? callee.expression
    : callee;
  if (!compiler.isIdentifier(owner) || findDeclaration(owner, module))
    return false;
  const binding = module.imports.get(owner.text);
  if (binding && binding.specifier !== "convex/server") return false;
  const name =
    member === null
      ? (binding?.imported ?? owner.text)
      : binding?.imported === "*"
        ? member
        : null;
  return name !== null && names.includes(name);
}

/** Strips parentheses and type-only wrappers, and nothing else. */
function unwrapExpression(compiler: TypeScript, node: ts.Expression) {
  let current = node;
  while (
    compiler.isParenthesizedExpression(current) ||
    compiler.isAsExpression(current) ||
    compiler.isNonNullExpression(current) ||
    compiler.isSatisfiesExpression?.(current)
  )
    current = current.expression;
  return current;
}

/**
 * Reads the component passed to `app.use(...)`: where it is imported from, and
 * the `defineComponent("name")` call that leads to. `problem` when it is not
 * an imported name at all.
 */
function readInstall(
  argument: ts.Expression | undefined,
  config: SourceModule,
  context: Context,
): Install | { problem: string } {
  const compiler = config.compiler;
  if (!argument) return { problem: "a use(...) call names no component" };
  const where = describeLocation(argument, config);
  const component = unwrapExpression(compiler, argument);
  const imported =
    compiler.isIdentifier(component) && !findDeclaration(component, config)
      ? config.imports.get(component.text)
      : undefined;
  if (!imported || imported.imported === "*") {
    return {
      problem: `the component installed at ${where} ("${describeNode(argument, config)}") is not a name imported in that file`,
    };
  }
  const { specifier } = imported;
  const hops: Hops = { left: MAX_HOPS };
  const found = findExport(config, specifier, imported.imported, context, hops);
  if ("problem" in found) {
    return {
      specifier,
      definition: {
        problem: `"${imported.name.text}" (${where}) is imported from "${specifier}", ${found.problem}`,
      },
    };
  }
  const definition = resolveExpression(found, context, hops);
  const name = isServerCall(definition, ["defineComponent"])
    ? definition.node.arguments[0]
    : undefined;
  if (!name || !definition.module.compiler.isStringLiteralLike(name)) {
    return {
      specifier,
      definition: {
        problem: `"${imported.name.text}" (${where}) could not be followed to a defineComponent("name") call (it leads to "${describeNode(definition.node, definition.module)}" in ${definition.module.label})`,
      },
    };
  }
  return {
    specifier,
    definition: { name: name.text, filePath: definition.module.filePath },
  };
}

/**
 * Reads everything a `convex.config.ts` installs: each `app.use(component)`,
 * followed to the component's `defineComponent("name")` call. Comes back with
 * a `problem` whenever a component could be installed out of this reader's
 * sight: the app is not a plain `const app = defineApp()`, it is handed to
 * other code or exported by name, or what is installed is not an import.
 */
export function readInstalls(
  config: SourceModule,
  loader: ModuleLoader | null,
): Install[] | { problem: string } {
  const compiler = config.compiler;
  const definers = ["defineApp", "defineComponent"];
  if (config.syntaxError)
    return { problem: `it has a syntax error (${config.syntaxError})` };
  const exported = config.defaultExport ?? config.exports.get("default");
  if (!exported) return { problem: "it has no default export" };
  const app = unwrapExpression(compiler, exported);
  // `export default defineApp()`: with no name, nothing can be installed on it.
  if (isServerCall({ node: app, module: config }, definers)) return [];
  const declaration = compiler.isIdentifier(app)
    ? findDeclaration(app, config)
    : null;
  if (
    !compiler.isIdentifier(app) ||
    declaration?.kind !== "const" ||
    !isServerCall(
      {
        node: unwrapExpression(compiler, declaration.initializer),
        module: config,
      },
      definers,
    )
  ) {
    return {
      problem: `its default export "${describeNode(exported, config)}" is not defineApp() or defineComponent(...), or a const that holds one`,
    };
  }
  for (const [name, value] of config.exports) {
    if (
      name !== "default" &&
      compiler.isIdentifier(value) &&
      findDeclaration(value, config) === declaration
    ) {
      return {
        problem: `"${app.text}" is also exported as "${name}", so another file can install components on it`,
      };
    }
  }

  const context: Context = { loader };
  const installs: Install[] = [];
  for (const reference of getIndex(config).identifiers.get(app.text) ?? []) {
    if (
      reference === declaration.name ||
      findDeclaration(reference, config) !== declaration ||
      !isValueReference(reference, config)
    )
      continue;
    // The default export itself, whatever wraps it (`export default app satisfies X`).
    if (reference === app) continue;
    const parent = reference.parent;
    // `app.use(component)` and nothing else: any other use may install one unseen.
    const call =
      compiler.isPropertyAccessExpression(parent) &&
      parent.expression === reference &&
      parent.name.text === "use" &&
      compiler.isCallExpression(parent.parent) &&
      parent.parent.expression === parent
        ? parent.parent
        : null;
    if (
      !call ||
      call.arguments.some((each) => compiler.isSpreadElement(each))
    ) {
      return {
        problem: `"${app.text}" is used at ${describeLocation(reference, config)} in some other way than ${app.text}.use(component), so what it installs is not known`,
      };
    }
    const install = readInstall(call.arguments[0], config, context);
    if ("problem" in install) return install;
    installs.push(install);
  }
  return installs;
}

/** Every `defineCascade(...)` call in the file, including `defineCascade<...>(` and import aliases. */
export function listCascadeCalls(module: SourceModule): ts.CallExpression[] {
  return listCalls(module, "defineCascade");
}

type SchemaModel = {
  label: string;
  /** Why no table can be read at all, if so. */
  problem: string | null;
  tables: ObjectShape | null;
  /**
   * Table name -> its fields, or why they could not be read. One shape for
   * `defineTable({...})`, one per member for a union of objects. Filled on demand.
   */
  fields: Map<string, ObjectShape[] | string>;
};

function readSchema(module: SourceModule, context: Context): SchemaModel {
  const { label, compiler } = module;
  const schema: SchemaModel = {
    label,
    problem: null,
    tables: null,
    fields: new Map(),
  };
  if (module.syntaxError) {
    schema.problem = `${label} has a syntax error (${module.syntaxError})`;
    return schema;
  }

  const calls = listCalls(module, "defineSchema");
  let call: Located<ts.CallExpression> | null =
    calls.length === 1 ? { node: calls[0], module } : null;
  if (!call && module.defaultExport) {
    const exported = resolveExpression(
      { node: module.defaultExport, module },
      context,
    );
    if (
      exported.module.compiler.isCallExpression(exported.node) &&
      readCalleeName(exported.node, exported.module) === "defineSchema"
    ) {
      call = exported as Located<ts.CallExpression>;
    }
  }
  if (!call) {
    schema.problem =
      calls.length === 0
        ? `could not find defineSchema(...) in ${label}`
        : `could not tell which of the ${calls.length} defineSchema(...) calls in ${label} is the schema`;
    return schema;
  }

  const tablesArgument = call.node.arguments[0];
  if (!tablesArgument || compiler.isSpreadElement(tablesArgument)) {
    schema.problem = `defineSchema(...) has no tables argument in ${label}`;
    return schema;
  }
  const tables = resolveExpression(
    { node: tablesArgument, module: call.module },
    context,
  );
  if (!isObjectLiteral(tables)) {
    schema.problem = `could not resolve schema tables expression "${describeNode(tablesArgument, call.module)}" in ${label}${describeBlocker(tables, context)}`;
    return schema;
  }
  schema.tables = readObject(tables, context);
  return schema;
}

/**
 * Collects the object literals that describe a table's rows: the one in
 * `defineTable({...})` or `defineTable(v.object({...}))`, or one for each
 * member of `defineTable(v.union(v.object({...}), ...))`. Returns the first
 * part that is something else, or null when every part was read.
 */
function collectRowObjects(
  row: Located,
  context: Context,
  hops: Hops,
  rows: Located<ts.ObjectLiteralExpression>[],
): Located | null {
  const resolved = resolveExpression(row, context, hops);
  if (isObjectLiteral(resolved)) {
    rows.push(resolved);
    return null;
  }
  const { node, module } = resolved;
  const compiler = module.compiler;
  if (
    !compiler.isCallExpression(node) ||
    !compiler.isPropertyAccessExpression(node.expression) ||
    node.arguments.length === 0 ||
    node.arguments.some((argument) => compiler.isSpreadElement(argument))
  )
    return resolved;
  const kind = node.expression.name.text;
  if (kind === "object") {
    const fields = resolveExpression(
      { node: node.arguments[0], module },
      context,
      hops,
    );
    if (!isObjectLiteral(fields)) return fields;
    rows.push(fields);
    return null;
  }
  if (kind !== "union") return resolved;
  for (const member of node.arguments) {
    const stuck = collectRowObjects(
      { node: member, module },
      context,
      hops,
      rows,
    );
    if (stuck) return stuck;
  }
  return null;
}

/**
 * Reads the fields of `defineTable({...})`, also through `.index(...)` chains
 * and `v.object({...})`. A table that is a union of objects comes back as the
 * fields of each member, the way the runtime reads it (`resolvePlan`).
 */
function readTableFields(
  table: Located,
  name: string,
  label: string,
  context: Context,
): ObjectShape[] | string {
  const hops: Hops = { left: MAX_HOPS };
  let current = resolveExpression(table, context, hops);
  let definition: Located<ts.CallExpression> | null = null;
  while (hops.left-- > 0) {
    const { node, module } = current;
    const compiler = module.compiler;
    if (!compiler.isCallExpression(node)) break;
    if (readCalleeName(node, module) === "defineTable") {
      definition = { node, module };
      break;
    }
    // `defineTable({...}).index(...)`: step back to what the method was called on.
    if (!compiler.isPropertyAccessExpression(node.expression)) break;
    current = resolveExpression(
      { node: node.expression.expression, module },
      context,
      hops,
    );
  }
  if (!definition)
    return `could not resolve table definition for "${name}" in ${label}${describeBlocker(current, context)}`;

  const { module } = definition;
  const argument = definition.node.arguments[0];
  if (!argument || module.compiler.isSpreadElement(argument)) {
    return `could not statically parse fields of table "${name}" in ${label}`;
  }
  const rows: Located<ts.ObjectLiteralExpression>[] = [];
  const stuck = collectRowObjects(
    { node: argument, module },
    context,
    hops,
    rows,
  );
  if (stuck)
    return `could not statically parse fields of table "${name}" in ${label}${describeBlocker(stuck, context)}`;
  return rows.map((row) => readObject(row, context, hops));
}

type IdTarget =
  | { kind: "id"; table: string }
  /** The field is known, and it is not a reference to exactly one table. */
  | { kind: "notId"; why: string }
  | { kind: "unknown"; why: string };

/** `v.<kind>(...)` validators that hold something other than a document id or null. */
const OTHER_VALIDATORS = new Set([
  "any",
  "array",
  "bigint",
  "boolean",
  "bytes",
  "float64",
  "int64",
  "literal",
  "number",
  "object",
  "record",
  "string",
]);

/** `convex-helpers/validators`, whose `nullable(x)` is `v.union(v.null(), x)`. */
const HELPER_VALIDATORS = /^convex-helpers\/validators(\.[cm]?js)?$/;

/**
 * The kind of validator a call builds: `"id"` for `v.id(...)`, and
 * `"nullable"` for the `nullable(...)` of convex-helpers too, when that is
 * where the name is imported from. Null for any other call.
 */
function readValidatorKind(
  call: ts.CallExpression,
  module: SourceModule,
): string | null {
  const compiler = module.compiler;
  const callee = call.expression;
  if (compiler.isPropertyAccessExpression(callee))
    return compiler.isIdentifier(callee.expression) ? callee.name.text : null;
  if (!compiler.isIdentifier(callee) || findDeclaration(callee, module))
    return null;
  const binding = module.imports.get(callee.text);
  return binding?.imported === "nullable" &&
    HELPER_VALIDATORS.test(binding.specifier)
    ? "nullable"
    : null;
}

/**
 * Collects what a field validator can hold, the way the runtime does: the
 * tables of its `v.id(...)` members (through `v.optional`, `v.nullable` and
 * `v.union`), and whether anything other than an id or null is allowed.
 */
function collectIdTables(
  validator: Located,
  context: Context,
  hops: Hops,
  found: { tables: Set<string>; other: boolean; unknown: string | null },
): void {
  const resolved = resolveExpression(validator, context, hops);
  const { node, module } = resolved;
  const compiler = module.compiler;
  // Convex also spells v.optional(validator) as validator.optional().
  if (
    compiler.isCallExpression(node) &&
    compiler.isPropertyAccessExpression(node.expression) &&
    node.expression.name.text === "optional" &&
    node.arguments.length === 0
  ) {
    collectIdTables({ node: node.expression.expression, module }, context, hops, found);
    return;
  }
  const kind = compiler.isCallExpression(node)
    ? readValidatorKind(node, module)
    : null;
  if (!compiler.isCallExpression(node) || kind === null) {
    found.unknown ??= `"${describeNode(node, module)}"${describeBlocker(resolved, context)}`;
    return;
  }
  const members = node.arguments;
  if (kind === "null") return;
  if (OTHER_VALIDATORS.has(kind)) {
    found.other = true;
    return;
  }
  if (
    kind !== "id" &&
    kind !== "optional" &&
    kind !== "nullable" &&
    kind !== "union"
  ) {
    // Not a validator this reader knows, such as a helper that builds one.
    found.unknown ??= `"${describeNode(node, module)}"`;
    return;
  }
  if (
    members.length === 0 ||
    members.some((member) => compiler.isSpreadElement(member))
  ) {
    found.unknown ??= `"${describeNode(node, module)}"`;
    return;
  }
  if (kind === "id") {
    const name = resolveExpression({ node: members[0], module }, context, hops);
    const table = readString(name, context, hops);
    if (table === null)
      found.unknown ??= `"${describeNode(node, module)}"${describeBlocker(name, context)}`;
    else found.tables.add(table);
    return;
  }
  for (const member of kind === "union" ? members : [members[0]]) {
    collectIdTables({ node: member, module }, context, hops, found);
  }
}

/** The table that `table.field` references, read from the schema. */
function findIdTarget(
  schema: SchemaModel,
  table: string,
  field: string,
  context: Context,
): IdTarget {
  const { label } = schema;
  if (!schema.tables) {
    return {
      kind: "unknown",
      why: schema.problem ?? `could not read ${label}`,
    };
  }
  const tableLookup = lookUpKey(schema.tables, table);
  if (tableLookup.kind === "missing") {
    return { kind: "notId", why: `table "${table}" is not in ${label}` };
  }
  if (tableLookup.kind === "uncertain") {
    return {
      kind: "unknown",
      why: `table "${table}" may be set by "${tableLookup.hole.text}", which could not be read${tableLookup.hole.why}`,
    };
  }
  if (!tableLookup.value) {
    return {
      kind: "unknown",
      why: `could not resolve table definition for "${table}"`,
    };
  }

  let fields = schema.fields.get(table);
  if (fields === undefined) {
    fields = readTableFields(tableLookup.value, table, label, context);
    schema.fields.set(table, fields);
  }
  if (typeof fields === "string") return { kind: "unknown", why: fields };

  // The field's validator in each member of the table that has it.
  const validators: Located[] = [];
  for (const member of fields) {
    const fieldLookup = lookUpKey(member, field);
    if (fieldLookup.kind === "missing") continue;
    if (fieldLookup.kind === "uncertain") {
      return {
        kind: "unknown",
        why: `the field may be set by "${fieldLookup.hole.text}", which could not be read${fieldLookup.hole.why}`,
      };
    }
    if (!fieldLookup.value)
      return { kind: "unknown", why: "the field is not a plain value" };
    validators.push(fieldLookup.value);
  }
  if (validators.length === 0) {
    return {
      kind: "notId",
      why: `table "${table}" has no field "${field}" in ${label}`,
    };
  }

  const found = {
    tables: new Set<string>(),
    other: false,
    unknown: null as string | null,
  };
  for (const validator of validators)
    collectIdTables(validator, context, { left: MAX_HOPS }, found);
  if (found.unknown !== null) {
    return {
      kind: "unknown",
      why: `could not read the validator ${found.unknown}`,
    };
  }
  const [target] = found.tables;
  if (found.tables.size !== 1 || found.other) {
    return {
      kind: "notId",
      why: "the field is not a v.id(...) of exactly one table",
    };
  }
  if (target.startsWith("_")) {
    return {
      kind: "notId",
      why: `the field references the system table "${target}"`,
    };
  }
  return { kind: "id", table: target };
}

type RuleSet = {
  /** How many `defineCascade(...)` calls the file has. */
  calls: number;
  /** `table.field` pairs with a rule other than `"noAction"`. */
  active: Array<{ table: string; field: string }>;
  reasons: string[];
};

/** The action of one rule: `"cascade"`, or `{ action: "cascade", ... }`. Else why it could not be read. */
function readRuleAction(
  rule: Located,
  context: Context,
): { action: string } | { why: string } {
  let resolved = resolveExpression(rule, context);
  if (isObjectLiteral(resolved)) {
    const action = lookUpKey(readObject(resolved, context), "action");
    if (action.kind === "uncertain") return { why: action.hole.why };
    if (action.kind !== "found" || !action.value) return { why: "" };
    resolved = resolveExpression(action.value, context);
  }
  const action = readString(resolved, context);
  return action === null
    ? { why: describeBlocker(resolved, context) }
    : { action };
}

/** Reads the rules argument of every `defineCascade(...)` call in a file. */
function readRules(module: SourceModule, context: Context): RuleSet {
  const compiler = module.compiler;
  const calls = listCascadeCalls(module);
  const rules: RuleSet = { calls: calls.length, active: [], reasons: [] };
  if (module.syntaxError) {
    rules.reasons.push(
      `${module.label} has a syntax error (${module.syntaxError})`,
    );
  }

  for (const call of calls) {
    const where = describeLocation(call, module);
    const argument = call.arguments[2];
    if (
      !argument ||
      call.arguments.some((each) => compiler.isSpreadElement(each))
    ) {
      rules.reasons.push(
        `could not find the rules argument of defineCascade(...) (${where})`,
      );
      continue;
    }
    const tables = resolveExpression({ node: argument, module }, context);
    if (!isObjectLiteral(tables)) {
      rules.reasons.push(
        `could not resolve rules argument "${describeNode(argument, module)}" in defineCascade(...) (${where})${describeBlocker(tables, context)}`,
      );
      continue;
    }
    const tableShape = readObject(tables, context);
    for (const hole of tableShape.holes) {
      rules.reasons.push(
        `could not statically parse rules entry "${hole.text}" in defineCascade(...) (${where})${hole.why}`,
      );
    }
    // A shadowed entry is most likely still in force, and counting it can only protect more.
    for (const [table, value] of [
      ...tableShape.shadowed,
      ...tableShape.certain,
    ]) {
      const fields = value ? resolveExpression(value, context) : null;
      if (!fields || !isObjectLiteral(fields)) {
        rules.reasons.push(
          `could not resolve rules for table "${table}" in defineCascade(...) (${where})${fields ? describeBlocker(fields, context) : ""}`,
        );
        continue;
      }
      const fieldShape = readObject(fields, context);
      for (const hole of fieldShape.holes) {
        rules.reasons.push(
          `could not statically parse rule "${hole.text}" on table "${table}" (${where})${hole.why}`,
        );
      }
      for (const [field, rule] of [
        ...fieldShape.shadowed,
        ...fieldShape.certain,
      ]) {
        const read = rule ? readRuleAction(rule, context) : { why: "" };
        if ("why" in read) {
          rules.reasons.push(
            `could not statically determine rule action for "${table}.${field}" (${where})${read.why}`,
          );
        } else if (read.action !== "noAction") {
          rules.active.push({ table, field });
        }
      }
    }
  }
  return rules;
}

/**
 * Works out the protected tables from a parsed schema and the parsed files
 * that call `defineCascade(...)`: the tables referenced by a field whose rule
 * is anything other than `"noAction"`.
 *
 * The schema is only consulted for the fields that have such a rule, so a part
 * of it that cannot be read only matters when a rule needs it.
 */
export function analyzeModules(
  schemaModule: SourceModule,
  cascadeModules: SourceModule[],
  loader: ModuleLoader | null,
): DiscoveryResult {
  const context: Context = { loader };
  const reasons = new Set<string>();
  const tables = new Set<string>();
  const active: RuleSet["active"] = [];
  let calls = 0;

  for (const module of cascadeModules) {
    const rules = readRules(module, context);
    calls += rules.calls;
    active.push(...rules.active);
    for (const reason of rules.reasons) reasons.add(reason);
  }
  if (calls === 0) reasons.add("could not find defineCascade(...)");
  const rulesFullyRead = reasons.size === 0;

  const schema = readSchema(schemaModule, context);
  for (const { table, field } of active) {
    const target = findIdTarget(schema, table, field, context);
    if (target.kind === "id") tables.add(target.table);
    else {
      reasons.add(
        `could not resolve target table for "${table}.${field}" in ${schema.label}: ${target.why}`,
      );
    }
  }
  if (!rulesFullyRead) {
    // Unread rules may name any table, so every unread part of the schema counts too.
    if (schema.problem) reasons.add(schema.problem);
    for (const hole of schema.tables?.holes ?? []) {
      reasons.add(
        `could not statically parse schema entry "${hole.text}" in ${schema.label}${hole.why}`,
      );
    }
  }

  return {
    status: reasons.size > 0 ? "incomplete" : "ok",
    tables,
    reasons: [...reasons],
  };
}

/**
 * Analyzes `schema.ts` and `cascade.ts` source strings and returns both the
 * discovered protected tables and any constructs that could not be resolved.
 * Imports cannot be followed from a string: use `discoverProtectedTablesDetailed`
 * for files on disk.
 */
export function analyzeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): DiscoveryResult {
  const loaded = loadTypeScript();
  if ("problem" in loaded)
    return {
      status: "incomplete",
      tables: new Set(),
      reasons: [loaded.problem],
    };
  const { compiler } = loaded;
  return analyzeModules(
    parseSourceModule(compiler, schemaSource, "schema.ts", null),
    [parseSourceModule(compiler, cascadeSource, "cascade.ts", null)],
    null,
  );
}

export function computeProtectedTables(
  schemaSource: string,
  cascadeSource: string,
): Set<string> {
  return analyzeProtectedTables(schemaSource, cascadeSource).tables;
}
