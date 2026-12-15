// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import { createRequire } from "node:module";
import cascadePlugin, {
  analyzeProtectedTables,
  discoverProtectedTablesDetailed,
} from "./index.js";
import * as analyze from "./analyze.js";

const RULE = "@convex-dev/cascade-delete/no-direct-delete";
const SOURCE_GLOB = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

const SCHEMA = `
import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";

export default defineSchema({
  workspaces: defineTable({ name: v.string() }),
  users: defineTable({ workspaceId: v.id("workspaces") }).index("by_workspaceId", ["workspaceId"]),
  reactions: defineTable({ userId: v.id("users") }).index("by_userId", ["userId"]),
});
`;

/** Protects `workspaces` only: `users` is referenced by a "noAction" rule. */
const CASCADE = `
import { defineCascade } from "@convex-dev/cascade-delete";
import { components } from "./_generated/api";
import schema from "./schema";

export const rules = defineCascade(components.cascadeDelete, schema, {
  users: { workspaceId: "cascade" },
  reactions: { userId: "noAction" },
});
`;

const PROTECTED_DELETE = `
export async function remove(ctx: any, id: any) {
  await ctx.db.delete("workspaces", id);
}
`;

const LEAF_DELETE = `
export async function remove(ctx: any, id: any) {
  await ctx.db.delete("reactions", id);
}
`;

const projectRoots: string[] = [];

