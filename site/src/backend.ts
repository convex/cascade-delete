import { ConvexReactClient } from "convex/react";

const DEFAULT_PLAYGROUND_URL = "https://acoustic-anteater-596.convex.cloud";

const url = (import.meta.env.VITE_PLAYGROUND_URL as string | undefined) || DEFAULT_PLAYGROUND_URL;

export const playgroundClient = url ? new ConvexReactClient(url) : null;
