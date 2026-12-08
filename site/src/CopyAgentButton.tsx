import { useState } from "react";
import llmsText from "../../llms.txt?raw";

export function LlmsViewer() {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    await navigator.clipboard.writeText(llmsText);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  };

  return (
    <div>
      <div className="copy-bar">
        <span>
          <code>node_modules/@convex-dev/cascade-delete/llms.txt</code>
        </span>
        <button type="button" onClick={() => void copy()}>
          {copied ? "Copied" : "Copy for agent"}
        </button>
      </div>
      <pre className="raw-pre">
        <code>{llmsText}</code>
      </pre>
    </div>
  );
}
