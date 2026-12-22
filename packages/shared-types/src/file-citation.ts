import type { Extension as MarkdownExtension } from "mdast-util-from-markdown";
import type { Extension, State, Tokenizer } from "micromark-util-types";
import { parseCodexDirective } from "./codex-directive.js";
import { parseLocalFileUrl } from "./local-file-url.js";

declare module "micromark-util-types" {
  interface TokenTypeMap { codexFileCitation: "codexFileCitation" }
}

function citationLabel(path: string): string | undefined {
  const local = parseLocalFileUrl(path)?.path ?? (/^\/(?!\/)/.test(path) ? path : undefined);
  if (local) return local.split("/").filter(Boolean).at(-1) ?? local;
  if (!/^https?:\/\//.test(path)) return;
  let url: URL;
  try { url = new URL(path); } catch { return; }
  if (url.hostname === "docs.google.com") {
    if (url.pathname.startsWith("/document/")) return "Google 文档";
    if (url.pathname.startsWith("/spreadsheets/")) return "Google 表格";
    if (url.pathname.startsWith("/presentation/")) return "Google 幻灯片";
  }
  const name = url.pathname.split("/").at(-1);
  if (!name?.includes(".")) return url.hostname;
  try { return decodeURIComponent(name); } catch { return name; }
}

// Read the whole directive before GFM can turn just its URL into an autolink.
// A text construct naturally leaves code spans and fenced examples alone.
const prefix = ":codex-file-citation{";
const tokenize: Tokenizer = function (effects, ok, nok) {
  let offset = 0;
  let quoted = false;
  let escaped = false;
  const read: State = (code) => {
    if (code === null || code < 0) return nok(code);
    if (offset < prefix.length && code !== prefix.charCodeAt(offset)) return nok(code);
    if (offset++ === 0) effects.enter("codexFileCitation");
    effects.consume(code);
    const char = String.fromCharCode(code);
    if (escaped) escaped = false;
    else if (char === "\\") escaped = true;
    else if (char === '"') quoted = !quoted;
    else if (!quoted && char === "}") {
      effects.exit("codexFileCitation");
      return ok;
    }
    return read;
  };
  return read;
};

export const fileCitationSyntax: Extension = { text: { [prefix.charCodeAt(0)]: { tokenize } } };

export const fileCitationMarkdown: MarkdownExtension = {
  enter: {
    codexFileCitation(token) {
      const raw = this.sliceSerialize(token);
      const attrs = parseCodexDirective(raw, ":")?.attributes;
      const path = attrs?.path;
      const fallback = path && citationLabel(path);
      if (!fallback || !path || this.stack.some(node => node.type === "link" || node.type === "linkReference")) {
        this.enter({ type: "text", value: raw }, token);
        return;
      }
      const value = attrs.title?.trim() || attrs.label?.trim() || attrs.name?.trim() || fallback;
      this.enter({ type: "link", url: path, children: [{ type: "text", value }] }, token);
    },
  },
  exit: { codexFileCitation(token) { this.exit(token); } },
};
