// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, vi } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import cascadePlugin, {
  analyzeProtectedTables,
  computeProtectedTables,
  discoverProtectedTables,
} from "./index.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../..");
const EXAMPLE_CONVEX = path.join(REPO_ROOT, "example/convex");

describe("discoverProtectedTables", () => {
  test("computes protected parent tables from schema and defineCascade source", () => {
    const schemaSource = `
      import { defineSchema, defineTable } from "convex/server";
      import { v } from "convex/values";
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        users: defineTable({ workspaceId: v.id("workspaces") }),
        messages: defineTable({
          authorId: v.optional(v.id("users")),
          fileId: v.id("_storage"),
          tagIds: v.array(v.id("tags")),
        }),
        auditLogs: defineTable({
          // commented out: v.id("workspaces")
          actorId: v.id("users"),
        }),
        tags: defineTable({ name: v.string() }),
        orphanTarget: defineTable({ name: v.string() }),
        auditOnly: defineTable({ targetId: v.id("orphanTarget") }),
      });
    `;
    const cascadeSource = `
      const rules = defineCascade(components.cascade, schema, {
        users: { workspaceId: "cascade" },
        messages: { authorId: "setNull" },
        auditLogs: { actorId: "noAction" },
        auditOnly: { targetId: { action: "noAction" } },
      });
    `;
    const analysis = analyzeProtectedTables(schemaSource, cascadeSource);
    expect(analysis.status).toBe("ok");
    expect(analysis.reasons).toEqual([]);
    expect([...analysis.tables].sort()).toEqual(["users", "workspaces"]);
  });

  test("handles variable tables, shorthand schema props, rules variables, and satisfies/as assertions", () => {
    // 1. Table defined in a local variable and passed by shorthand
    const schemaWithVar = `
      const channels = defineTable({ workspaceId: v.id("workspaces") }).index("by_ws", ["workspaceId"]);
      const messagesTable = defineTable(v.object({ channelId: v.id("channels") }));
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        channels,
        messages: messagesTable,
      });
    `;
    // 2. Rules held in a typed variable with satisfies
    const cascadeWithVar = `
      const r: CascadeRules<DataModel> = {
        channels: { workspaceId: "cascade" },
        messages: { channelId: "cascade" as const },
      } satisfies Record<string, unknown>;
      export const rules = defineCascade(components.cascade, schema, r);
    `;
    const a1 = analyzeProtectedTables(schemaWithVar, cascadeWithVar);
    expect(a1.status).toBe("ok");
    expect([...a1.tables].sort()).toEqual(["channels", "workspaces"]);

    // 3. Inline rules object with `satisfies Foo`
    const cascadeWithSatisfies = `
      export const rules = defineCascade(components.cascade, schema, {
        channels: { workspaceId: "cascade" },
        messages: { channelId: "noAction" },
      } satisfies Foo);
    `;
    const a2 = analyzeProtectedTables(schemaWithVar, cascadeWithSatisfies);
    expect(a2.status).toBe("ok");
    expect([...a2.tables].sort()).toEqual(["workspaces"]);
    expect([...computeProtectedTables(schemaWithVar, cascadeWithSatisfies)]).toEqual([
      "workspaces",
    ]);
  });

  test("marks discovery incomplete with reasons when schema or rules use unresolved external/spread syntax", () => {
    const schemaWithSpread = `
      export default defineSchema({
        workspaces: defineTable({ name: v.string() }),
        ...importedTables,
      });
    `;
    const cascadeWithImport = `
      import { myRules } from "./rules";
      export const rules = defineCascade(components.cascade, schema, myRules);
    `;
    const analysis = analyzeProtectedTables(schemaWithSpread, cascadeWithImport);
    expect(analysis.status).toBe("incomplete");
    expect(analysis.reasons.length).toBeGreaterThanOrEqual(2);
    expect(analysis.reasons.some((r) => r.includes("...importedTables"))).toBe(true);
    expect(analysis.reasons.some((r) => r.includes("myRules"))).toBe(true);
  });

  test("auto-discovers protected tables from example/convex", () => {
    const tables = discoverProtectedTables(path.join(EXAMPLE_CONVEX, "workspaces.ts"));
    expect([...tables].sort()).toEqual([
      "channels",
      "folders",
      "fsFiles",
      "fsFolders",
      "messages",
      "users",
      "workspaces",
    ]);
  });
});

