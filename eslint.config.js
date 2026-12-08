import globals from "globals";
import pluginJs from "@eslint/js";
import tseslint from "typescript-eslint";
import convexPlugin from "@convex-dev/eslint-plugin";
import oraclesPlugin from "@tanstack/eslint-plugin-oracles";
import cascadePlugin from "./dist/eslint/index.js";

export default [
  {
    ignores: ["dist/**", "example/dist/**", "site/**", "*.config.{js,mjs,cjs,ts}", "example/*.config.{js,mjs,cjs,ts}", "**/_generated/"],
  },
  {
    files: ["src/**/*.ts", "example/convex/**/*.ts"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: ["./tsconfig.json", "./example/convex/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.worker,
    },
  },
  {
    files: ["example/src/**/*.{ts,tsx}"],
    languageOptions: {
      parser: tseslint.parser,
      parserOptions: {
        project: ["./example/tsconfig.json"],
        tsconfigRootDir: import.meta.dirname,
      },
      globals: globals.browser,
    },
  },
  {
    files: ["src/eslint/**/*.ts"],
    languageOptions: {
      globals: globals.node,
    },
  },
  pluginJs.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/**/*.ts", "example/convex/**/*.ts"],
    plugins: { "@convex-dev": convexPlugin },
    rules: {
      ...convexPlugin.configs.recommended[0].rules,
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-explicit-any": "off",
      "no-unused-vars": "off",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  ...cascadePlugin.configs.recommended,
  oraclesPlugin.configs.recommended,
  oraclesPlugin.configs.production,
];
