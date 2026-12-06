// @vitest-environment node
import path from "node:path";
import { describe, expect, test } from "vitest";
import { Linter } from "eslint";
import tseslint from "typescript-eslint";
import cascadePlugin, {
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
    const tables = computeProtectedTables(schemaSource, cascadeSource);
    expect([...tables].sort()).toEqual(["users", "workspaces"]);
  });

  test("auto-discovers protected tables from example/convex", () => {
    const tables = discoverProtectedTables(path.join(EXAMPLE_CONVEX, "workspaces.ts"));
    expect([...tables].sort()).toEqual([
      "channels",
      "folders",
      "messages",
      "users",
      "workspaces",
    ]);
  });
});

describe("@convex-dev/cascade/eslint no-direct-delete", () => {
  test("flags 2-arg ctx.db.delete on protected tables and allows leaf/non-db deletes (untyped)", () => {
    const linter = new Linter({ configType: "flat" });
    const config = [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        plugins: { "@convex-dev/cascade": cascadePlugin as any },
        rules: {
          "@convex-dev/cascade/no-direct-delete": [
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
    expect(messages.every((m) => m.ruleId === "@convex-dev/cascade/no-direct-delete")).toBe(true);
    expect(messages.every((m) => m.message.includes('"workspaces"'))).toBe(true);
  });
});
