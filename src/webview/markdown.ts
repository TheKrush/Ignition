// Markdown to sanitized HTML. Raw HTML in model output is shown as text, images are
// turned into links, and DOMPurify checks the result again.
import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import { Marked } from 'marked';

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}

let highlight = true;

const marked = new Marked({
  gfm: true,
  breaks: false,
  renderer: {
    html: ({ text }) => escapeHtml(text),
    image: ({ href, text }) => `<a href="${escapeHtml(href)}">${escapeHtml(text || href)}</a>`,
    code({ text, lang }) {
      const language = (lang ?? '').trim().split(/\s+/)[0];
      const body =
        highlight && language && hljs.getLanguage(language)
          ? hljs.highlight(text, { language }).value
          : escapeHtml(text);
      return (
        `<div class="code"><div class="code-bar"><span>${escapeHtml(language || 'text')}</span>` +
        '<button type="button" data-act="copy">Copy</button>' +
        '<button type="button" data-act="insert">Insert</button></div>' +
        `<pre><code class="hljs">${body}</code></pre></div>`
      );
    },
  },
});

export function renderMarkdown(text: string, options: { highlight: boolean }): string {
  highlight = options.highlight;
  const html = marked.parse(text, { async: false });
  return DOMPurify.sanitize(html, {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'img', 'video', 'audio', 'source', 'picture'],
    FORBID_ATTR: ['style'],
  });
}