/** Writes `files` (relative path -> content) into a fresh temp directory. */
function createProject(files: Record<string, string>): string {
  const root = fs.mkdtempSync(
    path.join(fs.realpathSync(os.tmpdir()), "cascade-eslint-"),
  );
  projectRoots.push(root);
  for (const [relativePath, content] of Object.entries(files)) {
    const full = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return root;
}

/** Lints `code` as `file` with the rule switched on for every source file. */
function lintCode(
  root: string,
  file: string,
  code: string,
  ruleOptions?: object,
) {
  const linter = new Linter({ configType: "flat", cwd: root });
  const config = [
    {
      files: [SOURCE_GLOB],
      languageOptions: { parser: tseslint.parser },
      plugins: { "@convex-dev/cascade-delete": cascadePlugin as any },
      rules: { [RULE]: ruleOptions ? ["error", ruleOptions] : "error" },
    },
  ];
  return linter.verify(code, config as any, path.join(root, file));
}

function listMessageIds(
  messages: Linter.LintMessage[],
): Array<string | undefined> {
  return messages.map((m) => (m.fatal ? `fatal: ${m.message}` : m.messageId));
}

/** The protected delete must be flagged and the leaf delete must pass. */
function expectRuleWorks(root: string, file: string, ruleOptions?: object) {
  expect(
    listMessageIds(lintCode(root, file, PROTECTED_DELETE, ruleOptions)),
  ).toEqual(["no-direct-delete"]);
  expect(
    listMessageIds(lintCode(root, file, LEAF_DELETE, ruleOptions)),
  ).toEqual([]);
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const root of projectRoots.splice(0)) {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

describe("finding the Convex functions directory", () => {
  test("F14: a second schema.ts in a subfolder does not turn the rule off there", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      "convex/billing/schema.ts": `import { v } from "convex/values";\nexport const invoiceFields = { amount: v.number() };\n`,
    });
    expectRuleWorks(root, "convex/billing/invoices.ts");
  });

  test("F14 neighbour: nested schema.ts two levels down, with no package.json or convex.json", () => {
    // The project is a repository one folder down from a decoy Convex project:
    // the search must stop at the repository root (the folder with `.git`) and
    // never pick up whatever sits above it, here or on the machine running this.
    const outer = createProject({
      "project/.git/HEAD": "ref: refs/heads/main\n",
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE.replace(`"cascade"`, `"noAction"`).replace(
        `userId: "noAction"`,
        `userId: "cascade"`,
      ),
      "project/convex/schema.ts": SCHEMA,
      "project/convex/cascade.ts": CASCADE,
      "project/convex/billing/schema.ts": `export const a = 1;\n`,
      "project/convex/billing/eu/schema.ts": `export const b = 2;\n`,
    });
    expectRuleWorks(path.join(outer, "project"), "convex/billing/eu/invoices.ts");
  });

  test("F14 neighbour: convex.json `functions` names the functions directory", () => {
    const root = createProject({
      "package.json": "{}",
      "convex.json": JSON.stringify({ functions: "backend/fns/" }),
      "backend/fns/schema.ts": SCHEMA,
      "backend/fns/cascade.ts": CASCADE,
      "backend/fns/billing/schema.ts": `export const a = 1;\n`,
      // A decoy next to package.json that must not be picked.
      "convex/schema.ts": `export default defineSchema({});\n`,
    });
    expectRuleWorks(root, "backend/fns/billing/invoices.ts");
  });

  test("F14 neighbour: a component folder (convex.config.ts) keeps its own schema and rules", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/convex.config.ts": `export default defineApp();\n`,
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      "convex/widgets/convex.config.ts": `export default defineComponent("widgets");\n`,
      "convex/widgets/schema.ts": `
        export default defineSchema({
          widgets: defineTable({ name: v.string() }),
          parts: defineTable({ widgetId: v.id("widgets") }),
        });
      `,
      "convex/widgets/cascade.ts": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          parts: { widgetId: "cascade" },
        });
      `,
    });
    const app = discoverProtectedTablesDetailed(
      path.join(root, "convex/users.ts"),
      { cwd: root },
    );
    expect(app.status).toBe("ok");
    expect([...app.tables]).toEqual(["workspaces"]);
    const component = discoverProtectedTablesDetailed(
      path.join(root, "convex/widgets/parts.ts"),
      {
        cwd: root,
      },
    );
    expect(component.status).toBe("ok");
    expect([...component.tables]).toEqual(["widgets"]);
  });

  test("a component that does not install cascade-delete has no rules, so its deletes pass", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/convex.config.ts": `
        import { defineApp } from "convex/server";
        import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
        import counters from "./counters/convex.config";
        const app = defineApp();
        app.use(cascadeDelete);
        app.use(counters);
        export default app;
      `,
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      "convex/counters/convex.config.ts": `
        import { defineComponent } from "convex/server";
        export default defineComponent("counters");
      `,
      "convex/counters/schema.ts": `export default defineSchema({ workspaces: defineTable({ n: v.number() }) });\n`,
    });
    // "workspaces" here is the component's own table, which nothing protects.
    expect(
      lintCode(root, "convex/counters/public.ts", PROTECTED_DELETE),
    ).toEqual([]);
    // The app around it is still checked.
    expectRuleWorks(root, "convex/workspaces.ts");

    // A component that does install it, but has no defineCascade call yet, is not known to be safe.
    fs.writeFileSync(
      path.join(root, "convex/counters/convex.config.ts"),
      `
        import { defineComponent } from "convex/server";
        import cascadeDelete from "@convex-dev/cascade-delete/convex.config.js";
        const component = defineComponent("counters");
        component.use(cascadeDelete);
        export default component;
      `,
    );
    vi.useFakeTimers({ now: Date.now() + 5_000 });
    expect(
      listMessageIds(
        lintCode(root, "convex/counters/public.ts", PROTECTED_DELETE),
      ),
    ).toEqual(["discovery-incomplete"]);
  });

  test("a sibling Convex app that does not install cascade-delete has no rules, so its deletes pass", () => {
    const root = createProject({
      "package.json": "{}",
      // Installed, as it is in a real project: what the blog's config installs is followed.
      ...createComponentPackage("@convex-dev/workpool", "workpool"),
      "apps/shop/package.json": "{}",
      "apps/shop/convex/convex.config.ts": `
        import { defineApp } from "convex/server";
        import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
        const app = defineApp();
        app.use(cascadeDelete);
        export default app;
      `,
      "apps/shop/convex/schema.ts": SCHEMA,
      "apps/shop/convex/cascade.ts": CASCADE,
      "apps/blog/package.json": "{}",
      "apps/blog/convex/convex.config.ts": `
        import { defineApp } from "convex/server";
        import workpool from "@convex-dev/workpool/convex.config";
        const app = defineApp();
        app.use(workpool);
        export default app;
      `,
      "apps/blog/convex/schema.ts": SCHEMA,
      "apps/blog/convex/posts.ts": `export const a = 1;\n`,
    });
    expectRuleWorks(root, "apps/shop/convex/workspaces.ts");
    expect(lintCode(root, "apps/blog/convex/posts.ts", PROTECTED_DELETE)).toEqual([]);
    expect(lintCode(root, "apps/blog/convex/posts.ts", LEAF_DELETE)).toEqual([]);

    // Without a convex.config.ts the app cannot install any component, so it has no rules either.
    fs.rmSync(path.join(root, "apps/blog/convex/convex.config.ts"));
    vi.useFakeTimers({ now: Date.now() + 5_000 });
    expect(lintCode(root, "apps/blog/convex/posts.ts", LEAF_DELETE)).toEqual([]);
    // With one that does not parse, nothing says the app has no rules.
    fs.writeFileSync(
      path.join(root, "apps/blog/convex/convex.config.ts"),
      `import { defineApp } from "convex/server";\nexport default defineApp(;\n`,
    );
    vi.setSystemTime(Date.now() + 5_000);
    expect(listMessageIds(lintCode(root, "apps/blog/convex/posts.ts", LEAF_DELETE))).toEqual([
      "discovery-incomplete",
    ]);

    // An app that does install it, with no defineCascade call found, is not known to be safe.
    fs.rmSync(path.join(root, "apps/shop/convex/cascade.ts"));
    vi.setSystemTime(Date.now() + 5_000);
    expect(
      listMessageIds(lintCode(root, "apps/shop/convex/workspaces.ts", LEAF_DELETE)),
    ).toEqual(["discovery-incomplete"]);
  });

  test("files in a local component are not checked against the app's tables, whatever the options", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/convex.config.ts": `
        import { defineApp } from "convex/server";
        import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
        import counters from "./counters/convex.config";
        const app = defineApp();
        app.use(cascadeDelete);
        app.use(counters);
        export default app;
      `,
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      "convex/counters/convex.config.ts": `
        import { defineComponent } from "convex/server";
        export default defineComponent("counters");
      `,
      "convex/counters/schema.ts": `export default defineSchema({ workspaces: defineTable({ n: v.number() }) });\n`,
    });
    for (const options of [
      { cascadeFile: "convex/cascade.ts" },
      { schemaFile: "convex/schema.ts" },
      { schemaFile: "convex/schema.ts", cascadeFile: "convex/cascade.ts" },
      { tables: ["workspaces"] },
    ]) {
      const label = JSON.stringify(options);
      // "workspaces" in the component is its own table, which nothing protects.
      expect(lintCode(root, "convex/counters/public.ts", PROTECTED_DELETE, options), label).toEqual([]);
      // The app's own files are still checked with the same options.
      expectRuleWorks(root, "convex/workspaces.ts", options);
    }
  });

  test("a plain JavaScript project is read too", () => {
    const root = createProject({
      "package.json": JSON.stringify({ type: "module" }),
      "convex/convex.config.js": `
        import { defineApp } from "convex/server";
        import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
        const app = defineApp();
        app.use(cascadeDelete);
        export default app;
      `,
      "convex/schema.js": SCHEMA,
      "convex/tables.js": `export const leave = "noAction";\n`,
      "convex/cascade.js": `
        import { defineCascade } from "@convex-dev/cascade-delete";
        import { components } from "./_generated/api.js";
        import schema from "./schema.js";
        import { leave } from "./tables.js";

        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: "cascade" },
          reactions: { userId: leave },
        });
      `,
    });
    expect(
      discoverProtectedTablesDetailed(path.join(root, "convex/workspaces.js"), { cwd: root }),
    ).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });
    const untypedDelete = `export async function remove(ctx, id) { await ctx.db.delete("workspaces", id); }\n`;
    expect(listMessageIds(lintCode(root, "convex/workspaces.js", untypedDelete))).toEqual([
      "no-direct-delete",
    ]);
  });

  test("a convex.json that points at a missing folder is an error", () => {
    const root = createProject({
      "package.json": "{}",
      "convex.json": JSON.stringify({ functions: "bakend/" }),
      "backend/schema.ts": SCHEMA,
      "backend/cascade.ts": CASCADE,
    });
    const messages = lintCode(root, "backend/workspaces.ts", LEAF_DELETE);
    expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
    expect(messages[0].message).toContain("bakend");
  });

  test("F17: a mistyped directory in schemaFile is an error, not 'no rules'", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
    });
    const options = { schemaFile: "convx/schema.ts" };
    const onProtected = lintCode(
      root,
      "convex/workspaces.ts",
      PROTECTED_DELETE,
      options,
    );
    expect(listMessageIds(onProtected)).toEqual(["discovery-incomplete"]);
    expect(onProtected[0].message).toContain("convx/schema.ts");
    expect(onProtected[0].message).toContain("schemaFile");
    // The rule cannot know that "reactions" is a leaf either, so it must not pass quietly.
    expect(
      listMessageIds(
        lintCode(root, "convex/workspaces.ts", LEAF_DELETE, options),
      ),
    ).toEqual(["discovery-incomplete"]);
  });

  test("F17 neighbour: a mistyped cascadeFile, or a schemaFile that is a directory, is an error", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
    });
    for (const options of [
      { cascadeFile: "convex/cascde.ts" },
      { schemaFile: "convex" },
    ]) {
      const messages = lintCode(
        root,
        "convex/workspaces.ts",
        LEAF_DELETE,
        options,
      );
      expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
      expect(messages[0].message).toContain(Object.values(options)[0]);
    }
  });

  test("F40: configuring only cascadeFile finds the schema next to it", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/lib/cascade.ts": CASCADE.replace("./schema", "../schema"),
    });
    const options = { cascadeFile: "convex/lib/cascade.ts" };
    // A file outside convex/ (for example shared server helpers) has no schema.ts above it.
    expectRuleWorks(root, "src/server/cleanup.ts", options);
    expectRuleWorks(root, "convex/workspaces.ts", options);
  });

  test("F40 neighbour: configuring only schemaFile searches that folder for defineCascade", () => {
    const root = createProject({
      "package.json": "{}",
      "backend/schema.ts": SCHEMA,
      "backend/lib/cascade.ts": CASCADE.replace("./schema", "../schema"),
    });
    expectRuleWorks(root, "src/server/cleanup.ts", {
      schemaFile: "backend/schema.ts",
    });
  });
});

describe("finding the file that calls defineCascade", () => {
  test("F15: defineCascade in a subfolder is found", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/lib/cascade.ts": CASCADE.replace("./schema", "../schema"),
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F16: `defineCascade<...>(` outside cascade.ts is found", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/rules.ts": CASCADE.replace(
        "defineCascade(",
        "defineCascade<typeof schema>(",
      ),
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F16 neighbour: explicit type arguments are read by analyzeProtectedTables", () => {
    const analysis = analyzeProtectedTables(
      SCHEMA,
      CASCADE.replace("defineCascade(", "defineCascade<typeof schema>("),
    );
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F16 neighbour: an aliased or namespaced defineCascade call is found", () => {
    const aliased = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/rules.ts": CASCADE.replace(
        "{ defineCascade }",
        "{ defineCascade as onDelete }",
      ).replace("defineCascade(", "onDelete("),
    });
    expectRuleWorks(aliased, "convex/workspaces.ts");
    const namespaced = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/rules.ts": CASCADE.replace(
        "{ defineCascade }",
        "* as cascadeDelete",
      ).replace("defineCascade(", "cascadeDelete.defineCascade("),
    });
    expectRuleWorks(namespaced, "convex/workspaces.ts");
  });

  test("F23: every defineCascade call is read, not only the first", () => {
    const twoCalls = `
      export const billingRules = defineCascade(components.cascadeDelete, schema, {
        reactions: { userId: "noAction" },
      });
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: "cascade" },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, twoCalls);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });

    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": twoCalls,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F23 neighbour: defineCascade calls in two different files are both read", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          reactions: { userId: "noAction" },
        });
      `,
      "convex/teams/cascade.ts": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: "restrict" },
        });
      `,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F24: a cascade.ts that does not call defineCascade is not mistaken for the rules file", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": `export const WATERFALL_STEPS = 3;\n`,
      "convex/rules.ts": CASCADE,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F25: a comment mentioning `defineCascade(` does not pick the wrong file", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/a_notes.ts": `// TODO: move the defineCascade(...) call out of rules.ts\nexport const notes = 1;\n`,
      "convex/rules.ts": CASCADE,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F25 neighbour: a string mentioning `defineCascade(` does not pick the wrong file", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/a_help.ts": `export const help = "call defineCascade(components.cascadeDelete, schema, rules) once";\n`,
      "convex/rules.ts": CASCADE,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F26: an unreadable file is an error, not 'no rules'", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/aaa.ts": `export const a = 1;\n`,
      "convex/rules.ts": CASCADE,
    });
    const unreadable = path.join(root, "convex/aaa.ts");
    const realReadFileSync = fs.readFileSync;
    vi.spyOn(fs, "readFileSync").mockImplementation(((
      file: any,
      ...rest: any[]
    ) => {
      if (String(file) === unreadable) {
        throw Object.assign(
          new Error(`EACCES: permission denied, open '${unreadable}'`),
          {
            code: "EACCES",
          },
        );
      }
      return (realReadFileSync as any)(file, ...rest);
    }) as any);

    const messages = lintCode(root, "convex/workspaces.ts", LEAF_DELETE);
    expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
    expect(messages[0].message).toContain("aaa.ts");
    // The protected table that was found is still reported as such.
    expect(
      listMessageIds(lintCode(root, "convex/workspaces.ts", PROTECTED_DELETE)),
    ).toEqual(["no-direct-delete"]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "F26 neighbour: a file without read permission, and a broken link, are errors too",
    () => {
      const root = createProject({
        "package.json": "{}",
        "convex/schema.ts": SCHEMA,
        "convex/locked.ts": `export const a = 1;\n`,
        "convex/rules.ts": CASCADE,
      });
      fs.chmodSync(path.join(root, "convex/locked.ts"), 0o000);
      fs.symlinkSync(
        path.join(root, "convex/nowhere.ts"),
        path.join(root, "convex/gone.ts"),
      );
      // A folder that links back to its parent must not make the search loop.
      fs.symlinkSync(path.join(root, "convex"), path.join(root, "convex/self"));
      try {
        const result = discoverProtectedTablesDetailed(
          path.join(root, "convex/workspaces.ts"),
          {
            cwd: root,
          },
        );
        expect(result.status).toBe("incomplete");
        expect([...result.tables]).toEqual(["workspaces"]);
        expect(result.reasons.join("\n")).toContain(
          "convex/locked.ts (EACCES)",
        );
        expect(result.reasons.join("\n")).toContain(
          "convex/gone.ts (broken link)",
        );
        expect(result.reasons).toHaveLength(2);
      } finally {
        fs.chmodSync(path.join(root, "convex/locked.ts"), 0o644);
      }
    },
  );

  test("a link that points at itself is named, and the tables already found are kept", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/rules.ts": CASCADE,
    });
    fs.symlinkSync("loop.ts", path.join(root, "convex/loop.ts"));
    const result = discoverProtectedTablesDetailed(path.join(root, "convex/workspaces.ts"), {
      cwd: root,
    });
    expect(result.status).toBe("incomplete");
    expect([...result.tables]).toEqual(["workspaces"]);
    expect(result.reasons).toHaveLength(1);
    expect(result.reasons[0]).toContain("convex/loop.ts");
  });

  test("a folder with too many files to search fails closed and says how to point at the rules", () => {
    const files: Record<string, string> = {
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/zz/cascade.ts": CASCADE.replace("./schema", "../schema"),
    };
    for (let i = 0; i < 5001; i++) files[`convex/aa/f${i}.ts`] = "";
    const root = createProject(files);
    const messages = lintCode(root, "convex/workspaces.ts", LEAF_DELETE);
    expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
    expect(messages[0].message).toContain("convex/");
    expect(messages[0].message).toContain("more than 5000");
    expect(messages[0].message).toContain("cascadeFile");
    expect(messages[0].message).toContain("schemaFile");
    // Pointing at the file skips the search.
    expectRuleWorks(root, "convex/workspaces.ts", { cascadeFile: "convex/zz/cascade.ts" });
  });

  test("an edit to the rules is picked up after the one-second cache", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
    });
    const file = path.join(root, "convex/workspaces.ts");
    vi.useFakeTimers({ now: 1_000_000 });
    expect([
      ...discoverProtectedTablesDetailed(file, { cwd: root }).tables,
    ]).toEqual(["workspaces"]);

    fs.writeFileSync(
      path.join(root, "convex/cascade.ts"),
      CASCADE.replace(
        `reactions: { userId: "noAction" }`,
        `reactions: { userId: "cascade" }`,
      ),
    );
    vi.setSystemTime(1_000_500);
    expect([
      ...discoverProtectedTablesDetailed(file, { cwd: root }).tables,
    ]).toEqual(["workspaces"]);
    vi.setSystemTime(1_001_500);
    expect(
      [...discoverProtectedTablesDetailed(file, { cwd: root }).tables].sort(),
    ).toEqual(["users", "workspaces"]);
  });

  test("fails closed when the TypeScript parser cannot be loaded", async () => {
    vi.resetModules();
    vi.doMock("node:module", () => ({
      createRequire: () => () => {
        throw new Error("Cannot find module 'typescript'");
      },
    }));
    try {
      const fresh = await import("./index.js");
      const analysis = fresh.analyzeProtectedTables(SCHEMA, CASCADE);
      expect(analysis.status).toBe("incomplete");
      expect(analysis.reasons.join("\n")).toContain('"typescript" package');
      const root = createProject({
        "package.json": "{}",
        "convex/schema.ts": SCHEMA,
        "convex/cascade.ts": CASCADE,
      });
      const discovery = fresh.discoverProtectedTablesDetailed(
        path.join(root, "convex/a.ts"),
        {
          cwd: root,
        },
      );
      expect(discovery.status).toBe("incomplete");
      expect(discovery.reasons.join("\n")).toContain('"typescript" package');
      expect(discovery.reasons.join("\n")).toContain("install");

      // The rule itself reports the delete it can no longer check.
      const linter = new Linter({ configType: "flat", cwd: root });
      const messages = linter.verify(
        LEAF_DELETE,
        [
          {
            files: [SOURCE_GLOB],
            languageOptions: { parser: tseslint.parser },
            plugins: { "@convex-dev/cascade-delete": fresh.default as any },
            rules: { [RULE]: "error" },
          },
        ] as any,
        path.join(root, "convex/workspaces.ts"),
      );
      expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
      expect(messages[0].message).toContain('"typescript" package');
    } finally {
      vi.doUnmock("node:module");
      vi.resetModules();
    }
  });

  test("a typescript package without a parser API is named as such, and a later install is picked up", async () => {
    const real = await vi.importActual<typeof import("node:module")>("node:module");
    let installed: "unusual" | "missing" | "real" = "unusual";
    vi.resetModules();
    vi.doMock("node:module", () => ({
      createRequire: (base: string) => {
        const actual = real.createRequire(base);
        const load = (id: string) => {
          if (id !== "typescript" || installed === "real") return actual(id);
          if (installed === "missing") throw new Error("Cannot find module 'typescript'");
          return { version: "7.0.0-native" };
        };
        return Object.assign(load, { resolve: (id: string) => actual.resolve(id) });
      },
    }));
    try {
      const fresh = await import("./index.js");
      const root = createProject({
        "package.json": "{}",
        "convex/schema.ts": SCHEMA,
        "convex/cascade.ts": CASCADE,
      });
      const discover = () =>
        fresh.discoverProtectedTablesDetailed(path.join(root, "convex/a.ts"), { cwd: root });

      const unusual = discover();
      expect(unusual.status).toBe("incomplete");
      expect(unusual.reasons.join("\n")).toContain("createSourceFile");
      expect(unusual.reasons.join("\n")).toContain("7.0.0-native");
      expect(unusual.reasons.join("\n")).not.toContain("install it as a devDependency");

      installed = "missing";
      vi.useFakeTimers({ now: Date.now() + 60_000 });
      expect(discover().reasons.join("\n")).toContain("could not be found");

      // A failed lookup is not remembered for the life of the process.
      installed = "real";
      vi.setSystemTime(Date.now() + 60_000);
      expect(discover()).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });
    } finally {
      vi.doUnmock("node:module");
      vi.resetModules();
    }
  });

  test("the linted project's typescript is preferred over the one next to the plugin", () => {
    const realPath = createRequire(import.meta.url).resolve("typescript");
    const root = createProject({
      "package.json": "{}",
      "node_modules/typescript/package.json": JSON.stringify({ name: "typescript", main: "index.js" }),
      "node_modules/typescript/index.js": `const real = require(${JSON.stringify(realPath)});\nmodule.exports = Object.assign(Object.create(real), { fromLintedProject: true });\n`,
    });
    const loaded = analyze.loadTypeScript(root);
    expect("compiler" in loaded && (loaded.compiler as any).fromLintedProject).toBe(true);
  });

  test("fails closed when no defineCascade call exists, and `tables: []` opts out", () => {
    const root = createProject({
      "package.json": "{}",
      // The component is installed, so rules are expected and none is found.
      "convex/convex.config.ts": AUTH_APP["convex/convex.config.ts"],
      "convex/schema.ts": SCHEMA,
      "convex/users.ts": `export const a = 1;\n`,
    });
    const messages = lintCode(root, "convex/workspaces.ts", LEAF_DELETE);
    expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
    expect(messages[0].message).toContain("defineCascade");
    expect(messages[0].message).toContain("cascadeFile");
    expect(messages[0].message).toContain("tables: []");
    // A file with no database delete gets no report at all.
    expect(
      lintCode(
        root,
        "convex/workspaces.ts",
        `export const a = new Set<string>().delete("x");\n`,
      ),
    ).toEqual([]);
    // The explicit opt-out.
    expect(
      lintCode(root, "convex/workspaces.ts", PROTECTED_DELETE, { tables: [] }),
    ).toEqual([]);
  });

  test("stays quiet when discovery succeeds and no table is protected", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: "noAction" },
          reactions: { userId: "noAction" },
        });
      `,
    });
    const anyDelete = `export async function remove(ctx: any, id: any) { await ctx.db.delete(id); }\n`;
    expect(lintCode(root, "convex/workspaces.ts", anyDelete)).toEqual([]);
    expect(lintCode(root, "convex/workspaces.ts", PROTECTED_DELETE)).toEqual(
      [],
    );
  });
});

describe("reading schema.ts and the rules", () => {
  test("F20: a regex literal containing a quote does not make a commented-out rule set win", () => {
    const cascadeSource = `
      const QUOTE = /"/;
      // export const old = defineCascade(components.cascadeDelete, schema, { users: { workspaceId: "noAction" } });
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: "cascade" },
        reactions: { userId: "noAction" },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });

    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": cascadeSource,
    });
    expectRuleWorks(root, "convex/workspaces.ts");
  });

  test("F20 neighbour: a regex literal with a quote in schema.ts, and quotes inside template literals", () => {
    const schemaSource = `
      const APOSTROPHE = /'/g;
      const label = \`it's \${"a"} "quoted" // not a comment\`;
      /* v.id("users") in a block comment with a ' quote */
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: v.id("workspaces") }),
        reactions: defineTable({ userId: v.id("users") }),
      });
    `;
    const analysis = analyzeProtectedTables(schemaSource, CASCADE);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F21: code without semicolons is read", () => {
    const schemaSource = `
      import { defineSchema, defineTable } from "convex/server"
      import { v } from "convex/values"

      const users = defineTable({ workspaceId: v.id("workspaces") })
      const reactions = defineTable({ userId: v.id("users") })

      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users,
        reactions,
      })
    `;
    const cascadeSource = `
      import { defineCascade } from "@convex-dev/cascade-delete"

      const myRules = {
        users: { workspaceId: "cascade" },
        reactions: { userId: "noAction" },
      }

      export default defineCascade(components.cascadeDelete, schema, myRules)
    `;
    const analysis = analyzeProtectedTables(schemaSource, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F21 neighbour: a statement that starts with an expression follows the rules variable", () => {
    const cascadeSource = `
      const myRules = {
        users: { workspaceId: "cascade" },
        reactions: { userId: "noAction" },
      }
      console.log("loading rules")
      const rules = defineCascade(components.cascadeDelete, schema, myRules)
      void rules
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F22: a v.id validator held in a variable is followed", () => {
    const schemaSource = `
      const workspaceRef = v.id("workspaces");
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: workspaceRef }),
        reactions: defineTable({ userId: v.id("users") }),
      });
    `;
    const analysis = analyzeProtectedTables(schemaSource, CASCADE);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F22 neighbour: optional, nullable and union wrappers held in variables, and spread field sets", () => {
    const schemaSource = `
      const userRef = v.id("users");
      const maybeUser = v.optional(userRef);
      const ownerFields = { ownerId: v.union(userRef, v.null()), editorId: maybeUser };
      const tableName = "workspaces" as const;
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: v.id(tableName) }),
        docs: defineTable({ title: v.string(), ...ownerFields }),
      });
    `;
    const cascadeSource = `
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: "cascade" },
        docs: { ownerId: "setNull", editorId: "noAction" },
      });
    `;
    const analysis = analyzeProtectedTables(schemaSource, cascadeSource);
    expect(analysis.reasons).toEqual([]);
    expect([...analysis.tables].sort()).toEqual(["users", "workspaces"]);
  });

  test("F38: a generic type cast inside the rules is read", () => {
    const cascadeSource = `
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: "cascade" as Extract<OnDelete, "cascade" | "restrict"> },
        reactions: { userId: "noAction" },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F38 neighbour: generic casts and arrow functions elsewhere in the call", () => {
    const cascadeSource = `
      const pick = <A, B>(a: A, _b: B) => a;
      export const rules = defineCascade(components.cascadeDelete as Record<string, Map<string, number>>, schema, {
        users: { workspaceId: <Extract<OnDelete, "cascade">>"cascade" },
        reactions: { userId: ("noAction" satisfies Extract<OnDelete, "noAction" | "cascade">) },
      } as CascadeRules<DataModelOf<typeof schema>>);
      void pick;
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test('F39: a quoted "action" key is read', () => {
    const cascadeSource = `
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: { "action": "restrict", allowPartialBlock: true } },
        reactions: { userId: { 'action': "noAction" } },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("F39 neighbour: quoted table and field keys, template-literal actions, action in a variable", () => {
    const cascadeSource = `
      const leave = "noAction" as const;
      export const rules = defineCascade(components.cascadeDelete, schema, {
        "users": { "workspaceId": { index: "by_workspaceId", action: \`cascade\` } },
        ["reactions"]: { userId: { action: leave } },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("an unresolved spread only matters when a rule needs what it hides", () => {
    const schemaSource = `
      import { authTables } from "@convex-dev/auth/server";
      export default defineSchema({
        ...authTables,
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: v.id("workspaces") }),
        reactions: defineTable({ userId: v.id("users") }),
      });
    `;
    // Every active rule points at a table written out after the spread: fully known.
    expect(analyzeProtectedTables(schemaSource, CASCADE)).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
    // A rule on a table that only the spread can define: unknown, so incomplete.
    const needsSpread = analyzeProtectedTables(
      schemaSource,
      `export const rules = defineCascade(components.cascadeDelete, schema, {
         users: { workspaceId: "cascade" },
         authSessions: { userId: "cascade" },
       });`,
    );
    expect(needsSpread.status).toBe("incomplete");
    expect(needsSpread.reasons.join("\n")).toContain("authSessions.userId");
    expect(needsSpread.reasons.join("\n")).toContain("...authTables");
    // A spread written after a table can replace it, so that table is no longer certain.
    const spreadLast = analyzeProtectedTables(
      schemaSource
        .replace("...authTables,", "")
        .replace("reactions:", "...authTables, reactions:"),
      CASCADE,
    );
    expect(spreadLast.status).toBe("incomplete");
    expect(spreadLast.reasons.join("\n")).toContain("users.workspaceId");
  });

  test("rules and tables imported from a sibling file are followed", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/tables/users.ts": `
        import { defineTable } from "convex/server";
        import { v } from "convex/values";
        export const users = defineTable({ workspaceId: v.id("workspaces") });
        const reactionsTable = defineTable({ userId: v.id("users") });
        export { reactionsTable as reactions };
      `,
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        import { users, reactions } from "./tables/users";
        export default defineSchema({
          workspaces: defineTable({ name: v.string() }),
          users,
          reactions,
        });
      `,
      "convex/cascadeRules.ts": `
        const rules = { users: { workspaceId: "cascade" }, reactions: { userId: "noAction" } } as const;
        export default rules;
      `,
      "convex/cascade.ts": `
        import { defineCascade } from "@convex-dev/cascade-delete";
        import myRules from "./cascadeRules.js";
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);
      `,
    });
    const result = discoverProtectedTablesDetailed(
      path.join(root, "convex/workspaces.ts"),
      {
        cwd: root,
      },
    );
    expect(result).toEqual({
      status: "ok",
      tables: new Set(["workspaces"]),
      reasons: [],
    });
  });

  test("rules that cannot be pinned down make discovery incomplete, never quiet", () => {
    const cases: Record<string, string> = {
      // A `let` can be reassigned, so its first value proves nothing.
      myRules: `
        let myRules = { users: { workspaceId: "cascade" }, reactions: { userId: "noAction" } };
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);`,
      "syntax error": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: "cascade" },
          reactions: { userId: "noAction" }, `,
      "...extraRules": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: "noAction" },
          ...extraRules,
        });`,
      "users.workspaceId": `
        export const rules = defineCascade(components.cascadeDelete, schema, {
          users: { workspaceId: strict ? "restrict" : "noAction" },
        });`,
      "rules argument": `export const rules = defineCascade(components.cascadeDelete, schema);`,
    };
    for (const [expectedReason, cascadeSource] of Object.entries(cases)) {
      const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
      expect(analysis.status, expectedReason).toBe("incomplete");
      expect(analysis.reasons.join("\n"), expectedReason).toContain(
        expectedReason,
      );
    }
  });

  test("reads optional id validators in method form, including aliases", () => {
    for (const field of ['v.id("workspaces").optional()', "workspaceId.optional()"]) {
      const schema = 'const workspaceId = v.id("workspaces");\n' +
        SCHEMA.replace('workspaceId: v.id("workspaces")', "workspaceId: " + field);
      const result = analyzeProtectedTables(schema, CASCADE);
      expect(result.status, result.reasons.join("\n")).toBe("ok");
      expect([...result.tables]).toEqual(["workspaces"]);
    }
  });

  test("a rule on a field the schema does not define as one table's id is incomplete", () => {
    const schemaSource = `
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({
          workspaceId: v.id("workspaces"),
          either: v.union(v.id("workspaces"), v.id("users")),
          many: v.array(v.id("workspaces")),
          fileId: v.id("_storage"),
          made: makeRef("workspaces"),
        }),
      });
    `;
    for (const field of ["either", "many", "fileId", "made", "missing"]) {
      const analysis = analyzeProtectedTables(
        schemaSource,
        `export const rules = defineCascade(components.cascadeDelete, schema, {
           users: { workspaceId: "cascade", ${field}: "cascade" },
         });`,
      );
      expect(analysis.status, field).toBe("incomplete");
      expect(analysis.reasons.join("\n"), field).toContain(`users.${field}`);
      expect([...analysis.tables], field).toEqual(["workspaces"]);
    }
  });

  test("a rule whose action cannot be read makes discovery incomplete, never quiet", () => {
    const cascadeSource = `
      import { pickAction } from "./actions";
      export const rules = defineCascade(components.cascadeDelete, schema, {
        users: { workspaceId: pickAction() },
        reactions: { userId: "noAction" },
      });
    `;
    const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
    expect(analysis.status).toBe("incomplete");
    expect(analysis.reasons.join("\n")).toContain("users.workspaceId");
  });
});

