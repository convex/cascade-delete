// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import cascadePlugin, {
  analyzeProtectedTables,
  discoverProtectedTablesDetailed,
} from "./index.js";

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
    const root = createProject({
      "convex/schema.ts": SCHEMA,
      "convex/cascade.ts": CASCADE,
      "convex/billing/schema.ts": `export const a = 1;\n`,
      "convex/billing/eu/schema.ts": `export const b = 2;\n`,
    });
    expectRuleWorks(root, "convex/billing/eu/invoices.ts");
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
    } finally {
      vi.doUnmock("node:module");
      vi.resetModules();
    }
  });

  test("fails closed when no defineCascade call exists, and `tables: []` opts out", () => {
    const root = createProject({
      "package.json": "{}",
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