describe("@convex-dev/cascade-delete/eslint no-direct-delete", () => {
  test("flags 2-arg ctx.db.delete on protected tables and allows leaf/non-db deletes (untyped)", () => {
    const linter = new Linter({ configType: "flat" });
    const config = [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        plugins: { "@convex-dev/cascade-delete": cascadePlugin as any },
        rules: {
          "@convex-dev/cascade-delete/no-direct-delete": [
            "error",
            { tables: ["workspaces", "users"] },
          ],
        },
      },
    ];

    const bad = linter.verify(
      `
      export async function remove(ctx: any, id: any) {
        await ctx.db.delete("workspaces", id);
        await ctx.db.delete(\`users\`, id);
      }
      `,
      config as any,
      "convex/workspaces.ts",
    );
    expect(bad).toHaveLength(2);
    expect(bad[0].message).toContain('"workspaces"');
    expect(bad[0].message).toContain("cascade.delete");
    expect(bad[1].message).toContain('"users"');

    const good = linter.verify(
      `
      export async function ok(ctx: any, cascade: any, id: any) {
        await cascade.delete(ctx, "workspaces", id);
        await ctx.db.delete("reactions", id);
        const s = new Set<string>();
        s.delete("workspaces");
        const m = new Map<string, number>();
        m.delete("workspaces");
      }
      `,
      config as any,
      "convex/workspaces.ts",
    );
    expect(good).toHaveLength(0);
  });

  test("reports discovery-incomplete instead of silently disabling when rules cannot be resolved", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "cascade-eslint-test-"));
    try {
      const convexDir = path.join(tmpDir, "convex");
      fs.mkdirSync(convexDir);
      fs.writeFileSync(
        path.join(convexDir, "schema.ts"),
        `export default defineSchema({ workspaces: defineTable({ name: v.string() }) });`,
      );
      fs.writeFileSync(
        path.join(convexDir, "cascade.ts"),
        `import { externalRules } from "./external";
         export const rules = defineCascade(components.cascade, schema, externalRules);`,
      );

      const linter = new Linter({ configType: "flat", cwd: tmpDir });
      const config = [
        {
          files: ["**/*.ts"],
          languageOptions: { parser: tseslint.parser },
        },
        ...(cascadePlugin.configs.recommended as any),
      ];

      const onDelete = linter.verify(
        `export async function remove(ctx: any, id: any) {
          await ctx.db.delete("workspaces", id);
        }`,
        config as any,
        path.join(convexDir, "workspaces.ts"),
      );
      expect(onDelete).toHaveLength(1);
      expect(onDelete[0].message).toContain("Could not auto-discover all protected tables");
      expect(onDelete[0].message).toContain("externalRules");

      const onCascade = linter.verify(
        `import { externalRules } from "./external";
         export const rules = defineCascade(components.cascade, schema, externalRules);`,
        config as any,
        path.join(convexDir, "cascade.ts"),
      );
      expect(onCascade).toHaveLength(1);
      expect(onCascade[0].message).toContain("Could not auto-discover all protected tables");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("auto-discovers tables and catches 1-arg ctx.db.delete(id) with type-aware linting", () => {
    const linter = new Linter({ configType: "flat" });
    const config = [
      {
        files: ["**/*.ts"],
        languageOptions: {
          parser: tseslint.parser,
          parserOptions: {
            project: "./example/convex/tsconfig.json",
            tsconfigRootDir: REPO_ROOT,
            // Under CI=true, typescript-eslint defaults to singleRun and reads
            // `workspaces.ts` from disk instead of the virtual code passed to
            // `Linter.verify`.
            disallowAutomaticSingleRunInference: true,
          },
        },
      },
      ...(cascadePlugin.configs.recommended as any),
    ];

    // Use a real file path inside example/convex/ so TypeScript resolves Id<"workspaces">.
    const filename = path.join(EXAMPLE_CONVEX, "workspaces.ts");
    const messages = linter.verify(
      `
      import type { Id } from "./_generated/dataModel";
      import type { MutationCtx } from "./_generated/server";

      export async function check(
        ctx: MutationCtx,
        wsId: Id<"workspaces">,
        reactionId: Id<"reactions">,
        table: "workspaces" | "reactions",
      ) {
        await ctx.db.delete(wsId);                 // flagged (1-arg protected)
        await ctx.db.delete("workspaces", wsId);   // flagged (2-arg protected)
        await ctx.db.delete(table as any, wsId);   // flagged (the id's type still says workspaces)
        await ctx.db.delete(table, wsId as any);   // flagged (union includes protected)
        await ctx.db.delete(reactionId);           // allowed (leaf table)
        await ctx.db.delete("reactions", reactionId); // allowed (leaf table)
        const set = new Set<Id<"workspaces">>();
        set.delete(wsId);                          // allowed (Set, not db)
      }
      `,
      config as any,
      filename,
    );

    // Was 3: `table as any` used to hide the delete. The rule now fails closed
    // and reads the table from the id's type instead.
    expect(messages).toHaveLength(4);
    expect(messages.map((m) => m.line)).toEqual([11, 12, 13, 14]);
    expect(messages.every((m) => m.ruleId === "@convex-dev/cascade-delete/no-direct-delete")).toBe(true);
    expect(messages.every((m) => m.message.includes('"workspaces"'))).toBe(true);
  });
});

const RULE = "@convex-dev/cascade-delete/no-direct-delete";
const SOURCE_GLOB = "**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}";

/** `[line, messageId]` for each report, so a test can say which statements were flagged. */
function listReports(messages: Linter.LintMessage[]): Array<[number, string | undefined]> {
  return messages.map((m) => [m.line, m.fatal ? `fatal: ${m.message}` : m.messageId]);
}

/** Lints `code` without type information, with explicit protected tables. */
function lintUntyped(code: string, file = "convex/workspaces.ts", tables = ["workspaces", "users"]) {
  const linter = new Linter({ configType: "flat" });
  const config = [
    {
      files: [SOURCE_GLOB],
      languageOptions: { parser: tseslint.parser },
      plugins: { "@convex-dev/cascade-delete": cascadePlugin as any },
      rules: { [RULE]: ["error", { tables }] },
    },
  ];
  return linter.verify(code, config as any, file);
}

/**
 * Lints `code` with type information, as if it were `example/convex/workspaces.ts`
 * (a real path, so TypeScript resolves the example's generated data model).
 * Protected there: channels, folders, fsFiles, fsFolders, messages, users, workspaces.
 */
function lintTyped(code: string) {
  const linter = new Linter({ configType: "flat" });
  const config = [
    {
      files: ["**/*.ts"],
      languageOptions: {
        parser: tseslint.parser,
        parserOptions: {
          project: "./example/convex/tsconfig.json",
          tsconfigRootDir: REPO_ROOT,
          disallowAutomaticSingleRunInference: true,
        },
      },
    },
    ...(cascadePlugin.configs.recommended as any),
  ];
  return linter.verify(code, config as any, path.join(EXAMPLE_CONVEX, "workspaces.ts"));
}