/** A stand-in for Convex Auth's built `authTables` (`dist/server/implementation/types.js`). */
const AUTH_TABLES_JS = `
import { defineTable } from "convex/server";
import { v } from "convex/values";
export const authTables = {
    users: defineTable({
        name: v.optional(v.string()),
        email: v.optional(v.string()),
    }).index("email", ["email"]),
    authSessions: defineTable({
        userId: v.id("users"),
        expirationTime: v.number(),
    }).index("userId", ["userId"]),
    authAccounts: defineTable({
        userId: v.id("users"),
        provider: v.string(),
    }).index("userIdAndProvider", ["userId", "provider"]),
    authRefreshTokens: defineTable({
        sessionId: v.id("authSessions"),
        parentRefreshTokenId: v.optional(v.id("authRefreshTokens")),
    }).index("sessionId", ["sessionId"]),
    authVerificationCodes: defineTable({
        accountId: v.id("authAccounts"),
        code: v.string(),
    }).index("accountId", ["accountId"]),
    authVerifiers: defineTable({
        sessionId: v.optional(v.id("authSessions")),
    }),
    authRateLimits: defineTable({
        identifier: v.string(),
    }),
};
`;

/** The package laid out like its published build: `exports` -> `dist/server/index.js` -> re-exports. */
function createAuthPackage(
  packageJson: object,
  dir = "node_modules/@convex-dev/auth",
): Record<string, string> {
  return {
    [`${dir}/package.json`]: JSON.stringify({ name: "@convex-dev/auth", type: "module", ...packageJson }),
    [`${dir}/dist/server/index.d.ts`]: `export declare const authTables: Record<string, unknown>;\n`,
    [`${dir}/dist/server/index.js`]: `export { authTables, convexAuth } from "./implementation/index.js";\n`,
    [`${dir}/dist/server/implementation/index.js`]: `import { authTables } from "./types.js";\nexport { authTables };\nexport function convexAuth(config) { return config; }\n`,
    [`${dir}/dist/server/implementation/types.js`]: AUTH_TABLES_JS,
  };
}

