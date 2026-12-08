import { ConvexProvider } from "convex/react";
import FileSystemApp from "@example/App";
import "@example/styles.css";
import { playgroundClient } from "./backend";

export function Playground({ inline = false }: { inline?: boolean }) {
  if (!playgroundClient) {
    return (
      <div className="empty-cell">
        Playground backend URL not configured (<code>VITE_PLAYGROUND_URL</code>).
      </div>
    );
  }
  return (
    <div className={inline ? "inline-playground" : "playground-page"}>
      <ConvexProvider client={playgroundClient}>
        <FileSystemApp />
      </ConvexProvider>
    </div>
  );
}
