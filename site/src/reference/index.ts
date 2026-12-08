import type { MDXContent } from "mdx/types";
import ApiPage from "./api.mdx";
import DesignPage from "./design.mdx";
import EslintPage from "./eslint.mdx";
import LlmsPage from "./llms.mdx";

export type RefPage = {
  title: string;
  Page: MDXContent;
};

export const referencePages: Record<string, RefPage> = {
  "/llms": { title: "llms.txt (for agents)", Page: LlmsPage },
  "/api": { title: "API reference", Page: ApiPage },
  "/eslint": { title: "ESLint plugin", Page: EslintPage },
  "/design": { title: "Architecture & scale", Page: DesignPage },
};
