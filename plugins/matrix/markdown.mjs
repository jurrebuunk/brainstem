/*
 * Markdown to the HTML subset Matrix clients render
 * (org.matrix.custom.html). No dependencies, and safe by
 * construction: all text is escaped first, only a fixed set of tags
 * is produced, and links only to http(s), mailto and matrix.to.
 *
 * Covered: fenced and inline code, headings, bold, italic,
 * strikethrough, links, bullet and numbered lists, block quotes,
 * horizontal rules, paragraphs and line breaks.
 */
export function markdownToHtml(markdown) {
  const lines =
    String(markdown ?? "").replace(/\r\n?/g, "\n").split("\n");

  const out = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];

    const fence = /^\s*(```|~~~)\s*([\w+-]*)\s*$/.exec(line);
    if (fence) {
      const code = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith(fence[1])) {
        code.push(lines[index]);
        index += 1;
      }
      index += 1;
      const language = fence[2] ? ` class="language-${escapeHtml(fence[2])}"` : "";
      out.push(`<pre><code${language}>${escapeHtml(code.join("\n"))}</code></pre>`);
      continue;
    }

    if (line.trim() === "") {
      index += 1;
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${inline(heading[2].replace(/\s+#+\s*$/, ""))}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
      out.push("<hr>");
      index += 1;
      continue;
    }

    if (/^\s*>/.test(line)) {
      const quoted = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s*>\s?/, ""));
        index += 1;
      }
      out.push(`<blockquote>${markdownToHtml(quoted.join("\n"))}</blockquote>`);
      continue;
    }

    const listItem = /^\s*([-*+]|\d+[.)])\s+/;
    if (listItem.test(line)) {
      const ordered = /^\s*\d/.test(line);
      const items = [];
      while (index < lines.length && listItem.test(lines[index]) && /^\s*\d/.test(lines[index]) === ordered) {
        let item = lines[index].replace(listItem, "");
        index += 1;
        // Indented continuation lines belong to the item.
        while (index < lines.length && /^\s{2,}\S/.test(lines[index]) && !listItem.test(lines[index])) {
          item += `\n${lines[index].trim()}`;
          index += 1;
        }
        items.push(`<li>${inline(item).replaceAll("\n", "<br>")}</li>`);
      }
      const tag = ordered ? "ol" : "ul";
      out.push(`<${tag}>${items.join("")}</${tag}>`);
      continue;
    }

    const paragraph = [];
    while (
      index < lines.length &&
      lines[index].trim() !== "" &&
      !/^(#{1,6})\s|^\s*>|^\s*(```|~~~)/.test(lines[index]) &&
      !listItem.test(lines[index])
    ) {
      paragraph.push(lines[index]);
      index += 1;
    }
    out.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
  }

  return out.join("");
}

/*
 * True when the text uses markup worth sending as HTML.
 */
export function looksLikeMarkdown(text) {
  return /(^|\n)\s*(#{1,6}\s|[-*+]\s|\d+[.)]\s|>|```|~~~)|\*\*|__|~~|`|\[[^\]]+\]\([^)]+\)|(^|[^*])\*[^*\s][^*]*\*/.test(String(text ?? ""));
}

function inline(text) {
  const codes = [];

  // Inline code first, so its contents stay literal.
  let html = escapeHtml(text).replace(/`([^`]+)`/g, (_, code) => {
    codes.push(`<code>${code}</code>`);
    return `\u0000${codes.length - 1}\u0000`;
  });

  html = html
    .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match, label, url) => {
      const href = url.replaceAll("&amp;", "&");
      return /^(https?:\/\/|mailto:|matrix:)/i.test(href)
        ? `<a href="${escapeHtml(href)}">${label}</a>`
        : match;
    })
    .replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, "<strong>$1</strong>")
    .replace(/__(?=\S)([\s\S]*?\S)__/g, "<strong>$1</strong>")
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
    .replace(/(^|[^*\w])\*(?=\S)([^*]*?\S)\*(?!\*)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?=\S)([^_]*?\S)_(?![_\w])/g, "$1<em>$2</em>");

  return html.replace(/\u0000(\d+)\u0000/g, (_, n) => codes[Number(n)]);
}

export function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
