import { cronJobs } from "convex/server";
import { internal } from "./_generated/api.js";

const crons = cronJobs();

crons.interval(
  "cleanup finished cascade jobs",
  { hours: 24 },
  internal.jobs.cleanupScheduled,
  {},
);

export default crons;
