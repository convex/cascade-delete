import mdx from "@mdx-js/rollup";
import rehypeShiki from "@shikijs/rehype";
import react from "@vitejs/plugin-react";
import remarkGfm from "remark-gfm";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [
    {
      enforce: "pre",
      ...mdx({
        remarkPlugins: [remarkGfm],
        rehypePlugins: [[rehypeShiki, { theme: "github-dark-default" }]],
      }),
    },
    react({ include: /\.(mdx|tsx?)$/ }),
  ],
  resolve: {
    alias: {
      "@example": fileURLToPath(new URL("../example/src", import.meta.url)),
      "@convex-dev/cascade-delete/react": fileURLToPath(new URL("../dist/react/index.js", import.meta.url)),
      "@convex-dev/cascade-delete": fileURLToPath(new URL("../dist/client/index.js", import.meta.url)),
    },
    dedupe: ["react", "react-dom", "convex"],
  },
  server: {
    port: 5194,
    strictPort: true,
    fs: { allow: [".."] },
  },
});
