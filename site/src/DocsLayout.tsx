import { useEffect, useRef, type ReactNode } from "react";
import { docByPath, docPages } from "./pages";
import { Link } from "./router";

function SidebarNav({ path, onPick }: { path: string; onPick?: () => void }) {
  return (
    <nav className="docs-nav" aria-label="Documentation">
      <div className="ref-nav">
        {docPages.map((page) => {
          const current = page.path === path;
          const Icon = page.Icon;
          return (
            <Link
              key={page.path}
              href={page.path}
              className={current ? "here" : undefined}
              aria-current={current ? "page" : undefined}
              onClick={onPick}
            >
              <Icon />
              <span>{page.label}</span>
            </Link>
          );
        })}
      </div>
    </nav>
  );
}

export function DocsLayout({
  path,
  children,
  pager,
}: {
  path: string;
  children: ReactNode;
  pager?: ReactNode;
}) {
  const detailsRef = useRef<HTMLDetailsElement>(null);
  const current = docByPath[path];
  const mobileLabel = current ? current.label : "Docs";

  useEffect(() => {
    if (detailsRef.current) detailsRef.current.open = false;
  }, [path]);

  return (
    <div className="docs-shell">
      <details ref={detailsRef} className="docs-mobile-nav">
        <summary>
          <span>{mobileLabel}</span>
          <span className="docs-mobile-toggle">All pages</span>
        </summary>
        <div className="docs-mobile-panel">
          <SidebarNav
            path={path}
            onPick={() => {
              if (detailsRef.current) detailsRef.current.open = false;
            }}
          />
        </div>
      </details>

      <aside className="docs-side">
        <SidebarNav path={path} />
      </aside>

      <main className="docs-main">
        <article className="prose">{children}</article>
        {pager}
      </main>
    </div>
  );
}