describe("no-direct-delete: which receivers count as the database", () => {
  test("F43: a delete on a Set, a Map or another object is never reported, and this test can fail", () => {
    // Every line below would be reported if the rule stopped checking the receiver:
    // the two-argument calls name a protected table, and the one-argument calls
    // cannot be tied to a table without type information.
    const messages = lintUntyped(`
      export async function ok(ctx: any, cascade: any, cache: any, id: any) {
        await cascade.delete(ctx, "workspaces", id);
        const s = new Set<string>();
        s.delete("workspaces");
        const m = new Map<string, number>();
        m.delete("workspaces");
        cache.delete("workspaces", id);
        await ctx.storage.delete(id);
        await ctx.db.delete("reactions", id);
      }
    `);
    expect(listReports(messages)).toEqual([]);
  });

  test("F27: with type information, a ctx typed any is still checked", () => {
    const messages = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      export async function check(
        ctx: any,
        wsId: Id<"workspaces">,
        reactionId: Id<"reactions">,
        someId: any,
      ) {
        await ctx.db.delete("workspaces", wsId);      // line 9: protected table literal
        await ctx.db.delete(wsId);                    // line 10: protected id type
        await ctx.db.delete("reactions", reactionId); // leaf
        await ctx.db.delete(reactionId);              // leaf id type
        await ctx.db.delete(someId);                  // line 13: nothing says which table
        const { db } = ctx;
        await db.delete("users", someId);             // line 15: protected table literal
      }
    `);
    expect(listReports(messages)).toEqual([
      [9, "no-direct-delete"],
      [10, "no-direct-delete"],
      [13, "unverifiable-delete"],
      [15, "no-direct-delete"],
    ]);
  });

  test("F27 neighbour: an unknown or asserted receiver named db is still checked", () => {
    const messages = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { MutationCtx } from "./_generated/server";
      export async function check(ctx: MutationCtx, loose: { db: unknown }, wsId: Id<"workspaces">) {
        await (ctx.db as any).delete("workspaces", wsId); // line 5
        await (loose.db as any).delete(wsId);             // line 6
        await ctx.db["delete"](wsId);                     // line 7
        await ctx.db?.delete(wsId);                       // line 8
        await ctx.db!.delete("workspaces", wsId);         // line 9
        // @ts-expect-error -- an unknown receiver, with no cast to any
        await loose.db.delete("workspaces", wsId);        // line 11
        const { db } = loose;
        // @ts-expect-error -- the same, through a variable
        await db.delete(wsId);                            // line 14
      }
    `);
    expect(listReports(messages)).toEqual([
      [5, "no-direct-delete"],
      [6, "no-direct-delete"],
      [7, "no-direct-delete"],
      [8, "no-direct-delete"],
      [9, "no-direct-delete"],
      [11, "no-direct-delete"],
      [14, "no-direct-delete"],
    ]);
  });

  test("F41: .delete on a Map or Set whose type mentions DatabaseWriter is not reported", () => {
    const messages = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { DatabaseWriter, MutationCtx } from "./_generated/server";
      export async function check(ctx: MutationCtx, wsId: Id<"workspaces">) {
        const writers = new Map<Id<"workspaces">, DatabaseWriter>();
        writers.set(wsId, ctx.db);
        writers.delete(wsId);
        const seen = new Set<DatabaseWriter | Id<"workspaces">>();
        seen.delete(wsId);
        const weak = new WeakMap<DatabaseWriter, Id<"workspaces">>();
        weak.delete(ctx.db);
      }
    `);
    expect(listReports(messages)).toEqual([]);
  });

  test("F41 neighbour: a narrowed or wrapped database writer is still reported", () => {
    const messages = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { DatabaseWriter, MutationCtx } from "./_generated/server";
      type Deleter = Pick<DatabaseWriter, "delete">;
      export async function check(
        ctx: MutationCtx,
        deleter: Deleter,
        maybe: DatabaseWriter | undefined,
        wsId: Id<"workspaces">,
      ) {
        await deleter.delete(wsId);                 // line 11
        await maybe?.delete("workspaces", wsId);    // line 12
        const writer = ctx.db;
        await writer.delete(wsId);                  // line 14
        const byName = new Map<string, DatabaseWriter>();
        await byName.get("main")!.delete(wsId);     // line 16
      }
    `);
    expect(listReports(messages)).toEqual([
      [11, "no-direct-delete"],
      [12, "no-direct-delete"],
      [14, "no-direct-delete"],
      [16, "no-direct-delete"],
    ]);
  });
});

