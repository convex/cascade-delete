import { defineConfig, loadEnv } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, "..", "");
  const convexUrl = env.VITE_CONVEX_URL || env.CONVEX_URL || "";
  return {
    envDir: "../",
    plugins: [react()],
    define: {
      "import.meta.env.VITE_CONVEX_URL": JSON.stringify(convexUrl),
    },
    resolve: {
      conditions: ["@convex-dev/component-source"],
    },
  };
});
