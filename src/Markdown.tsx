import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema } from "rehype-sanitize";
import hljs from "highlight.js/lib/core";
import javascript from "highlight.js/lib/languages/javascript";
import typescript from "highlight.js/lib/languages/typescript";
import json from "highlight.js/lib/languages/json";
import yaml from "highlight.js/lib/languages/yaml";
import xml from "highlight.js/lib/languages/xml";
import css from "highlight.js/lib/languages/css";
import bash from "highlight.js/lib/languages/bash";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import go from "highlight.js/lib/languages/go";
import markdownLang from "highlight.js/lib/languages/markdown";
import sql from "highlight.js/lib/languages/sql";
import ini from "highlight.js/lib/languages/ini";
import dockerfile from "highlight.js/lib/languages/dockerfile";
import diff from "highlight.js/lib/languages/diff";
import plaintext from "highlight.js/lib/languages/plaintext";

// Curated language set — keeps the bundle sane vs. shipping all of highlight.js.
const LANGS: Record<string, any> = {
  javascript, typescript, json, yaml, xml, css, bash, python, rust, go,
  markdown: markdownLang, sql, ini, dockerfile, diff, plaintext,
};
for (const [name, fn] of Object.entries(LANGS)) hljs.registerLanguage(name, fn);

// Sanitize schema: allow <details>/<summary> and className on code/span so our
// highlighted markup + language- fences survive.
const schema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames || []), "details", "summary"],
  attributes: {
    ...defaultSchema.attributes,
    details: [...((defaultSchema.attributes?.details as any[]) || []), "open"],
    code: [...((defaultSchema.attributes?.code as any[]) || []), "className"],
    span: [...((defaultSchema.attributes?.span as any[]) || []), "className"],
  },
};

function escapeHtml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// File-extension → highlight.js language name (for whole-file highlighting).
const EXT_LANG: Record<string, string> = {
  ts: "typescript", tsx: "typescript", js: "javascript", jsx: "javascript",
  mjs: "javascript", cjs: "javascript", json: "json", json5: "json",
  yml: "yaml", yaml: "yaml", html: "xml", htm: "xml", xml: "xml", svg: "xml",
  vue: "xml", css: "css", scss: "css", sass: "css", less: "css", sh: "bash",
  bash: "bash", zsh: "bash", fish: "bash", py: "python", rs: "rust", go: "go",
  md: "markdown", markdown: "markdown", sql: "sql", ini: "ini", toml: "ini",
  cfg: "ini", conf: "ini", env: "ini", dockerfile: "dockerfile", diff: "diff",
  patch: "diff",
};
export function langFromExt(ext: string): string | undefined {
  return EXT_LANG[ext.toLowerCase()];
}

// Highlight a code string to HTML (hljs escapes the content itself).
export function highlightToHtml(code: string, lang?: string): string {
  try {
    if (lang && hljs.getLanguage(lang)) return hljs.highlight(code, { language: lang }).value;
    return hljs.highlightAuto(code).value;
  } catch {
    return escapeHtml(code);
  }
}

const components = {
  code({ node, className, children, ...props }: any) {
    void node;
    const text = String(children ?? "").replace(/\n$/, "");
    const m = /language-([\w-]+)/.exec(className || "");
    const isBlock = !!m || text.includes("\n");
    if (!isBlock) return <code {...props}>{children}</code>; // inline code
    return <code className="hljs" dangerouslySetInnerHTML={{ __html: highlightToHtml(text, m?.[1]) }} />;
  },
};

export default function Markdown({ children }: { children: string }) {
  return (
    <ReactMarkdown
      remarkPlugins={[remarkGfm]}
      rehypePlugins={[rehypeRaw, [rehypeSanitize, schema]]}
      components={components}
    >
      {children}
    </ReactMarkdown>
  );
}