const AUTH_APP = {
  "convex/convex.config.ts": `
    import { defineApp } from "convex/server";
    import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
    const app = defineApp();
    app.use(cascadeDelete);
    export default app;
  `,
  "convex/schema.ts": `
    import { authTables } from "@convex-dev/auth/server";
    import { defineSchema, defineTable } from "convex/server";
    import { v } from "convex/values";

    export default defineSchema({
      ...authTables,
      workspaces: defineTable({ ownerId: v.id("users") }).index("by_ownerId", ["ownerId"]),
      notes: defineTable({ workspaceId: v.id("workspaces") }).index("by_workspaceId", ["workspaceId"]),
    });
  `,
  "convex/cascade.ts": `
    import { defineCascade } from "@convex-dev/cascade-delete";
    import { components } from "./_generated/api";
    import schema from "./schema";

    export const rules = defineCascade(components.cascadeDelete, schema, {
      authSessions: { userId: "cascade" },
      authAccounts: { userId: "cascade" },
      authRefreshTokens: { sessionId: "cascade", parentRefreshTokenId: "noAction" },
      authVerificationCodes: { accountId: "cascade" },
      authVerifiers: { sessionId: "setNull" },
      workspaces: { ownerId: "restrict" },
      notes: { workspaceId: "cascade" },
    });
  `,
};
const AUTH_PROTECTED = ["authAccounts", "authSessions", "users", "workspaces"];
const AUTH_EXPORTS = {
  exports: {
    "./server": { types: "./dist/server/index.d.ts", import: "./dist/server/index.js" },
    "./react": { types: "./dist/react/index.d.ts", import: "./dist/react/index.js" },
  },
};

