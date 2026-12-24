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
  // After an inline <code>, <pre> or <kbd>, marked marks the following text as already
  // escaped. It is model output, so escape it anyway or its tags become real elements.
  walkTokens: (token) => {
    if (token.type === 'text' && 'escaped' in token) token.escaped = false;
  },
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
        '<button type="button" data-act="wrap" title="Toggle line wrap" aria-pressed="false">Wrap</button>' +
        '<button type="button" data-act="copy" title="Copy code">Copy</button>' +
        '<button type="button" data-act="insert" title="Insert at cursor">Insert</button></div>' +
        `<pre><code class="hljs">${body}</code></pre></div>`
      );
    },
  },
});

/** Markdown as HTML, before sanitizing. */
export function markdownHtml(text: string, options: { highlight: boolean }): string {
  highlight = options.highlight;
  return marked.parse(text, { async: false });
}

export function renderMarkdown(text: string, options: { highlight: boolean }): string {
  return DOMPurify.sanitize(markdownHtml(text, options), {
    USE_PROFILES: { html: true },
    FORBID_TAGS: ['style', 'form', 'input', 'img', 'video', 'audio', 'source', 'picture'],
    FORBID_ATTR: ['style', 'hidden'],
  });
}
