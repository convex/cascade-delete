import { defineApp } from "convex/server";
import cascadeDelete from "@convex-dev/cascade-delete/convex.config.js";

const app = defineApp();
app.use(cascadeDelete);
export default app;