describe("following imports from packages", () => {
  test("tables spread from Convex Auth's authTables are read through the package's exports", () => {
    const root = createProject({
      "package.json": "{}",
      ...createAuthPackage(AUTH_EXPORTS),
      ...AUTH_APP,
    });
    const result = discoverProtectedTablesDetailed(path.join(root, "convex/notes.ts"), { cwd: root });
    expect(result.reasons).toEqual([]);
    expect(result.status).toBe("ok");
    expect([...result.tables].sort()).toEqual(AUTH_PROTECTED);

    const remove = (table: string) =>
      `export async function remove(ctx: any, id: any) { await ctx.db.delete("${table}", id); }\n`;
    expect(lintCode(root, "convex/notes.ts", remove("notes"))).toEqual([]);
    expect(lintCode(root, "convex/notes.ts", remove("authRefreshTokens"))).toEqual([]);
    expect(listMessageIds(lintCode(root, "convex/notes.ts", remove("users")))).toEqual([
      "no-direct-delete",
    ]);
    expect(listMessageIds(lintCode(root, "convex/notes.ts", remove("authSessions")))).toEqual([
      "no-direct-delete",
    ]);
  });

  test("other package layouts resolve the way Node resolves them", () => {
    const layouts: Record<string, Record<string, string>> = {
      "import and require conditions, nested": createAuthPackage({
        exports: {
          "./server": {
            require: { types: "./dist/server/index.d.cts", default: "./dist/server/index.cjs" },
            import: { types: "./dist/server/index.d.ts", default: "./dist/server/index.js" },
          },
        },
      }),
      "only a default condition": createAuthPackage({
        exports: { "./server": { types: "./dist/server/index.d.ts", default: "./dist/server/index.js" } },
      }),
      "a subpath pattern": createAuthPackage({ exports: { "./*": "./dist/*/index.js" } }),
      "a fallback array": createAuthPackage({
        exports: { "./server": ["./dist/server/missing.js", "./dist/server/index.js"] },
      }),
      "no exports field, so the path is the file": {
        ...createAuthPackage({}),
        "node_modules/@convex-dev/auth/server.js": `export * from "./dist/server/index.js";\n`,
      },
    };
    for (const [label, packageFiles] of Object.entries(layouts)) {
      const root = createProject({ "package.json": "{}", ...packageFiles, ...AUTH_APP });
      const result = discoverProtectedTablesDetailed(path.join(root, "convex/notes.ts"), { cwd: root });
      expect(result.reasons, label).toEqual([]);
      expect([...result.tables].sort(), label).toEqual(AUTH_PROTECTED);
    }
  });

  test("a package entry point (main, module, bare exports) and a hoisted node_modules are found", () => {
    const entry = (packageJson: object) => ({
      "node_modules/shared-tables/package.json": JSON.stringify({ name: "shared-tables", ...packageJson }),
      "node_modules/shared-tables/lib/entry.js": `export { authTables } from "./tables.js";\n`,
      "node_modules/shared-tables/lib/tables.js": AUTH_TABLES_JS,
    });
    const app = (prefix: string) =>
      Object.fromEntries(
        Object.entries(AUTH_APP).map(([file, text]) => [
          prefix + file,
          text.replace("@convex-dev/auth/server", "shared-tables"),
        ]),
      );
    for (const packageJson of [
      { main: "./lib/entry.js" },
      { module: "lib/entry.js", main: "lib/missing.cjs" },
      { exports: "./lib/entry.js" },
      { exports: { ".": { import: "./lib/entry.js" } } },
      { exports: { import: "./lib/entry.js", require: "./lib/entry.cjs" } },
    ]) {
      const label = JSON.stringify(packageJson);
      // The app is two folders below the node_modules that holds the package.
      const root = createProject({
        "package.json": "{}",
        "apps/web/package.json": "{}",
        ...entry(packageJson),
        ...app("apps/web/"),
      });
      const result = discoverProtectedTablesDetailed(path.join(root, "apps/web/convex/notes.ts"), {
        cwd: root,
      });
      expect(result.reasons, label).toEqual([]);
      expect([...result.tables].sort(), label).toEqual(AUTH_PROTECTED);
    }
  });

  test("a namespace import, and a package that node_modules only links to, are followed", () => {
    const store = createAuthPackage(AUTH_EXPORTS, "store/auth");
    const root = createProject({
      "package.json": "{}",
      ...store,
      ...AUTH_APP,
      "convex/schema.ts": AUTH_APP["convex/schema.ts"]
        .replace(`import { authTables } from`, `import * as auth from`)
        .replace(`...authTables`, `...auth.authTables`),
    });
    fs.mkdirSync(path.join(root, "node_modules/@convex-dev"), { recursive: true });
    fs.symlinkSync(path.join(root, "store/auth"), path.join(root, "node_modules/@convex-dev/auth"));
    const result = discoverProtectedTablesDetailed(path.join(root, "convex/notes.ts"), { cwd: root });
    expect(result.reasons).toEqual([]);
    expect([...result.tables].sort()).toEqual(AUTH_PROTECTED);
  });

  test("a package import that cannot be followed is incomplete and names the import", () => {
    const broken: Record<string, Record<string, string>> = {
      "the package is not installed": {},
      "the subpath is not exported": createAuthPackage({
        exports: { "./react": { import: "./dist/react/index.js" } },
      }),
      "the export points at a missing file": createAuthPackage({
        exports: { "./server": { import: "./dist/server/gone.js" } },
      }),
      "the build is CommonJS, which is not read": {
        ...createAuthPackage({ exports: { "./server": { require: "./dist/server/index.cjs" } } }),
        "node_modules/@convex-dev/auth/dist/server/index.cjs": `exports.authTables = require("./implementation/types.cjs").authTables;\n`,
      },
    };
    for (const [label, packageFiles] of Object.entries(broken)) {
      const root = createProject({ "package.json": "{}", ...packageFiles, ...AUTH_APP });
      const result = discoverProtectedTablesDetailed(path.join(root, "convex/notes.ts"), { cwd: root });
      expect(result.status, label).toBe("incomplete");
      expect(result.reasons.join("\n"), label).toContain("authSessions.userId");
      expect(result.reasons.join("\n"), label).toContain("@convex-dev/auth/server");
      // What could be read is still reported as protected.
      expect([...result.tables], label).toContain("workspaces");
    }
  });
});

describe("names are resolved by scope, and only when nothing can have changed them", () => {
  const leaveAll = `{ users: { workspaceId: "noAction" }, reactions: { userId: "noAction" } }`;
  const protectWorkspaces = `{ users: { workspaceId: "cascade" }, reactions: { userId: "noAction" } }`;

  test("a parameter or a local name that shadows a top-level const is not read as that const", () => {
    const shadowed: Record<string, string> = {
      "a parameter": `
        const rules = ${leaveAll};
        export function setup(rules) {
          return defineCascade(components.cascadeDelete, schema, rules);
        }`,
      "a destructured parameter": `
        const rules = ${leaveAll};
        export const setup = ({ rules }) => defineCascade(components.cascadeDelete, schema, rules);`,
      "a local let": `
        const rules = ${leaveAll};
        export function setup() {
          let rules = loadRules();
          return defineCascade(components.cascadeDelete, schema, rules);
        }`,
      "a local const set from a call": `
        const rules = ${leaveAll};
        export function setup() {
          const rules = loadRules();
          return defineCascade(components.cascadeDelete, schema, rules);
        }`,
      "a var hoisted from a nested block": `
        const rules = ${leaveAll};
        export function setup(strict) {
          if (strict) { var rules = loadRules(); }
          return defineCascade(components.cascadeDelete, schema, rules);
        }`,
      "a catch variable": `
        const rules = ${leaveAll};
        export function setup() {
          try { load(); } catch (rules) { return defineCascade(components.cascadeDelete, schema, rules); }
        }`,
      "a loop variable": `
        const rules = ${leaveAll};
        for (const rules of allRuleSets) defineCascade(components.cascadeDelete, schema, rules);`,
    };
    for (const [label, cascadeSource] of Object.entries(shadowed)) {
      const analysis = analyzeProtectedTables(SCHEMA, cascadeSource);
      expect(analysis.status, label).toBe("incomplete");
      expect(analysis.reasons.join("\n"), label).toContain('"rules"');
    }
  });

  test("the innermost const wins over an outer one of the same name", () => {
    const analysis = analyzeProtectedTables(
      SCHEMA,
      `
      const rules = ${leaveAll};
      const action = "noAction";
      export function setup() {
        const rules = ${protectWorkspaces};
        {
          const action = "cascade";
          return defineCascade(components.cascadeDelete, schema, { ...rules, reactions: { userId: action } });
        }
      }`,
    );
    expect(analysis.reasons).toEqual([]);
    expect([...analysis.tables].sort()).toEqual(["users", "workspaces"]);
  });

  test("an object that is written to, or handed to other code, is not read as final", () => {
    const changed: Record<string, string> = {
      "a property is assigned": `myRules.users = { workspaceId: "cascade" };`,
      "a nested property is assigned": `myRules.users.workspaceId = "cascade";`,
      "a computed property is assigned": `myRules["users"]["workspaceId"] = "cascade";`,
      "a property is deleted": `delete myRules.users;`,
      "Object.assign writes to it": `Object.assign(myRules, { users: { workspaceId: "cascade" } });`,
      "it is passed to a function": `tighten(myRules);`,
      "a part of it is passed to a function": `tighten(myRules.users);`,
      "it is changed through an alias": `const alias = myRules;\nalias.users = { workspaceId: "cascade" };`,
      "it is changed inside a function": `export function tighten() { myRules.users.workspaceId = "cascade"; }`,
      "it is changed through a copy": `const copy = { ...myRules };\ncopy.users.workspaceId = "cascade";`,
      "it is changed through a destructured part": `const { users } = myRules;\nusers.workspaceId = "cascade";`,
      "it is changed in a loop over its values": `for (const table of Object.values(myRules)) table.workspaceId = "cascade";`,
      "it is changed in a loop over its keys": `for (const table in myRules) myRules[table].workspaceId = "cascade";`,
      "it is handed to a callback": `Object.values(myRules).forEach((table) => { table.workspaceId = "cascade"; });`,
      "it is handed to a callback from a list": `[myRules].forEach((rules) => { rules.users = { workspaceId: "cascade" }; });`,
      "it is stored on something else": `globalThis.rules = myRules;`,
      "it is defined a property on": `Object.defineProperty(myRules, "users", { value: { workspaceId: "cascade" } });`,
    };
    for (const [label, statement] of Object.entries(changed)) {
      const analysis = analyzeProtectedTables(
        SCHEMA,
        `
        const myRules = ${leaveAll};
        ${statement}
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);`,
      );
      expect(analysis.status, label).toBe("incomplete");
      expect(analysis.reasons.join("\n"), label).toContain('"myRules"');
    }

    // The same for the schema's tables.
    const schemaSource = `
      const tables = {
        workspaces: defineTable({ name: v.string() }),
        teams: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: v.id("teams") }),
        reactions: defineTable({ userId: v.id("users") }),
      };
      tables.users = defineTable({ workspaceId: v.id("workspaces") });
      export default defineSchema(tables);
    `;
    const analysis = analyzeProtectedTables(schemaSource, CASCADE);
    expect(analysis.status).toBe("incomplete");
    expect(analysis.reasons.join("\n")).toContain('"tables"');
  });

  test("an imported object that its own file writes to is not read as final", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/ruleSet.ts": `
        export const myRules = ${leaveAll};
        myRules.users = { workspaceId: "cascade" };
      `,
      "convex/cascade.ts": `
        import { myRules } from "./ruleSet";
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);
      `,
    });
    const result = discoverProtectedTablesDetailed(path.join(root, "convex/a.ts"), { cwd: root });
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('"myRules"');
    expect(result.reasons.join("\n")).toContain("convex/ruleSet.ts:3");
  });

  test("an imported object that the importing file writes to is not read as final", () => {
    const files = (statement: string) => ({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/ruleSet.ts": `export const myRules = ${leaveAll};\nexport const action = "noAction";\n`,
      "convex/cascade.ts": `
        import { myRules, action } from "./ruleSet";
        ${statement}
        export const rules = defineCascade(components.cascadeDelete, schema, {
          ...myRules,
          reactions: { userId: action },
        });
      `,
    });
    const changed = createProject(files(`myRules.users = { workspaceId: "cascade" };`));
    const result = discoverProtectedTablesDetailed(path.join(changed, "convex/a.ts"), {
      cwd: changed,
    });
    expect(result.status).toBe("incomplete");
    expect(result.reasons.join("\n")).toContain('"myRules" is written to at convex/cascade.ts:3');

    // Only reading it, and handing a string to other code, changes nothing.
    const untouched = createProject(files(`console.log(myRules.users); track(action);`));
    expect(
      discoverProtectedTablesDetailed(path.join(untouched, "convex/a.ts"), { cwd: untouched }),
    ).toEqual({ status: "ok", tables: new Set(), reasons: [] });
  });

  test("everyday ways of sharing fields and rules across a project stay readable", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        import { partial, typedV } from "convex-helpers/validators";
        import { mutation } from "./_generated/server";

        export const userFields = { workspaceId: v.id("workspaces"), name: v.string() };
        export const userPatch = partial(userFields);
        export const createUser = mutation({ args: userFields, handler: async () => null });
        const schema = defineSchema({
          workspaces: defineTable({ name: v.string() }),
          users: defineTable(userFields).index("by_workspaceId", ["workspaceId"]),
          reactions: defineTable({ userId: v.id("users") }),
        });
        export const vv = typedV(schema);
        export default schema;
      `,
      "convex/cascade.ts": `
        import { defineCascade } from "@convex-dev/cascade-delete";
        import { components } from "./_generated/api";
        import schema from "./schema";

        const rules = {
          users: { workspaceId: "cascade" },
          reactions: { userId: "noAction" },
        } satisfies Record<string, Record<string, string>>;
        export type Rules = typeof rules;
        export const cascade = defineCascade(components.cascadeDelete, schema, rules);
        export function listRuledTables() {
          return Object.keys(rules);
        }
      `,
    });
    expect(
      discoverProtectedTablesDetailed(path.join(root, "convex/a.ts"), { cwd: root }),
    ).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });
  });

  test("reading, spreading, freezing and passing to Convex builders leaves an object readable", () => {
    const schemaSource = `
      import { defineSchema, defineTable } from "convex/server";
      import { v as values } from "convex/values";
      const userRef = values.id("users");
      const userFields = { workspaceId: values.id("workspaces") };
      export const vUser = values.object(userFields);
      const users = defineTable(userFields);
      const tables = {
        workspaces: defineTable({ name: values.string() }),
        users: users.index("by_workspaceId", ["workspaceId"]),
        reactions: defineTable({ userId: values.optional(userRef) }),
      };
      console.log(Object.keys(tables), JSON.stringify(userFields));
      export const tableNames = Object.keys(tables);
      export const tableCount = Object.values(tables).length;
      for (const name of Object.keys(tables)) console.log(name);
      export default defineSchema(tables);
    `;
    const cascadeSource = `
      const base = Object.freeze(${protectWorkspaces});
      const myRules = { ...base };
      export const usersRules = myRules.users;
      if (myRules.users.workspaceId === "cascade") console.log("strict", myRules);
      export const rules = defineCascade(components.cascadeDelete, schema, myRules);
      export const again = defineCascade(components.cascadeDelete, schema, myRules);
      export default myRules;
    `;
    const analysis = analyzeProtectedTables(schemaSource, cascadeSource);
    expect(analysis).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });
  });
});

