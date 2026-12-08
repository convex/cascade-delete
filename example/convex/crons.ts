import { cronJobs } from "convex/server";
import { internal } from "./_generated/api";

const crons = cronJobs();
crons.interval("purge old events", { hours: 1 }, internal.events.purgeOld, {});
crons.interval("reset public playground", { hours: 1 }, internal.demo.resetPlayground, {});
export default crons;
