import { useEffect, useRef, type ReactNode } from "react";
import { guideByPath, guidePages } from "./guide/pages";
import { referencePages } from "./reference";
import { Link } from "./router";

function SidebarNav({ path, onPick }: { path: string; onPick?: () => void }) {
  const currentGuide = guideByPath[path];
  return (
    <nav className="docs-nav" aria-label="Documentation">
      <div className="docs-nav-group">
        <div className="docs-nav-heading">
          Guide <span className="side-who">(for humans)</span>
        </div>
        <ol className="docs-steps">
          {guidePages.map((page) => {
            const current = page.path === path;
            const done = currentGuide ? page.number < currentGuide.number : false;
            return (
              <li
                key={page.path}
                className={current ? "now" : done ? "done" : undefined}
              >
                <Link
                  href={page.path}
                  aria-current={current ? "page" : undefined}
                  onClick={onPick}
                >
                  <span className="nav-n">{page.number}</span>
                  <span>{page.label}</span>
                </Link>
              </li>
            );
          })}
        </ol>
      </div>

      <div className="docs-nav-group">
        <div className="docs-nav-heading">
          Reference <span className="side-who">(for agents)</span>
        </div>
        <div className="ref-nav">
          {Object.entries(referencePages).map(([href, { title }]) => (
            <Link
              key={href}
              href={href}
              className={path === href ? "here" : undefined}
              aria-current={path === href ? "page" : undefined}
              onClick={onPick}
            >
              {title}
            </Link>
          ))}
        </div>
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
  const currentGuide = guideByPath[path];
  const currentRef = referencePages[path];
  const mobileLabel = currentGuide
    ? `${currentGuide.number}. ${currentGuide.label}`
    : currentRef
      ? currentRef.title
      : "Guide";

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