describe("syntax errors", () => {
  test("a broken file is never read as fine, even if the parser stops listing its errors", () => {
    const loaded = analyze.loadTypeScript();
    if (!("compiler" in loaded)) throw new Error(loaded.problem);
    const broken = `export const rules = defineCascade(components.cascadeDelete, schema, { users: { workspaceId: "noAction" }, `;
    expect(analyze.parseSourceModule(loaded.compiler, broken, "cascade.ts", null).syntaxError).not.toBeNull();

    // A compiler whose source files do not carry `parseDiagnostics` (an internal field).
    const withoutDiagnostics: typeof loaded.compiler = Object.create(loaded.compiler, {
      createSourceFile: {
        value: (...args: Parameters<typeof loaded.compiler.createSourceFile>) => {
          const sourceFile = loaded.compiler.createSourceFile(...args);
          delete (sourceFile as any).parseDiagnostics;
          return sourceFile;
        },
      },
    });
    expect(analyze.parseSourceModule(withoutDiagnostics, broken, "cascade.ts", null).syntaxError).not.toBeNull();
    expect(analyze.parseSourceModule(withoutDiagnostics, CASCADE, "cascade.ts", null).syntaxError).toBeNull();
    expect(analyze.parseSourceModule(withoutDiagnostics, SCHEMA, "schema.js", null).syntaxError).toBeNull();
  });
});


/** A published component: `<name>/convex.config` -> `dist/component/convex.config.js`. */
function createComponentPackage(name: string, componentName: string): Record<string, string> {
  const dir = `node_modules/${name}`;
  const entry = { default: "./dist/component/convex.config.js" };
  return {
    [`${dir}/package.json`]: JSON.stringify({
      name,
      type: "module",
      exports: { "./convex.config": entry, "./convex.config.js": entry },
    }),
    [`${dir}/dist/component/convex.config.js`]: `import { defineComponent } from "convex/server";\nconst component = defineComponent("${componentName}");\nexport default component;\n`,
  };
}

const ONE_ARGUMENT_DELETE = `
export async function remove(ctx: any, id: any) {
  await ctx.db.delete(id);
}
`;

describe("deciding that a project does not install the component", () => {
  const createApp = (config: string, extra: Record<string, string> = {}) =>
    createProject({
      "package.json": "{}",
      ...createComponentPackage("@convex-dev/workpool", "workpool"),
      ...createComponentPackage("@convex-dev/cascade-delete", "cascadeDelete"),
      "convex/convex.config.ts": `import { defineApp } from "convex/server";\n${config}\n`,
      "convex/schema.ts": SCHEMA,
      "convex/posts.ts": `export const a = 1;\n`,
      ...extra,
    });
  const lintApp = (root: string) => listMessageIds(lintCode(root, "convex/posts.ts", LEAF_DELETE));

  test("a convex.config.ts whose installs are all read, and none is this package, has no rules", () => {
    const withoutIt: Record<string, [string, Record<string, string>?]> = {
      "no component at all": [`export default defineApp();`],
      "another package": [
        `import workpool from "@convex-dev/workpool/convex.config";
         const app = defineApp();
         app.use(workpool);
         export default app;`,
      ],
      "another package, twice and with options": [
        `import workpool from "@convex-dev/workpool/convex.config.js";
         const app = defineApp();
         app.use(workpool, { name: "emails" });
         if (process.env.SMS) app.use(workpool, { name: "sms" });
         export default app;`,
      ],
      "a default export checked with satisfies": [
        `import workpool from "@convex-dev/workpool/convex.config";
         const app = defineApp();
         app.use(workpool);
         export default app satisfies AppDefinition;`,
      ],
      "a default export in parentheses": [
        `import workpool from "@convex-dev/workpool/convex.config";
         const app = defineApp();
         app.use(workpool);
         export default (app);`,
      ],
      "a default export with a cast": [
        `import workpool from "@convex-dev/workpool/convex.config";
         const app = defineApp();
         app.use(workpool);
         export default (app as AppDefinition)!;`,
      ],
      "a local component": [
        `import counters from "./counters/convex.config";
         const app = defineApp();
         app.use(counters);
         export default app;`,
        {
          "convex/counters/convex.config.ts": `import { defineComponent } from "convex/server";\nexport default defineComponent("counters");\n`,
        },
      ],
    };
    for (const [label, [config, extra]] of Object.entries(withoutIt)) {
      expect(lintApp(createApp(config, extra)), label).toEqual([]);
    }
  });

  test("a convex.config.ts that could install it in a way the rule cannot read fails closed", () => {
    const unreadable: Record<string, [string, Record<string, string>?]> = {
      "the app is handed to a helper": [
        `import { setup } from "./components";
         const app = defineApp();
         setup(app);
         export default app;`,
        {
          "convex/components.ts": `import cascadeDelete from "@convex-dev/cascade-delete/convex.config";\nexport function setup(app: any) { app.use(cascadeDelete); }\n`,
        },
      ],
      "the app goes by a second name": [
        `import installed from "@/vendor/installed";
         const app = defineApp();
         const same = app;
         same.use(installed);
         export default app;`,
      ],
      "the app is cast where it is handed on": [
        `import { setup } from "./components";
         const app = defineApp();
         setup(app as any);
         export default app as any;`,
      ],
      "the method is picked by a string": [
        `import installed from "@/vendor/installed";
         const app = defineApp();
         app["use"](installed);
         export default app;`,
      ],
      "the app is not a const": [
        `import workpool from "@convex-dev/workpool/convex.config";
         let app = defineApp();
         app.use(workpool);
         export default app;`,
      ],
      "the component is spread in": [
        `import workpool from "@convex-dev/workpool/convex.config";
         const app = defineApp();
         app.use(...[workpool]);
         export default app;`,
      ],
      "the component is built by a call": [
        `import { pick } from "./components";
         const app = defineApp();
         app.use(pick());
         export default app;`,
      ],
      "the import is a tsconfig path alias": [
        `import installed from "@/vendor/installed/convex.config";
         const app = defineApp();
         app.use(installed);
         export default app;`,
      ],
      "the package is not installed": [
        `import mystery from "@acme/mystery/convex.config";
         const app = defineApp();
         app.use(mystery);
         export default app;`,
      ],
      "a local file re-exports this package's component": [
        `import installed from "./vendor";
         const app = defineApp();
         app.use(installed);
         export default app;`,
        {
          "convex/vendor.ts": `import installed from "@convex-dev/cascade-delete/convex.config";\nexport default installed;\n`,
        },
      ],
      "another package re-exports this package's component": [
        `import kit from "@acme/kit/convex.config";
         const app = defineApp();
         app.use(kit);
         export default app;`,
        {
          ...createComponentPackage("@acme/kit", "unused"),
          "node_modules/@acme/kit/dist/component/convex.config.js": `export { default } from "@convex-dev/cascade-delete/convex.config";\n`,
        },
      ],
      "a copy of the component kept in the project": [
        `import installed from "./vendored/convex.config";
         const app = defineApp();
         app.use(installed);
         export default app;`,
        {
          "convex/vendored/convex.config.ts": `import { defineComponent } from "convex/server";\nexport default defineComponent("cascadeDelete");\n`,
        },
      ],
      "defineApp is the project's own function": [
        `import { defineApp as defineWithComponents } from "./wrapped";
         export default defineWithComponents();`,
        {
          "convex/wrapped.ts": `import { defineApp as define } from "convex/server";\nimport cascadeDelete from "@convex-dev/cascade-delete/convex.config";\nexport function defineApp() { const app = define(); app.use(cascadeDelete); return app; }\n`,
        },
      ],
      "defineApp is a local function": [
        `function build() { return defineApp(); }
         const defineComponent = build;
         const app = defineComponent();
         export default app;`,
      ],
      "there is no default export": [
        `import workpool from "@convex-dev/workpool/convex.config";
         export const app = defineApp();
         app.use(workpool);`,
      ],
    };
    for (const [label, [config, extra]] of Object.entries(unreadable)) {
      expect(lintApp(createApp(config, extra)), label).toEqual(["discovery-incomplete"]);
    }
  });
});

