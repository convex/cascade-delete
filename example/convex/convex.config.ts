import { defineApp } from "convex/server";
import cascade from "@convex-dev/cascade/convex.config.js";

const app = defineApp();
app.use(cascade);

export default app;
