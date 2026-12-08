import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";
import { DocsLayout } from "./DocsLayout";
import { guideByPath, guidePages } from "./guide/pages";
import { Playground } from "./Playground";
import { referencePages } from "./reference";
import { Link, usePath } from "./router";
import "./site.css";

function ConvexMark() {
  return (
    <svg width="21" height="21" viewBox="0 0 367 370" aria-hidden="true" focusable="false">
      <g transform="matrix(1,0,0,1,-129.225,-127.948)">
        <g transform="matrix(4.16667,0,0,4.16667,0,0)">
          <g transform="matrix(1,0,0,1,86.6099,107.074)">
            <path
              d="M0,-6.544C13.098,-7.973 25.449,-14.834 32.255,-26.287C29.037,2.033 -2.48,19.936 -28.196,8.94C-30.569,7.925 -32.605,6.254 -34.008,4.088C-39.789,-4.83 -41.69,-16.18 -38.963,-26.48C-31.158,-13.247 -15.3,-5.131 0,-6.544"
              fill="#f5b01a"
            />
          </g>
          <g transform="matrix(1,0,0,1,47.1708,74.7779)">
            <path
              d="M0,-2.489C-5.312,9.568 -5.545,23.695 0.971,35.316C-21.946,18.37 -21.692,-17.876 0.689,-34.65C2.754,-36.197 5.219,-37.124 7.797,-37.257C18.41,-37.805 29.19,-33.775 36.747,-26.264C21.384,-26.121 6.427,-16.446 0,-2.489"
              fill="#c057a5"
            />
          </g>
          <g transform="matrix(1,0,0,1,91.325,66.4152)">
            <path
              d="M0,-14.199C-7.749,-24.821 -19.884,-32.044 -33.173,-32.264C-7.482,-43.726 24.112,-25.143 27.557,2.322C27.877,4.876 27.458,7.469 26.305,9.769C21.503,19.345 12.602,26.776 2.203,29.527C9.838,15.64 8.889,-1.328 0,-14.199"
              fill="#f25750"
            />
          </g>
        </g>
      </g>
    </svg>
  );
}

function Header({ path }: { path: string }) {
  const isGuide = path === "/" || path in guideByPath;
  const isRef = path in referencePages;
  return (
    <header className="site-head">
      <Link href="/" className="site-name">
        <ConvexMark />
        <span>Cascade</span>
      </Link>
      <nav aria-label="Primary">
        <Link href="/" className={isGuide ? "here" : undefined}>
          Guide
        </Link>
        <Link href="/playground" className={path === "/playground" ? "here" : undefined}>
          Playground
        </Link>
        <Link href="/llms" className={isRef ? "here" : undefined}>
          Reference
        </Link>
      </nav>
    </header>
  );
}

function GuideView({ path }: { path: string }) {
  const page = guideByPath[path] ?? guidePages[0];
  const idx = guidePages.findIndex((p) => p.path === page.path);
  const prev = idx > 0 ? guidePages[idx - 1] : null;
  const next = idx < guidePages.length - 1 ? guidePages[idx + 1] : null;
  const Page = page.Page;

  const pager = (
    <div className="docs-pager">
      {prev && (
        <Link href={prev.path}>
          <span className="dir">Previous</span>
          <span>
            {prev.number}. {prev.label}
          </span>
        </Link>
      )}
      {next ? (
        <Link href={next.path} className="next">
          <span className="dir">Next</span>
          <span>
            {next.number}. {next.label}
          </span>
        </Link>
      ) : (
        <Link href="/playground" className="next">
          <span className="dir">Try it live</span>
          <span>Open full Playground →</span>
        </Link>
      )}
    </div>
  );

  return (
    <DocsLayout path={page.path} pager={pager}>
      <Page />
    </DocsLayout>
  );
}

function App() {
  const path = usePath();

  useEffect(() => {
    if (path === "/playground") {
      document.title = "Playground · @convex-dev/cascade";
    } else if (path in referencePages) {
      document.title = `${referencePages[path].title} · @convex-dev/cascade`;
    } else {
      const page = guideByPath[path];
      document.title =
        page && page.number > 1
          ? `${page.number}. ${page.title} · @convex-dev/cascade`
          : "Cascade for Convex";
    }
  }, [path]);

  const refEntry = referencePages[path];
  return (
    <>
      <Header path={path} />
      {path === "/playground" ? (
        <Playground />
      ) : refEntry ? (
        <DocsLayout path={path}>
          <refEntry.Page />
        </DocsLayout>
      ) : (
        <GuideView path={path} />
      )}
    </>
  );
}

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
