import type { ComponentType } from "react";
import type { MDXContent } from "mdx/types";
import OverviewPage from "./guide/01-why.mdx";
import RulesPage from "./guide/02-rules.mdx";
import GuardsPage from "./guide/03-guards.mdx";
import CallingPage from "./guide/04-calling.mdx";
import {
  BoltIcon,
  BotIcon,
  BranchIcon,
  CodeIcon,
  HomeIcon,
  LayersIcon,
  ShieldIcon,
} from "./Icons";
import ApiPage from "./reference/api.mdx";
import LlmsPage from "./reference/llms.mdx";
import DesignPage from "./reference/design.mdx";

export type DocPage = {
  path: string;
  label: string;
  title: string;
  Icon: ComponentType;
  Page: MDXContent;
};

export const docPages: DocPage[] = [
  { path: "/", label: "Overview", title: "Overview", Icon: HomeIcon, Page: OverviewPage },
  { path: "/rules", label: "Rules", title: "Declare rules", Icon: BranchIcon, Page: RulesPage },
  { path: "/guards", label: "Guards, Triggers & ESLint", title: "Guards, Triggers & ESLint", Icon: ShieldIcon, Page: GuardsPage },
  { path: "/calling", label: "Calling, React & TTL", title: "Calling, React & TTL", Icon: BoltIcon, Page: CallingPage },
  { path: "/api", label: "API Reference", title: "API Reference", Icon: CodeIcon, Page: ApiPage },
  { path: "/llms", label: "Agent (llms.txt)", title: "Agent instructions (llms.txt)", Icon: BotIcon, Page: LlmsPage },
  { path: "/design", label: "Architecture & Scale", title: "Architecture & Design", Icon: LayersIcon, Page: DesignPage },
];

export const docByPath: Record<string, DocPage> = Object.fromEntries(
  docPages.map((p) => [p.path, p]),
);

const LEGACY_REDIRECTS: Record<string, string> = {
  "/guide/rules": "/rules",
  "/guide/guards": "/guards",
  "/guide/calling": "/calling",
  "/guide/playground": "/playground",
  "/eslint": "/guards",
};

export function resolveLegacyPath(path: string): string | null {
  return LEGACY_REDIRECTS[path] ?? null;
}
