import type { MDXContent } from "mdx/types";
import Page1 from "./01-why.mdx";
import Page2 from "./02-rules.mdx";
import Page3 from "./03-guards.mdx";
import Page4 from "./04-calling.mdx";
import Page5 from "./05-playground.mdx";

export type GuidePage = {
  number: number;
  path: string;
  label: string;
  title: string;
  Page: MDXContent;
};

export const guidePages: GuidePage[] = [
  { number: 1, path: "/", label: "Why cascade", title: "Why @convex-dev/cascade", Page: Page1 },
  { number: 2, path: "/guide/rules", label: "Declare rules", title: "Declare your rules", Page: Page2 },
  { number: 3, path: "/guide/guards", label: "Guards & Triggers", title: "Guards & Triggers", Page: Page3 },
  { number: 4, path: "/guide/calling", label: "Delete & progress", title: "Delete, progress & TTL", Page: Page4 },
  { number: 5, path: "/guide/playground", label: "Live file system", title: "Live file-system demo", Page: Page5 },
];

export const guideByPath: Record<string, GuidePage> = Object.fromEntries(
  guidePages.map((p) => [p.path, p]),
);
