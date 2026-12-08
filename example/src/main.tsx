import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ConvexProvider, ConvexReactClient } from "convex/react";
import App from "./App";
import "./styles.css";
import "./standalone.css";

const convexUrl = import.meta.env.VITE_CONVEX_URL;

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {convexUrl ? (
      <ConvexProvider client={new ConvexReactClient(convexUrl)}>
        <App />
      </ConvexProvider>
    ) : (
      <div className="empty-cell">
        Missing <code>VITE_CONVEX_URL</code> / <code>CONVEX_URL</code>. Run{" "}
        <code>npm run dev</code> first to create <code>.env.local</code>.
      </div>
    )}
  </StrictMode>,
);
