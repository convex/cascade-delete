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
      {!inline && (
        <p className="playground-hint">
          Try adding some files to the file system, then try deleting a folder. Notice how its
          children are deleted in a cascading manner.
        </p>
      )}
      <ConvexProvider client={playgroundClient}>
        <FileSystemApp />
      </ConvexProvider>
    </div>
  );
}