describe("a functions directory with no convex.config.ts", () => {
  test("cannot install the component, so its deletes pass without { tables: [] }", () => {
    const conventional = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/users.ts": `export const a = 1;\n`,
    });
    for (const code of [LEAF_DELETE, PROTECTED_DELETE, ONE_ARGUMENT_DELETE]) {
      expect(lintCode(conventional, "convex/workspaces.ts", code)).toEqual([]);
      expect(lintCode(conventional, "convex/admin/wipe.ts", code)).toEqual([]);
    }

    // No schema, but generated code: convex.json names the folder.
    const generated = createProject({
      "package.json": "{}",
      "convex.json": JSON.stringify({ functions: "backend" }),
      "backend/_generated/server.js": `export const mutation = () => {};\n`,
      "backend/users.ts": `export const a = 1;\n`,
    });
    expect(lintCode(generated, "backend/users.ts", ONE_ARGUMENT_DELETE)).toEqual([]);
  });

  test("is found by its generated code alone, next to a package.json", () => {
    // A second app with no schema.ts and no convex.config.ts, both optional in Convex.
    const simple = {
      "apps/simple/package.json": "{}",
      "apps/simple/convex/_generated/server.js": `export const mutation = () => {};\n`,
      "apps/simple/convex/tasks.ts": `export const a = 1;\n`,
    };
    const alone = createProject({ "package.json": "{}", ...simple });
    for (const code of [LEAF_DELETE, PROTECTED_DELETE, ONE_ARGUMENT_DELETE]) {
      expect(lintCode(alone, "apps/simple/convex/tasks.ts", code)).toEqual([]);
    }

    // It is not judged by the rules of the app at the repository root.
    const besideRoot = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      ...simple,
    });
    expect(lintCode(besideRoot, "apps/simple/convex/tasks.ts", PROTECTED_DELETE)).toEqual([]);
    expectRuleWorks(besideRoot, "convex/workspaces.ts");

    // A convex/ folder with neither generated code nor a schema marks nothing.
    const bare = createProject({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/package.json": "{}",
      "repo/convex/tasks.ts": `export const a = 1;\n`,
    });
    expect(
      listMessageIds(lintCode(path.join(bare, "repo"), "convex/tasks.ts", LEAF_DELETE)),
    ).toEqual(["discovery-incomplete"]);
  });

  test("is still checked when it has rules, or when options point the rule at some", () => {
    // A defineCascade(...) call is read as always.
    const withRules = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/lib/cascade.ts": CASCADE.replace("./schema", "../schema"),
    });
    expectRuleWorks(withRules, "convex/workspaces.ts");

    // defineCascade that is named but never called in a way the rule can read.
    const wrapped = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": `
        import * as lib from "@convex-dev/cascade-delete";
        const define = lib["defineCascade"];
        export const rules = define(components.cascadeDelete, schema, { users: { workspaceId: "cascade" } });
      `,
    });
    expect(listMessageIds(lintCode(wrapped, "convex/workspaces.ts", LEAF_DELETE))).toEqual([
      "discovery-incomplete",
    ]);

    // An unreadable file may hold the call.
    const broken = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": `export const rules = defineCascade(components.cascadeDelete, schema, {;\n`,
    });
    expect(listMessageIds(lintCode(broken, "convex/workspaces.ts", LEAF_DELETE))).toEqual([
      "discovery-incomplete",
    ]);

    // schemaFile or cascadeFile says the project has rules to find.
    const configured = createProject({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/users.ts": `export const a = 1;\n`,
      "shared/cascade.ts": CASCADE,
    });
    expect(
      listMessageIds(
        lintCode(configured, "convex/workspaces.ts", LEAF_DELETE, {
          schemaFile: "convex/schema.ts",
        }),
      ),
    ).toEqual(["discovery-incomplete"]);
    expectRuleWorks(configured, "convex/workspaces.ts", { cascadeFile: "shared/cascade.ts" });
  });

  test("is not taken for one when a schema.ts is all that marks the folder", () => {
    // Shared helpers with a file called schema.ts, in a repository whose Convex
    // app (which may well have rules) is somewhere the search does not reach.
    const files = {
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/packages/helpers/src/schema.ts": `export const shape = {};\n`,
      "repo/packages/helpers/src/remove.ts": `export const a = 1;\n`,
    };
    const guessed = createProject(files);
    expect(
      listMessageIds(
        lintCode(path.join(guessed, "repo"), "packages/helpers/src/remove.ts", LEAF_DELETE),
      ),
    ).toEqual(["discovery-incomplete"]);

    // Generated code next to it does mark a functions directory.
    const real = createProject({
      ...files,
      "repo/packages/helpers/src/_generated/server.js": `export const mutation = () => {};\n`,
    });
    expect(
      lintCode(path.join(real, "repo"), "packages/helpers/src/remove.ts", LEAF_DELETE),
    ).toEqual([]);

    // A folder that is no functions directory at all is reported as before.
    const none = createProject({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/package.json": "{}",
      "repo/src/remove.ts": `export const a = 1;\n`,
    });
    expect(
      listMessageIds(lintCode(path.join(none, "repo"), "src/remove.ts", LEAF_DELETE)),
    ).toEqual(["discovery-incomplete"]);
  });
});

describe("options and components", () => {
  const WIDGETS = {
    "package.json": "{}",
    "convex/convex.config.ts": `
      import { defineApp } from "convex/server";
      import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
      import widgets from "./widgets/convex.config";
      const app = defineApp();
      app.use(cascadeDelete);
      app.use(widgets);
      export default app;
    `,
    "convex/schema.ts": SCHEMA,
    "convex/cascade.ts": CASCADE,
    "convex/widgets/convex.config.ts": `
      import { defineComponent } from "convex/server";
      import cascadeDelete from "@convex-dev/cascade-delete/convex.config";
      const component = defineComponent("widgets");
      component.use(cascadeDelete);
      export default component;
    `,
    // The component keeps its schema in a subfolder, where it is not found unaided.
    "convex/widgets/db/schema.ts": `
      export default defineSchema({
        widgets: defineTable({ name: v.string() }),
        parts: defineTable({ widgetId: v.id("widgets") }),
      });
    `,
    "convex/widgets/cascade.ts": `
      export const rules = defineCascade(components.cascadeDelete, schema, {
        parts: { widgetId: "cascade" },
      });
    `,
  };
  const deleteFrom = (table: string) =>
    `export async function remove(ctx: any, id: any) {\n  await ctx.db.delete("${table}", id);\n}\n`;

  test("in a component inside the app, the message names a way out that works there", () => {
    const root = createProject(WIDGETS);
    for (const options of [
      undefined,
      { tables: [] },
      { tables: ["workspaces"] },
      { schemaFile: "convex/schema.ts" },
    ]) {
      const label = JSON.stringify(options);
      const messages = lintCode(root, "convex/widgets/parts.ts", deleteFrom("parts"), options);
      expect(listMessageIds(messages), label).toEqual(["discovery-incomplete"]);
      // The app's options are not used here, so the message must not offer them.
      expect(messages[0].message, label).not.toContain("tables: []");
      expect(messages[0].message, label).toContain("convex/widgets");
      expect(messages[0].message, label).toContain('"off"');
      expect(messages[0].message, label).toContain("schemaFile");
      expect(messages[0].message, label).toContain('"tables" on its own cannot');
    }
    // The app's own files keep the usual advice.
    fs.rmSync(path.join(root, "convex/cascade.ts"));
    vi.useFakeTimers({ now: Date.now() + 5_000 });
    const inApp = lintCode(root, "convex/workspaces.ts", LEAF_DELETE);
    expect(listMessageIds(inApp)).toEqual(["discovery-incomplete"]);
    expect(inApp[0].message).toContain("tables: []");
  });

  test("options that point into a component describe that component", () => {
    const root = createProject(WIDGETS);
    for (const options of [
      { schemaFile: "convex/widgets/db/schema.ts", cascadeFile: "convex/widgets/cascade.ts" },
      { tables: ["widgets"], schemaFile: "convex/widgets/db/schema.ts" },
    ]) {
      const label = JSON.stringify(options);
      const lint = (table: string) =>
        listMessageIds(lintCode(root, "convex/widgets/parts.ts", deleteFrom(table), options));
      expect(lint("widgets"), label).toEqual(["no-direct-delete"]);
      expect(lint("parts"), label).toEqual([]);
      // "workspaces" is the app's table, and means nothing in the component.
      expect(lint("workspaces"), label).toEqual([]);
    }
  });

  test("with only cascadeFile set, outside the functions directory, the schema is found from the linted file", () => {
    const monorepo = createProject({
      "package.json": "{}",
      "apps/web/package.json": "{}",
      "apps/web/convex/schema.ts": SCHEMA,
      "packages/shared/cascade.ts": CASCADE,
    });
    expectRuleWorks(monorepo, "apps/web/convex/workspaces.ts", {
      cascadeFile: "packages/shared/cascade.ts",
    });

    const custom = createProject({
      "backend/convex.config.ts": `export default defineApp();\n`,
      "backend/schema.ts": SCHEMA,
      "shared/cascade.ts": CASCADE,
    });
    expectRuleWorks(custom, "backend/workspaces.ts", { cascadeFile: "shared/cascade.ts" });

    // A file that happens to be called schema.ts beside the rules file is not the app's schema.
    const lookalike = createProject({
      "package.json": "{}",
      "apps/web/convex/convex.config.ts": AUTH_APP["convex/convex.config.ts"],
      "apps/web/convex/schema.ts": SCHEMA,
      "packages/shared/schema.ts": `export const userShape = { name: "string" };\n`,
      "packages/shared/cascade.ts": CASCADE,
    });
    expectRuleWorks(lookalike, "apps/web/convex/workspaces.ts", {
      cascadeFile: "packages/shared/cascade.ts",
    });
    // With no functions directory above the linted file, the one guessed from the rules file is used.
    const guessedOnly = createProject({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/backend/schema.ts": SCHEMA,
      "repo/backend/lib/cascade.ts": CASCADE,
      "repo/src/remove.ts": `export const a = 1;\n`,
    });
    expectRuleWorks(path.join(guessedOnly, "repo"), "src/remove.ts", {
      cascadeFile: "backend/lib/cascade.ts",
    });

    // Nothing above either file: the message names both places it looked from.
    const nowhere = createProject({
      "repo/.git/HEAD": "ref: refs/heads/main\n",
      "repo/shared/cascade.ts": CASCADE,
      "repo/src/remove.ts": `export const a = 1;\n`,
    });
    const messages = lintCode(path.join(nowhere, "repo"), "src/remove.ts", LEAF_DELETE, {
      cascadeFile: "shared/cascade.ts",
    });
    expect(listMessageIds(messages)).toEqual(["discovery-incomplete"]);
    expect(messages[0].message).toContain("shared/cascade.ts");
    expect(messages[0].message).toContain("src/remove.ts");
  });
});

describe("schemas the runtime accepts", () => {
  const withEvents = (events: string, before = "") => `
    import { defineSchema, defineTable } from "convex/server";
    import { v } from "convex/values";
    ${before}
    export default defineSchema({
      workspaces: defineTable({ name: v.string() }),
      users: defineTable({ workspaceId: v.id("workspaces") }),
      events: ${events},
    });
  `;
  const rulesFor = (events: string) => `
    export const rules = defineCascade(components.cascadeDelete, schema, {
      users: { workspaceId: "noAction" },
      events: ${events},
    });
  `;

  test("a table defined as a union of objects has the fields of every member", () => {
    const union = withEvents(`defineTable(
      v.union(
        v.object({ kind: v.literal("joined"), userId: v.id("users") }),
        v.object({ kind: v.literal("left"), userId: v.id("users"), workspaceId: v.id("workspaces") }),
      ),
    ).index("by_userId", ["userId"])`);
    expect(
      analyzeProtectedTables(union, rulesFor(`{ userId: "cascade", workspaceId: "noAction" }`)),
    ).toEqual({ status: "ok", tables: new Set(["users"]), reasons: [] });
    // A field that only one member has.
    expect(
      analyzeProtectedTables(union, rulesFor(`{ userId: "noAction", workspaceId: "cascade" }`)),
    ).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });

    // Members held in consts, a union inside the union, and a nullable id in one member.
    const nested = withEvents(
      `defineTable(v.union(joined, v.union(left, v.object({ kind: v.literal("gone"), userId: v.null() }))))`,
      `const joined = v.object({ kind: v.literal("joined"), userId: v.id("users") });
       const left = v.object({ kind: v.literal("left"), userId: v.union(v.id("users"), v.null()) });`,
    );
    expect(analyzeProtectedTables(nested, rulesFor(`{ userId: "setNull" }`))).toEqual({
      status: "ok",
      tables: new Set(["users"]),
      reasons: [],
    });
  });

  test("a union table's field that differs between members is read as the runtime reads it", () => {
    // Two tables' ids across the members: not one table's id, as in resolvePlan.
    const twoTables = withEvents(`defineTable(
      v.union(
        v.object({ ownerId: v.id("users") }),
        v.object({ ownerId: v.id("workspaces") }),
      ),
    )`);
    const mixed = analyzeProtectedTables(twoTables, rulesFor(`{ ownerId: "cascade" }`));
    expect(mixed.status).toBe("incomplete");
    expect(mixed.reasons.join("\n")).toContain("not a v.id(...) of exactly one table");

    // A member that cannot be read leaves the field unknown, never quietly skipped.
    const opaque = withEvents(`defineTable(v.union(v.object({ ownerId: v.id("users") }), makeMember()))`);
    const unread = analyzeProtectedTables(opaque, rulesFor(`{ ownerId: "cascade" }`));
    expect(unread.status).toBe("incomplete");
    expect(unread.reasons.join("\n")).toContain('table "events"');
    // A table nobody has a rule on is not read at all.
    expect(analyzeProtectedTables(opaque, rulesFor(`{}`)).status).toBe("ok");
  });

  test("nullable(...) from convex-helpers/validators is read as an id or null", () => {
    const schema = (imports: string, field: string) =>
      withEvents(`defineTable({ userId: ${field} })`, imports);
    const rules = rulesFor(`{ userId: "setNull" }`);
    const readable: Record<string, [string, string]> = {
      "the helper": [`import { nullable } from "convex-helpers/validators";`, `nullable(v.id("users"))`],
      "the helper under another name": [
        `import { nullable as orNull } from "convex-helpers/validators";`,
        `orNull(v.id("users"))`,
      ],
      "the helper around optional": [
        `import { nullable } from "convex-helpers/validators";`,
        `v.optional(nullable(v.id("users")))`,
      ],
      "the helper from the namespace": [
        `import * as helpers from "convex-helpers/validators";`,
        `helpers.nullable(v.id("users"))`,
      ],
    };
    for (const [label, [imports, field]] of Object.entries(readable)) {
      expect(analyzeProtectedTables(schema(imports, field), rules), label).toEqual({
        status: "ok",
        tables: new Set(["users"]),
        reasons: [],
      });
    }

    // A function that only shares the name is not the helper.
    const lookalikes: Record<string, [string, string]> = {
      "a local function": [`const nullable = (validator: any) => validator;`, `nullable(v.id("users"))`],
      "an import from somewhere else": [`import { nullable } from "./validators";`, `nullable(v.id("users"))`],
      "another helper of the package": [
        `import { literals } from "convex-helpers/validators";`,
        `literals(v.id("users"))`,
      ],
      "no import at all": [``, `nullable(v.id("users"))`],
    };
    for (const [label, [imports, field]] of Object.entries(lookalikes)) {
      const analysis = analyzeProtectedTables(schema(imports, field), rules);
      expect(analysis.status, label).toBe("incomplete");
      expect(analysis.reasons.join("\n"), label).toContain("events.userId");
    }
  });
});

describe("rules changed where the reader used not to look", () => {
  const leaveAll = `{ users: { workspaceId: "noAction" }, reactions: { userId: "noAction" } }`;

  test("a copy made with Object.assign shares the inner objects, so a write through it counts", () => {
    const changed: Record<string, string> = {
      "a nested property of the copy is assigned": `const copy = Object.assign({}, myRules);\ncopy.users.workspaceId = "cascade";`,
      "the copy is made from several objects": `const copy = Object.assign({}, {}, myRules);\ncopy.users.workspaceId = "cascade";`,
      "the copy is handed to other code": `tighten(Object.assign({}, myRules));`,
      "it is copied onto an object that exists already": `Object.assign(shared, myRules);`,
    };
    for (const [label, statement] of Object.entries(changed)) {
      const analysis = analyzeProtectedTables(
        SCHEMA,
        `
        const myRules = ${leaveAll};
        ${statement}
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);`,
      );
      expect(analysis.status, label).toBe("incomplete");
      expect(analysis.reasons.join("\n"), label).toContain('"myRules"');
    }

    // A copy that is only read changes nothing.
    expect(
      analyzeProtectedTables(
        SCHEMA,
        `
        const myRules = ${leaveAll};
        const copy = Object.assign({}, myRules);
        console.log(copy.users.workspaceId);
        export const rules = defineCascade(components.cascadeDelete, schema, myRules);`,
      ),
    ).toEqual({ status: "ok", tables: new Set(), reasons: [] });
  });

  test("an object reached through a namespace import that the importing file writes to is not read as final", () => {
    const files = (statement: string) => ({
      "package.json": "{}",
      "convex/schema.ts": SCHEMA,
      "convex/ruleSet.ts": `export const myRules = ${leaveAll};\n`,
      "convex/cascade.ts": `
        import * as R from "./ruleSet";
        ${statement}
        export const rules = defineCascade(components.cascadeDelete, schema, R.myRules);
      `,
    });
    for (const statement of [
      `R.myRules.users.workspaceId = "cascade";`,
      `R["myRules"].users = { workspaceId: "cascade" };`,
      `tighten(R);`,
      `const { myRules: mine } = R; mine.users.workspaceId = "cascade";`,
    ]) {
      const changed = createProject(files(statement));
      const result = discoverProtectedTablesDetailed(path.join(changed, "convex/a.ts"), {
        cwd: changed,
      });
      expect(result.status, statement).toBe("incomplete");
      expect(result.reasons.join("\n"), statement).toContain('"R" is');
      expect(result.reasons.join("\n"), statement).toContain("convex/cascade.ts:3");
    }

    const untouched = createProject(files(`console.log(R.myRules.users);`));
    expect(
      discoverProtectedTablesDetailed(path.join(untouched, "convex/a.ts"), { cwd: untouched }),
    ).toEqual({ status: "ok", tables: new Set(), reasons: [] });
  });

  test("a type-only export in a barrel file does not hide the value of the same name", () => {
    const root = createProject({
      "package.json": "{}",
      "convex/tables/index.ts": `
        export type { sharedTables } from "./types";
        export { type Shape, type sharedRules } from "./types";
        export * from "./shared";
      `,
      "convex/tables/types.ts": `
        export type sharedTables = Record<string, unknown>;
        export type sharedRules = Record<string, unknown>;
        export type Shape = unknown;
      `,
      "convex/tables/shared.ts": `
        import { defineTable } from "convex/server";
        import { v } from "convex/values";
        export const sharedTables = {
          users: defineTable({ workspaceId: v.id("workspaces") }),
        };
        export const sharedRules = { users: { workspaceId: "cascade" } };
      `,
      "convex/schema.ts": `
        import { defineSchema, defineTable } from "convex/server";
        import { v } from "convex/values";
        import { sharedTables } from "./tables";
        export default defineSchema({
          workspaces: defineTable({ name: v.string() }),
          ...sharedTables,
        });
      `,
      "convex/cascade.ts": `
        import { sharedRules } from "./tables";
        export const rules = defineCascade(components.cascadeDelete, schema, sharedRules);
      `,
    });
    expect(
      discoverProtectedTablesDetailed(path.join(root, "convex/a.ts"), { cwd: root }),
    ).toEqual({ status: "ok", tables: new Set(["workspaces"]), reasons: [] });
  });
});

describe("folders that cannot be read", () => {
  test.skipIf(process.getuid?.() === 0)(
    "a subfolder without permission is named, and the tables already found are kept",
    () => {
      const root = createProject({
        "package.json": "{}",
        "convex/schema.ts": SCHEMA,
        "convex/locked/more.ts": `export const a = 1;\n`,
        "convex/rules.ts": CASCADE,
      });
      fs.chmodSync(path.join(root, "convex/locked"), 0o000);
      try {
        const result = discoverProtectedTablesDetailed(path.join(root, "convex/workspaces.ts"), {
          cwd: root,
        });
        expect(result.status).toBe("incomplete");
        expect([...result.tables]).toEqual(["workspaces"]);
        expect(result.reasons).toHaveLength(1);
        expect(result.reasons[0]).toContain("convex/locked");
        expect(result.reasons[0]).toContain("EACCES");
      } finally {
        fs.chmodSync(path.join(root, "convex/locked"), 0o755);
      }
    },
  );
});
