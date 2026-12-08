import { useEffect, useState, type AnchorHTMLAttributes } from "react";

export function usePath() {
  const [path, setPath] = useState(location.pathname);
  useEffect(() => {
    const changed = () => setPath(location.pathname);
    addEventListener("popstate", changed);
    return () => removeEventListener("popstate", changed);
  }, []);
  return path;
}

export function go(href: string) {
  history.pushState(null, "", href);
  dispatchEvent(new PopStateEvent("popstate"));
  if (!href.includes("#")) {
    scrollTo(0, 0);
  } else {
    const id = href.split("#")[1];
    requestAnimationFrame(() => document.getElementById(id)?.scrollIntoView());
  }
}

export function Link({
  href = "/",
  onClick,
  ...rest
}: AnchorHTMLAttributes<HTMLAnchorElement>) {
  return (
    <a
      href={href}
      onClick={(event) => {
        onClick?.(event);
        if (
          event.defaultPrevented ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          !href.startsWith("/")
        ) {
          return;
        }
        event.preventDefault();
        go(href);
      }}
      {...rest}
    />
  );
}
