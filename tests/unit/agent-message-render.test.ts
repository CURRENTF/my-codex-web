import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AgentMessage } from "../../apps/web/src/components/AgentMessage";

const require = createRequire(import.meta.url);

function packageVersion(packageJsonPath: string): string {
  return (JSON.parse(readFileSync(packageJsonPath, "utf8")) as { version: string }).version;
}

function render(text: string, localImageUrls?: Record<string, string>, localPathUrls?: Record<string, string>, localPathKinds?: Record<string, "file" | "directory">) {
  return renderToStaticMarkup(createElement(AgentMessage, {
    text,
    cwd: "/home/haojitai/project",
    localImageUrls,
    localPathUrls,
    localPathKinds,
  }));
}

describe("Agent message Markdown rendering", () => {
  it("preserves Markdown heading levels", () => {
    const html = render("# 一级标题\n\n## 二级标题\n\n### 三级标题\n\n#### 四级标题\n\n##### 五级标题\n\n###### 六级标题");
    expect(html).toContain("<h1>一级标题</h1>");
    expect(html).toContain("<h2>二级标题</h2>");
    expect(html).toContain("<h3>三级标题</h3>");
    expect(html).toContain("<h4>四级标题</h4>");
    expect(html).toContain("<h5>五级标题</h5>");
    expect(html).toContain("<h6>六级标题</h6>");
  });

  it("preserves ordered, unordered, and nested list structure", () => {
    const html = render("- 一级\n  - 二级\n    1. 三级有序\n    2. 三级有序二\n- 一级二\n\n1. 有序一级\n2. 有序一级二");
    const compact = html.replace(/>\s+</g, "><").replace(/\s+(?=<)/g, "");
    expect(compact).toContain("<ul><li>一级<ul><li>二级<ol><li>三级有序</li><li>三级有序二</li></ol></li></ul></li><li>一级二</li></ul>");
    expect(compact).toContain("<ol><li>有序一级</li><li>有序一级二</li></ol>");
  });

  it("renders fenced Bash code and inline code", () => {
    const html = render("`sparse-vllm-20260727-h2o-chain-prefix-cache-merge-validation`.\n\n```bash\ngit merge --ff-only codex/chain-prefix-cache\n```");
    expect(html).toContain("<code>sparse-vllm-20260727-h2o-chain-prefix-cache-merge-validation</code>");
    expect(html).toContain('<pre><code class="language-bash">git merge --ff-only codex/chain-prefix-cache');
  });

  it("renders Mermaid fences as diagram containers and preserves Chinese labels and line breaks", () => {
    const source = 'flowchart TD\n    A["暂存区：最多 32GiB"] --> B["单个存储工作线程<br/>导入、淘汰"]';
    const html = render(`之前\n\n\`\`\`mermaid\n${source}\n\`\`\`\n\n之后`);
    expect(html).toContain('<figure class="mermaid-diagram" aria-busy="true">');
    expect(html).toContain('class="language-mermaid"');
    expect(html).toContain("暂存区：最多 32GiB");
    expect(html).toContain("&lt;br/&gt;");
    expect(html).toContain("<p>之前</p>");
    expect(html).toContain("<p>之后</p>");
    expect(html).not.toContain("<pre><figure");
  });

  it.each(["flowchart TD", "graph LR;"])("recognizes a standalone pasted %s diagram", (header) => {
    const html = render(`${header}\n    A[归档] --> B[检查]\n    B --> A`);
    expect(html).toContain('class="mermaid-diagram"');
    expect(html).toContain("A[归档] --&gt; B[检查]");
  });

  it("leaves explicitly fenced plain text and mentions of flowchart syntax as ordinary Markdown", () => {
    const html = render('使用 `flowchart TD` 声明方向。\n\n```text\nflowchart TD\nA --> B\n```');
    expect(html).not.toContain('class="mermaid-diagram"');
    expect(html).toContain('<pre><code class="language-text">flowchart TD');
  });

  it("renders inline and display math with KaTeX", () => {
    const html = render("行内公式 $H_2O$。\n\n$$\n\\operatorname{score}(q,k)=\\frac{q^\\top k}{\\sqrt{d}}\n$$");
    expect(html).toContain("katex");
    expect(html).toContain("katex-display");
    expect(html).toContain("operatorname");
  });

  it("uses KaTeX CSS from the same version as the rehype renderer", () => {
    const webRequire = createRequire(new URL("../../apps/web/src/components/AgentMessage.tsx", import.meta.url));
    const cssPackage = webRequire.resolve("katex/package.json");
    const rehypeRequire = createRequire(require.resolve("rehype-katex"));
    const rendererPackage = rehypeRequire.resolve("katex/package.json");

    expect(packageVersion(cssPackage)).toBe(packageVersion(rendererPackage));
  });

  it("renders standalone bracketed LaTeX emitted without math delimiters", () => {
    const html = render("[ \\text{replay amplification}\n\\frac{\\text{所有请求的 input tokens 总和}} {\\text{该 session 实际新增的 token 总和}} ]");
    expect(html).toContain("katex-display");
    expect(html).toContain("replay amplification");
    expect(html).toContain("mfrac");
    expect(html).not.toContain("[ ");
  });

  it("renders standard LaTeX display delimiters stored by Codex", () => {
    const html = render("\\[\n\\text{replay amplification}\n=\n\\frac{\\text{所有请求的 input tokens 总和}}\n{\\text{该 session 实际新增的 token 总和}}\n\\]");
    expect(html).toContain("katex-display");
    expect(html).toContain("replay amplification");
    expect(html).toContain("mfrac");
  });

  it("renders indented display math without swallowing adjacent list items", () => {
    const message = [
      "核心区别是：",
      "",
      "- Decode：Lq = 1，Q 维度没有并行度，所以常沿 KV 长度切分：",
      "  \\[",
      "  B \\times H \\times \\lceil L_{k,\\text{pad}} / P \\rceil",
      "  \\]",
      "  因此 graph 固定 128K、实际 40K 时会产生空 CTA 和 partial workspace。",
      "",
      "- Prefill：Lq 通常较大，天然按 Q block 并行：",
      "  \\[",
      "  \\lceil L_{q,\\max}/B_M\\rceil \\times B \\times H",
      "  \\]",
      "  每个 Q block 在 kernel 内循环实际 KV blocks，通常不需要 partial output + merge。",
    ].join("\n");
    const html = render(message);

    expect(html.match(/class="katex-display"/g)).toHaveLength(2);
    expect(html.match(/<li>/g)).toHaveLength(2);
    expect(html).toContain("因此 graph 固定 128K");
    expect(html).toContain("每个 Q block 在 kernel 内循环实际 KV blocks");
    expect(html).not.toContain("<p>B \\times H");
  });

  it("supports correctly indented dollar-delimited display math inside lists", () => {
    const html = render([
      "- Decode:",
      "  $$",
      "  B \\times H",
      "  $$",
      "  explanation",
      "",
      "- Prefill:",
      "  $$",
      "  Q \\times H",
      "  $$",
      "  explanation",
    ].join("\n"));

    expect(html.match(/class="katex-display"/g)).toHaveLength(2);
    expect(html.match(/<li>/g)).toHaveLength(2);
  });

  it("does not render raw HTML from an agent message", () => {
    const html = render('<script>alert("owned")</script><img src=x onerror=alert(1)>');
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).toContain("&lt;script&gt;");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("renders Markdown images with lazy loading and no referrer", () => {
    const html = render("![实验结果](https://example.com/result.png)");
    expect(html).toContain('href="https://example.com/result.png"');
    expect(html).toContain('src="https://example.com/result.png"');
    expect(html).toContain('loading="lazy"');
    expect(html).toContain('referrerPolicy="no-referrer"');
  });

  it("uses a server-issued URL for a local Markdown image while leaving external images unchanged", () => {
    const localPath = "/home/haojitai/output/result.png";
    const displayUrl = "/api/local-images/00000000-0000-4000-8000-000000000000/content";
    const html = render(`![local](${localPath})\n\n![external](https://example.com/result.png)`, { [localPath]: displayUrl });
    expect(html).toContain(`href="${displayUrl}"`);
    expect(html).toContain(`src="${displayUrl}"`);
    expect(html).not.toContain(`src="${localPath}"`);
    expect(html).toContain('src="https://example.com/result.png"');
  });

  it("opens a linked local image through its authenticated HTTP URL instead of code-server", () => {
    const localPath = "/home/haojitai/output/result.png";
    const pathUrl = "/api/local-paths/00000000-0000-4000-8000-000000000000/content";
    const html = render(`[打开图片](${localPath})\n\n[报告](/data2/report.md)`, undefined, { [localPath]: pathUrl });
    expect(html).toContain(`href="${pathUrl}"`);
    expect(html).toContain("/code?root=%2Fhome%2Fhaojitai%2Fproject&amp;file=");
    expect(html).toContain("%2Fdata2%2Freport.md");
  });

  it("opens a linked local directory as the Code View workspace instead of treating it as a file", () => {
    const directory = "/home/haojitai/projects/Sparse-vLLM/benchmark/analysis/deltakv";
    const html = render(`[分析目录](${directory})`, undefined, undefined, { [directory]: "directory" });
    expect(html).toContain("/code?root=%2Fhome%2Fhaojitai%2Fprojects%2FSparse-vLLM%2Fbenchmark%2Fanalysis%2Fdeltakv");
    expect(html).not.toContain("openFile=");
  });

  it.each([
    "/home/haojitai/.answer-me-with-html/pages/我们现在怎样评测-SWE-bench-Pro-V2-20261021-172331.html",
    "/data2/中文目录/报告 #1 (最终版).html",
    "/data2/literal%25E6.html",
    "/data2/invalid%ZZ.html",
  ])("opens Markdown file paths without double encoding: %s", (path) => {
    const html = render(`[查看完整流程说明](<${path}>)`);
    const href = html.match(/href="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
    const url = new URL(href, "https://codex.test");
    expect(url.pathname).toBe("/code");
    expect(url.searchParams.get("root")).toBe("/home/haojitai/project");
    // A URL-encoded percent sign denotes a literal percent, decoded only once.
    expect(url.searchParams.get("file")).toBe(path.replace("%25", "%"));
  });

  it("preserves line jumps and server path metadata for Chinese links", () => {
    const path = "/data2/中文目录/报告.html";
    const html = render(`[源码](<${path}:42>)`);
    const href = html.match(/href="([^"]+)"/)![1]!.replaceAll("&amp;", "&");
    const url = new URL(href, "https://codex.test");
    expect(url.searchParams.get("file")).toBe(path);
    expect(url.searchParams.get("line")).toBe("42");
    const directory = "/data2/中文目录";
    const directoryHtml = render(`[目录](<${directory}>)`, undefined, undefined, { [directory]: "directory" });
    const directoryUrl = new URL(directoryHtml.match(/href="([^"]+)"/)![1]!.replaceAll("&amp;", "&"), "https://codex.test");
    expect(directoryUrl.searchParams.get("root")).toBe(directory);
    expect(directoryUrl.searchParams.has("file")).toBe(false);
    const resourceUrl = "/api/local-paths/test/content";
    expect(render(`[图片](<${directory}/图片.png>)`, undefined, { [`${directory}/图片.png`]: resourceUrl })).toContain(`href="${resourceUrl}"`);
  });

  it("downloads profiler reports directly while leaving text and external links unchanged", () => {
    const html = render("[Nsight trace](/data2/trace.nsys-rep)\n\n[报告](/data2/RESULTS.md)\n\n[在线 trace](https://example.com/trace.nsys-rep)");
    expect(html).toContain('href="/api/code/download?root=%2Fhome%2Fhaojitai%2Fproject&amp;path=%2Fdata2%2Ftrace.nsys-rep"');
    expect(html).toContain('download=""');
    expect(html).toContain("下载 /data2/trace.nsys-rep");
    expect(html).toContain("/code?root=%2Fhome%2Fhaojitai%2Fproject&amp;file=%2Fdata2%2FRESULTS.md");
    expect(html).toContain('href="https://example.com/trace.nsys-rep"');
    const directory = render("[目录](/data2/archive.zip)", undefined, undefined, { "/data2/archive.zip": "directory" });
    expect(directory).not.toContain("/api/code/download");
    const unicode = render("[trace](</data2/trace 中文 #1.nsys-rep>)");
    expect(unicode).toContain("path=%2Fdata2%2Ftrace+%E4%B8%AD%E6%96%87+%231.nsys-rep");
    expect(unicode).not.toContain("%2520");
  });

  it("preserves safe external links, remote file links, and directives", () => {
    const html = render('见 [报告](/data2/report.md) 与 [文档](https://example.com/docs)。\n\n::code-comment{title="[P1] 性能实验失败会被误判" body="失败会写成 FAILED/OOM 并正常退出。" file="/home/test/run_suite.py" start=1355 end=1369 priority=1 confidence=0.99}\n::git-push{cwd="/home/haojitai/project" branch="codex/h2o"}');
    expect(html).toContain("/code?root=%2Fhome%2Fhaojitai%2Fproject&amp;file=");
    expect(html).toContain("%2Fdata2%2Freport.md");
    expect(html).toContain('href="https://example.com/docs"');
    expect(html).toContain("P1 高优先级");
    expect(html).toContain("置信度 99%");
    expect(html).toContain("/home/test/run_suite.py:1355-1369");
    expect(html).toContain("%2Fhome%2Ftest%2Frun_suite.py&amp;line=1355");
    expect(html).toContain("line=1355");
    expect(html).toContain("已推送分支");

    const citations = render(String.raw`初稿 :codex-file-citation{path="https\://docs.google.com/document/d/example/edit?usp=drivesdk&ouid=123" purpose="output"} 与 :codex-file-citation{path="/data2/报告.md"}。`);
    expect(citations).toContain('href="https://docs.google.com/document/d/example/edit?usp=drivesdk&amp;ouid=123"');
    expect(citations).toContain("Google 文档");
    expect(citations).toContain("file=%2Fdata2%2F%E6%8A%A5%E5%91%8A.md");
    expect(citations).not.toContain("codex-file-citation");
    expect(render(':codex-file-citation{path="javascript:alert(1)" purpose="output"}')).not.toContain("href=");
  });

  it("opens local files without an external editor service", () => {
    const html = renderToStaticMarkup(createElement(AgentMessage, {
      text: "[报告](/data2/report.md)",
      cwd: "/home/haojitai/project",
    }));
    expect(html).toContain("/code?root=");
    expect(html).not.toContain("vscode://");
    expect(html).not.toContain("unavailable");
  });
});