describe("no-direct-delete: deletes that are not written as a plain call", () => {
  test("a writer's delete passed around as a value is reported, with and without types", () => {
    const untyped = lintUntyped(`
      export async function remove(ctx: any, ids: any[], seen: Set<string>) {
        await Promise.all(ids.map(ctx.db.delete));          // line 3
        const remove = ctx.db.delete.bind(ctx.db);          // line 4
        await ctx.db.delete.call(ctx.db, ids[0]);           // line 5
        ids.forEach(seen.delete, seen);
        if (typeof ctx.db.delete === "function") await (ctx.db.delete as any)("reactions", ids[0]);
        return remove;
      }
    `);
    expect(listReports(untyped)).toEqual([
      [3, "unverifiable-delete"],
      [4, "unverifiable-delete"],
      [5, "unverifiable-delete"],
    ]);
    expect(untyped[0].message).toContain("passed around");

    const typed = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { DatabaseWriter, MutationCtx } from "./_generated/server";
      export async function remove(
        ctx: MutationCtx,
        narrow: { delete: DatabaseWriter["delete"] },
        ids: Id<"workspaces">[],
        seen: Set<Id<"workspaces">>,
      ) {
        await Promise.all(ids.map(ctx.db.delete));          // line 10
        await narrow.delete(ids[0]);                        // line 11: typed with the writer's own delete
        ids.forEach(seen.delete, seen);
      }
    `);
    expect(listReports(typed)).toEqual([
      [10, "unverifiable-delete"],
      [11, "no-direct-delete"],
    ]);
  });
});

describe("no-direct-delete: a hand-written ctx type", () => {
  const miniCtx = `
      type MiniDb = {
        get(id: string): Promise<unknown>;
        delete(table: string, id: string): Promise<void>;
        table(name: string): { delete(id: string): Promise<void> };
      };
      type MiniCtx = { db: MiniDb; innerDb: MiniDb; storage: { delete(id: string): Promise<void> } };
      export async function remove(ctx: MiniCtx, id: string, table: string) {
        await ctx.db.delete("workspaces", id);           // line 9
        await ctx.db.delete("reactions", id);
        await ctx.db.delete(table, id);                  // line 11
        await ctx.innerDb.delete("users", id);           // line 12
        await ctx.db.table("workspaces").delete(id);     // line 13
        await ctx.storage.delete(id);
        const db = new Map<string, number>();
        db.delete("workspaces");
        const innerDb = new Set<string>();
        innerDb.delete("workspaces");
        const weak: { db: WeakMap<object, string> } = { db: new WeakMap() };
        weak.db.delete(ctx);
      }
    `;
  const expected = [
    [9, "no-direct-delete"],
    [11, "unverifiable-delete"],
    [12, "no-direct-delete"],
    [13, "no-direct-delete"],
  ];

  test("typed linting checks a writer named db even when its type is not Convex's", () => {
    expect(listReports(lintTyped(miniCtx))).toEqual(expected);
  });

  test("untyped linting reports the same deletes, plus the Map and Set it cannot tell apart", () => {
    // Without types the name is all there is, so a Map named `db` looks like a
    // writer and its one-argument delete cannot be tied to a table.
    expect(listReports(lintUntyped(miniCtx))).toEqual([
      ...expected,
      [16, "unverifiable-delete"],
      [18, "unverifiable-delete"],
      [20, "unverifiable-delete"],
    ]);
  });
});

describe("no-direct-delete: delete taken off the writer", () => {
  test("destructuring delete from the writer is reported, with and without types", () => {
    const untyped = lintUntyped(`
      export async function remove(ctx: any, id: any, cache: any) {
        const { delete: remove } = ctx.db;               // line 3
        await remove("workspaces", id);
        const { db: { delete: remove2 } } = ctx;         // line 5
        await remove2("workspaces", id);
        const { "delete": remove3, insert } = ctx.db;    // line 7
        let remove4;
        ({ delete: remove4 } = ctx.innerDb);             // line 9
        const { delete: evict } = cache;
        const { db: { insert: add } } = ctx;
        return [remove3, insert, remove4, evict, add];
      }
      export const viaParameter = async ({ db: { delete: remove5 } }: any, id: any) => remove5(id); // line 14
    `);
    expect(listReports(untyped)).toEqual([
      [3, "unverifiable-delete"],
      [5, "unverifiable-delete"],
      [7, "unverifiable-delete"],
      [9, "unverifiable-delete"],
      [14, "unverifiable-delete"],
    ]);
    expect(untyped[0].message).toContain("taken off the writer");

    const typed = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { DatabaseWriter, MutationCtx } from "./_generated/server";
      export async function remove(ctx: MutationCtx, wsId: Id<"workspaces">, seen: Set<string>) {
        const { delete: remove } = ctx.db;               // line 5
        await remove("workspaces", wsId);
        const { db: { delete: remove2 } } = ctx;         // line 7
        await remove2(wsId);
        const { db: writer } = ctx;
        const { delete: remove3 } = writer;              // line 10
        const { delete: forget } = seen;
        return [remove3, forget];
      }
      export const viaParameter = ({ delete: remove4 }: DatabaseWriter) => remove4; // line 14
    `);
    expect(listReports(typed)).toEqual([
      [5, "unverifiable-delete"],
      [7, "unverifiable-delete"],
      [10, "unverifiable-delete"],
      [14, "unverifiable-delete"],
    ]);
  });

  test("a method picked at run time is reported unless its type rules delete out", () => {
    const untyped = lintUntyped(`
      export async function run(ctx: any, method: string, id: any) {
        await ctx.db[method]("workspaces", id);          // line 3
        const pick = ctx.db[method];                     // line 4
        await ctx.db["insert"]("workspaces", {});
        await ctx.cache[method](id);
        const { [method]: picked } = ctx.db;             // line 7
        const { [method]: other } = ctx.cache;
        await ctx.db["del" + "ete"]("workspaces", id);   // line 9
        return [pick, picked, other];
      }
    `);
    expect(listReports(untyped)).toEqual([
      [3, "unverifiable-delete"],
      [4, "unverifiable-delete"],
      [7, "unverifiable-delete"],
      [9, "unverifiable-delete"],
    ]);
    expect(untyped[0].message).toContain("run time");

    const typed = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { MutationCtx } from "./_generated/server";
      export async function run(
        ctx: MutationCtx,
        anyMethod: "delete" | "get",
        reader: "get" | "normalizeId",
        id: Id<"workspaces">,
        cache: Map<string, number>,
        key: "delete" | "clear",
      ) {
        await (ctx.db[anyMethod] as any)(id);            // line 12
        await (ctx.db[reader] as any)("workspaces", id);
        cache[key]("workspaces");
      }
    `);
    expect(listReports(typed)).toEqual([[12, "unverifiable-delete"]]);
  });
});

describe("no-direct-delete: which table a delete targets", () => {
  test("F42: a delete with a generic table or id type is reported", () => {
    const messages = lintTyped(`
      import type { Id, TableNames } from "./_generated/dataModel";
      import type { MutationCtx } from "./_generated/server";
      export async function removeAny<T extends TableNames>(ctx: MutationCtx, table: T, id: Id<T>) {
        await ctx.db.delete(table, id as any);   // line 5: T can be a protected table
        await ctx.db.delete(id);                 // line 6: Id<T> can be a protected id
      }
      export async function removeSome<T extends "workspaces" | "reactions">(
        ctx: MutationCtx,
        table: T,
        id: Id<T>,
      ) {
        await ctx.db.delete(table, id as any);   // line 13
        await ctx.db.delete(id);                 // line 14
      }
    `);
    expect(listReports(messages)).toEqual([
      [5, "no-direct-delete"],
      [6, "no-direct-delete"],
      [13, "no-direct-delete"],
      [14, "no-direct-delete"],
    ]);
  });

  test("F42 neighbour: generics limited to leaf tables pass; untyped table names are reported", () => {
    const messages = lintTyped(`
      import type { Id } from "./_generated/dataModel";
      import type { MutationCtx } from "./_generated/server";
      export async function removeLeaf<T extends "reactions" | "fsLocks">(
        ctx: MutationCtx,
        table: T,
        id: Id<T>,
        lockId: Id<"fsLocks"> | Id<"reactions">,
      ) {
        await ctx.db.delete(table, id as any);
        await ctx.db.delete(id);
        await ctx.db.delete(lockId);
      }
      export async function removeLoose(ctx: MutationCtx, table: string, id: string, wsId: Id<"workspaces">) {
        await ctx.db.delete(table as any, id as any);  // line 15: nothing says which table
        await ctx.db.delete(id as any);                // line 16: nothing says which table
        await ctx.db.delete(table as any, wsId);       // line 17: the id type says workspaces
      }
    `);
    expect(listReports(messages)).toEqual([
      [15, "unverifiable-delete"],
      [16, "unverifiable-delete"],
      [17, "no-direct-delete"],
    ]);
    expect(messages[0].message).toContain("cascade.delete");
  });

  test("without type information, a one-argument delete cannot be verified and is reported", () => {
    const messages = lintUntyped(`
      export async function remove(ctx: any, id: any, table: string) {
        await ctx.db.delete(id);                 // line 3
        await ctx.db.delete(table, id);          // line 4
        await ctx.db.delete("reactions", id);
      }
    `);
    expect(listReports(messages)).toEqual([
      [3, "unverifiable-delete"],
      [4, "unverifiable-delete"],
    ]);
    // With no protected tables there is nothing to verify.
    expect(
      lintUntyped(`export const remove = (ctx: any, id: any) => ctx.db.delete(id);`, "convex/a.ts", []),
    ).toEqual([]);
  });

  test("ctx.db.table(name).delete(id) is checked like ctx.db.delete", () => {
    const untyped = lintUntyped(`
      export async function remove(ctx: any, id: any, name: string) {
        await ctx.db.table("workspaces").delete(id);   // line 3
        await ctx.db.table("reactions").delete(id);
        await ctx.db.table(name).delete(id);           // line 5
        const users = ctx.db.table("users");
        await users.delete(id);                        // line 7: the variable is followed to the call
      }
    `);
    expect(listReports(untyped)).toEqual([
      [3, "no-direct-delete"],
      [5, "unverifiable-delete"],
      [7, "no-direct-delete"],
    ]);
    expect(untyped[0].message).toContain('"workspaces"');

    const typed = lintTyped(`
      import type { GenericDatabaseWriterWithTable } from "convex/server";
      import type { DataModel, Id } from "./_generated/dataModel";
      export async function remove(
        db: GenericDatabaseWriterWithTable<DataModel>,
        wsId: Id<"workspaces">,
        reactionId: Id<"reactions">,
        name: "users" | "reactions",
      ) {
        await db.table("workspaces").delete(wsId);     // line 10
        await db.table("reactions").delete(reactionId);
        const users = db.table("users");
        await users.delete(wsId as any);               // line 13: the writer's type says users
        await db.table(name).delete(reactionId as any); // line 14: the name can be users
      }
    `);
    expect(listReports(typed)).toEqual([
      [10, "no-direct-delete"],
      [13, "no-direct-delete"],
      [14, "no-direct-delete"],
    ]);
    expect(typed[1].message).toContain('"users"');
  });
});

describe("no-direct-delete: db.table(name).delete(id) through variables", () => {
  test("without types, the table name, the table writer and the database are followed through variables", () => {
    const messages = lintUntyped(`
      const TABLE = "workspaces";
      const SAME = TABLE as const;
      export async function remove(ctx, id, name) {
        await ctx.db.table(TABLE).delete(id);              // line 5
        await ctx.db.table(SAME).delete(id);               // line 6
        await ctx.db.delete(TABLE, id);                    // line 7
        const workspaces = ctx.db.table("workspaces");
        await workspaces.delete(id);                       // line 9
        const reactions = ctx.db.table("reactions");
        await reactions.delete(id);
        const dynamic = ctx.db.table(name);
        await dynamic.delete(id);                          // line 13
        const { db } = ctx;
        await db.table("workspaces").delete(id);           // line 15
        const { db: writer } = ctx;
        await writer.table(TABLE).delete(id);              // line 17
        await writer.delete("users", id);                  // line 18
        const alias = ctx.db;
        const users = alias.table("users");
        const sameUsers = users;
        await sameUsers.delete(id);                        // line 22
        await alias.delete(id);                            // line 23
        let later = "workspaces";
        later = "reactions";
        await ctx.db.table(later).delete(id);              // line 26
        const cached = ctx.cache.table("workspaces");
        await cached.delete(id);
        const { cache: other } = ctx;
        await other.delete("workspaces", id);
      }
      export const viaParameter = async ({ db: inner }, id) => {
        await inner.table("workspaces").delete(id);        // line 33
        const { delete: remove } = inner.table("users");   // line 34
        return remove;
      };
    `);
    expect(listReports(messages)).toEqual([
      [5, "no-direct-delete"],
      [6, "no-direct-delete"],
      [7, "no-direct-delete"],
      [9, "no-direct-delete"],
      [13, "unverifiable-delete"],
      [15, "no-direct-delete"],
      [17, "no-direct-delete"],
      [18, "no-direct-delete"],
      [22, "no-direct-delete"],
      [23, "unverifiable-delete"],
      [26, "unverifiable-delete"],
      [33, "no-direct-delete"],
      [34, "unverifiable-delete"],
    ]);
    expect(messages[3].message).toContain('"workspaces"');
    expect(messages[8].message).toContain('"users"');
  });

  test("variables defined in terms of themselves or each other end the lookup", () => {
    const messages = lintUntyped(`
      export async function remove(ctx, id) {
        const loop = loop.table("workspaces");
        await loop.delete(id);
        const one = two;
        const two = one;
        await one.delete("workspaces", id);
        await ctx.db.table(one).delete(id);                // line 8
        const a = ctx.db;
        const b = a;
        const c = b;
        await c.table("workspaces").delete(id);            // line 12
      }
    `);
    expect(listReports(messages)).toEqual([
      [8, "unverifiable-delete"],
      [12, "no-direct-delete"],
    ]);
  });

  test("with types, a stored table writer is checked by its type, and an any-typed one by how it is written", () => {
    const messages = lintTyped(`
      import type { GenericDatabaseWriterWithTable } from "convex/server";
      import type { DataModel } from "./_generated/dataModel";
      const TABLE = "workspaces";
      export async function remove(
        ctx: { db: GenericDatabaseWriterWithTable<DataModel> },
        loose: any,
        id: any,
        name: string,
      ) {
        await ctx.db.table(TABLE).delete(id);              // line 11
        const workspaces = ctx.db.table("workspaces");
        await workspaces.delete(id);                       // line 13
        const { db: writer } = ctx;
        const users = writer.table("users");
        await users.delete(id);                            // line 16
        await writer.table(name as any).delete(id);        // line 17
        await writer.table("reactions").delete(id);
        await loose.db.table(TABLE).delete(id);            // line 19
        const stored = loose.db.table("workspaces");
        await stored.delete(id);                           // line 21
        const alias = loose.db;
        await alias.table("users").delete(id);             // line 23
        await alias.delete("workspaces", id);              // line 24
        await loose.db.table(name).delete(id);             // line 25
        await loose.db.table("reactions").delete(id);
        const { db: { table } } = loose;
        return table;
      }
    `);
    expect(listReports(messages)).toEqual([
      [11, "no-direct-delete"],
      [13, "no-direct-delete"],
      [16, "no-direct-delete"],
      [17, "unverifiable-delete"],
      [19, "no-direct-delete"],
      [21, "no-direct-delete"],
      [23, "no-direct-delete"],
      [24, "no-direct-delete"],
      [25, "unverifiable-delete"],
    ]);
  });

  test("a writer held in a `let` is read from every value it is given, not only the first", () => {
    const messages = lintUntyped(`
      export async function remove(ctx, id, cond, pick) {
        let writer = ctx.db.table("reactions");
        if (cond) writer = ctx.db.table("workspaces");
        await writer.delete(id);                           // line 5: it can be workspaces
        let leaf = ctx.db.table("reactions");
        leaf = ctx.db.table("comments");
        await leaf.delete(id);
        let mixed = ctx.db.table("reactions");
        mixed = pick();
        await mixed.delete(id);                            // line 11: one value cannot be read
        let late;
        late = ctx.db.table("users");
        await late.delete(id);                             // line 14
        let store = ctx.cache;
        store = ctx.db;
        await store.delete("workspaces", id);              // line 17
        let looped = ctx.db.table("reactions");
        for (looped of pick()) await looped.delete(id);    // line 19: set by the loop
        let other = ctx.cache.table("workspaces");
        other = ctx.cache.table("users");
        await other.delete(id);
        let unpacked = ctx.db.table("reactions");
        ({ unpacked = ctx.db.table("reactions") } = pick());
        await unpacked.delete(id);                         // line 25: set by destructuring
        let either = ctx.db.table("reactions");
        either ||= ctx.db.table("comments");
        await either.delete(id);                           // line 28: \`||=\` is not followed
        let maybe = null;
        if (cond) maybe = ctx.db.table("users");
        await maybe?.delete(id);                           // line 31
        await window.delete("workspaces", id);
      }
    `);
    expect(listReports(messages)).toEqual([
      [5, "no-direct-delete"],
      [11, "unverifiable-delete"],
      [14, "no-direct-delete"],
      [17, "no-direct-delete"],
      [19, "unverifiable-delete"],
      [25, "unverifiable-delete"],
      [28, "unverifiable-delete"],
      [31, "no-direct-delete"],
    ]);
    expect(messages[0].message).toContain('"workspaces"');
    expect(messages[1].message).toContain("given more than one value");
  });

  test("a parameter that is given a writer inside the function is followed too", () => {
    const messages = lintUntyped(`
      export async function remove(ctx, id, writer, store, other) {
        writer = ctx.db.table("workspaces");
        await writer.delete(id);                           // line 4: or whatever was passed in
        store = ctx.db;
        await store.delete("users", id);                   // line 6
        await other.delete("workspaces", id);              // never given a writer here
      }
      export const wipe = async (ctx, id, target = ctx.db, scoped = ctx.db.table("reactions")) => {
        await target.delete("workspaces", id);             // line 10
        await scoped.delete(id);                           // line 11: the caller may pass another table's
      };
    `);
    expect(listReports(messages)).toEqual([
      [4, "unverifiable-delete"],
      [6, "no-direct-delete"],
      [10, "no-direct-delete"],
      [11, "unverifiable-delete"],
    ]);
  });

  test("a writer declared more than once with var is read from every declaration", () => {
    const messages = lintUntyped(`
      export async function remove(ctx, id, pick) {
        var writer = ctx.db.table("reactions");
        var writer = ctx.db.table("users");
        await writer.delete(id);                           // line 5
        var leaf = ctx.db.table("reactions");
        var leaf = ctx.db.table("comments");
        await leaf.delete(id);
        var store = ctx.cache;
        var store = ctx.db;
        await store.delete("workspaces", id);              // line 11
        var mixed = ctx.db.table("reactions");
        var { mixed } = pick();
        await mixed.delete(id);                            // line 14: one declaration cannot be read
        var cache = ctx.cache;
        var cache = pick();
        await cache.delete("workspaces", id);
      }
      export async function wipe(ctx, id, late) {
        var late = ctx.db.table("workspaces");
        await late.delete(id);                             // line 21: also a parameter
      }
    `);
    expect(listReports(messages)).toEqual([
      [5, "no-direct-delete"],
      [11, "no-direct-delete"],
      [14, "unverifiable-delete"],
      [21, "unverifiable-delete"],
    ]);
    expect(messages[0].message).toContain('"users"');
  });

  test("a two-argument delete names its table even when the variable also held a table writer", () => {
    const code = `
      export async function remove(ctx: any, id: any, cond: boolean, name: string) {
        let writer = ctx.db.table("reactions");
        if (cond) writer = ctx.db;
        await writer.delete("reactions", id);
        await writer.delete("users", id);                  // line 6
        await writer.delete(name, id);                     // line 7
        await writer.delete(id);                           // line 8: a table writer's, or the database's
      }
    `;
    expect(listReports(lintUntyped(code))).toEqual([
      [6, "no-direct-delete"],
      [7, "unverifiable-delete"],
      [8, "unverifiable-delete"],
    ]);
    expect(lintUntyped(code)[1].message).toContain("the table name is not a string literal");
    expect(listReports(lintTyped(code))).toEqual([
      [6, "no-direct-delete"],
      [7, "unverifiable-delete"],
      [8, "unverifiable-delete"],
    ]);
  });

  test("with types, a reassigned table writer is not read as the table it started with", () => {
    const messages = lintTyped(`
      import type { BaseTableWriter, GenericDatabaseWriterWithTable } from "convex/server";
      import type { DataModel } from "./_generated/dataModel";
      export async function remove(
        db: GenericDatabaseWriterWithTable<DataModel>,
        loose: any,
        id: any,
        cond: boolean,
      ) {
        let writer: BaseTableWriter<DataModel, "reactions"> | BaseTableWriter<DataModel, "workspaces"> =
          db.table("reactions");
        if (cond) writer = db.table("workspaces");
        await writer.delete(id);                           // line 13
        let untyped: any = loose.db.table("reactions");
        if (cond) untyped = loose.db.table("workspaces");
        await untyped.delete(id);                          // line 16
        let leaf: any = loose.db.table("reactions");
        leaf = loose.db.table("reactions");
        await leaf.delete(id);
      }
    `);
    expect(listReports(messages)).toEqual([
      [13, "no-direct-delete"],
      [16, "no-direct-delete"],
    ]);
    expect(messages.every((m) => m.message.includes('"workspaces"'))).toBe(true);
  });

  test("with types, a table writer that may be undefined, or one of several, is read part by part", () => {
    const messages = lintTyped(`
      import type { BaseTableWriter } from "convex/server";
      import type { DataModel } from "./_generated/dataModel";
      export async function remove(
        leaf: BaseTableWriter<DataModel, "reactions"> | undefined,
        parent: BaseTableWriter<DataModel, "workspaces"> | null,
        either: BaseTableWriter<DataModel, "reactions"> | BaseTableWriter<DataModel, "users">,
        id: any,
      ) {
        await leaf?.delete(id);
        await parent?.delete(id);                          // line 11
        await either.delete(id);                           // line 12
      }
    `);
    expect(listReports(messages)).toEqual([
      [11, "no-direct-delete"],
      [12, "no-direct-delete"],
    ]);
    expect(messages[0].message).toContain('"workspaces"');
    expect(messages[1].message).toContain('"users"');
  });
});

describe("no-direct-delete: which files are checked", () => {
  const protectedDelete = `
    export async function remove(ctx, id) {
      await ctx.db.delete("workspaces", id);
    }
  `;

  test("F28: only a `_generated` path segment is skipped, not any path containing the text", () => {
    for (const file of [
      "convex/ai_generated.ts",
      "convex/_generated_reports/cleanup.ts",
      "convex/not_generated/cleanup.ts",
    ]) {
      expect(listReports(lintUntyped(protectedDelete, file)), file).toEqual([[3, "no-direct-delete"]]);
    }
    expect(listReports(lintUntyped(protectedDelete, "convex/_generated/server.ts"))).toEqual([]);
  });

  test("F29: the preset covers .js, .jsx, .tsx, .mts, .cts, .mjs and .cjs", () => {
    const linter = new Linter({ configType: "flat" });
    const config = [
      { files: [SOURCE_GLOB], languageOptions: { parser: tseslint.parser } },
      ...(cascadePlugin.recommended({ tables: ["workspaces"] }) as any),
    ];
    for (const extension of ["ts", "tsx", "mts", "cts", "js", "jsx", "mjs", "cjs"]) {
      const file = `convex/workspaces.${extension}`;
      expect(listReports(linter.verify(protectedDelete, config as any, file)), file).toEqual([
        [3, "no-direct-delete"],
      ]);
    }
    // Tests and generated code stay out of the preset. `*.spec.*` files are
    // skipped like `*.test.*`, the same files discovery does not read rules from.
    for (const file of [
      "convex/workspaces.test.ts",
      "convex/workspaces.test.js",
      "convex/workspaces.spec.ts",
      "convex/workspaces.spec.mjs",
      "convex/_generated/api.js",
    ]) {
      expect(listReports(linter.verify(protectedDelete, config as any, file)), file).toEqual([]);
    }
  });

  test("F29: the preset's file globs can be pointed at a custom functions folder", () => {
    const linter = new Linter({ configType: "flat" });
    const custom = [
      { files: [SOURCE_GLOB], languageOptions: { parser: tseslint.parser } },
      ...(cascadePlugin.recommended({
        tables: ["workspaces"],
        files: ["backend/fns/**/*.{ts,js}"],
        ignores: ["backend/fns/scripts/**"],
      }) as any),
    ];
    const report = (file: string) => listReports(linter.verify(protectedDelete, custom as any, file));
    expect(report("backend/fns/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
    expect(report("backend/fns/workspaces.js")).toEqual([[3, "no-direct-delete"]]);
    expect(report("backend/fns/scripts/wipe.ts")).toEqual([]);
    expect(report("backend/fns/_generated/server.js")).toEqual([]);
    expect(report("backend/fns/workspaces.test.ts")).toEqual([]);
    // `files` replaces the default glob.
    expect(report("convex/workspaces.ts")).toEqual([]);
    // The default preset does not reach a custom folder.
    const standard = [
      { files: [SOURCE_GLOB], languageOptions: { parser: tseslint.parser } },
      ...(cascadePlugin.recommended({ tables: ["workspaces"] }) as any),
    ];
    expect(linter.verify(protectedDelete, standard as any, "backend/fns/workspaces.ts")).toEqual([]);
  });

  test("the preset's default globs follow convex.json and an explicit schemaFile", () => {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "cascade-eslint-preset-"));
    fs.writeFileSync(path.join(root, "convex.json"), JSON.stringify({ functions: "backend/fns/" }));
    const cwd = vi.spyOn(process, "cwd").mockReturnValue(root);
    try {
      const linter = new Linter({ configType: "flat", cwd: root });
      const report = (preset: unknown, file: string) =>
        listReports(
          linter.verify(
            protectedDelete,
            [
              { files: [SOURCE_GLOB], languageOptions: { parser: tseslint.parser } },
              ...(preset as any[]),
            ] as any,
            path.join(root, file),
          ),
        );

      // The folder convex.json names is checked without a `files` option.
      const preset = cascadePlugin.recommended({ tables: ["workspaces"] });
      expect(report(preset, "backend/fns/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
      expect(report(preset, "backend/fns/admin/wipe.mjs")).toEqual([[3, "no-direct-delete"]]);
      expect(report(preset, "backend/fns/_generated/server.js")).toEqual([]);
      expect(report(preset, "backend/fns/workspaces.test.ts")).toEqual([]);
      // A `convex/` folder is still checked, and other folders still are not.
      expect(report(preset, "convex/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
      expect(report(preset, "backend/other/workspaces.ts")).toEqual([]);
      // `configs.recommended` has the same globs.
      const plain = cascadePlugin.configs.recommended as any[];
      expect(plain[0].files).toEqual((preset as any[])[0].files);
      expect(plain[0].files).toContain("backend/fns/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}");

      // The folder of an explicit schemaFile is checked too.
      const withSchema = cascadePlugin.recommended({
        tables: ["workspaces"],
        schemaFile: "./server/db/schema.ts",
      });
      expect(report(withSchema, "server/db/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
      expect(report(withSchema, "backend/fns/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
      expect(report(withSchema, "server/other.ts")).toEqual([]);

      // `files` replaces all of it.
      const custom = cascadePlugin.recommended({
        tables: ["workspaces"],
        schemaFile: "server/db/schema.ts",
        files: ["api/**/*.ts"],
      });
      expect(report(custom, "api/workspaces.ts")).toEqual([[3, "no-direct-delete"]]);
      expect(report(custom, "backend/fns/workspaces.ts")).toEqual([]);
      expect(report(custom, "server/db/workspaces.ts")).toEqual([]);

      // A convex.json that names no folder, a folder outside the project, or
      // nothing readable leaves the default alone.
      for (const content of ["{}", JSON.stringify({ functions: "../elsewhere" }), "{ not json"]) {
        fs.writeFileSync(path.join(root, "convex.json"), content);
        expect((cascadePlugin.configs.recommended as any[])[0].files, content).toEqual([
          "**/convex/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}",
        ]);
      }
    } finally {
      cwd.mockRestore();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
