// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";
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
        await ctx.db.delete(table as any, wsId);   // allowed (any)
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

    expect(messages).toHaveLength(3);
    expect(messages.every((m) => m.ruleId === "@convex-dev/cascade-delete/no-direct-delete")).toBe(true);
    expect(messages.every((m) => m.message.includes('"workspaces"'))).toBe(true);
  });
});
