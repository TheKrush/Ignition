// Transcript rows.
import { useLayoutEffect, useMemo, useRef } from 'preact/hooks';
import type { ItemView } from '../core/protocol';
import type { Part, ToolPart } from '../core/transcript';
import { renderMarkdown } from './markdown';
import { post } from './vscode';

// VS Code opens clicked links itself unless the event stops here, skipping the confirmation.
function keepFromVsCode(event: Event) {
  event.preventDefault();
  event.stopPropagation();
}

function onAuxClick(event: MouseEvent) {
  if ((event.target as HTMLElement).closest('a')) keepFromVsCode(event);
}

function onContentClick(event: MouseEvent) {
  const target = event.target as HTMLElement;
  const button = target.closest('button[data-act]') as HTMLButtonElement | null;
  if (button) {
    const block = button.closest('.code') as HTMLElement | null;
    const pre = block?.querySelector('pre');
    if (button.dataset.act === 'wrap') {
      // Flip what is on screen, whatever the default made it.
      const wrapped = !!pre && getComputedStyle(pre).whiteSpace === 'pre-wrap';
      if (block) block.dataset.wrap = wrapped ? 'off' : 'on';
      button.setAttribute('aria-pressed', String(!wrapped));
      return;
    }
    const code = block?.querySelector('pre code')?.textContent ?? '';
    post({ type: button.dataset.act === 'insert' ? 'insert' : 'copy', text: code });
    return;
  }
  const link = target.closest('a');
  if (!link) return;
  keepFromVsCode(event);
  const href = link.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) post({ type: 'openLink', url: href });
  else if (href && !href.startsWith('#')) {
    post({ type: 'openFile', path: decodeURI(href).replace(/#L(\d+).*$/, ':$1') });
  }
}

export function Markdown({ text, final }: { text: string; final: boolean }) {
  // Highlighting waits for the finished text so streaming stays cheap.
  const html = useMemo(() => renderMarkdown(text, { highlight: final }), [text, final]);
  // Each new piece of a streaming reply replaces the HTML, so chosen wrapping is put back.
  const box = useRef<HTMLDivElement>(null);
  const wraps = useRef<(string | undefined)[]>([]);
  useLayoutEffect(() => {
    box.current?.querySelectorAll<HTMLElement>('.code').forEach((block, index) => {
      const wrap = wraps.current[index];
      if (wrap) block.dataset.wrap = wrap;
    });
  }, [html]);
  const click = (event: MouseEvent) => {
    onContentClick(event);
    wraps.current = [...(box.current?.querySelectorAll<HTMLElement>('.code') ?? [])].map((block) => block.dataset.wrap);
  };
  return (
    <div ref={box} class="markdown" onClick={click} onAuxClick={onAuxClick} dangerouslySetInnerHTML={{ __html: html }} />
  );
}

const duration = (ms: number) => {
  if (ms < 59_950) return `${(ms / 1000).toFixed(1)}s`;
  const seconds = Math.round(ms / 1000);
  return `${Math.floor(seconds / 60)}m ${String(seconds % 60).padStart(2, '0')}s`;
};

const STATUS = { pending: '○', running: '◌', completed: '✓', error: '✕' } as const;

function Tool({ part }: { part: ToolPart }) {
  const input = part.input;
  const file = [input.filePath, input.path, input.file].find((value) => typeof value === 'string') as string | undefined;
  const summary = file ?? [input.command, input.pattern, input.query, input.url, input.description].find((value) => typeof value === 'string');
  return (
    <details class={`tool ${part.status}`}>
      <summary>
        <span class="status" role="img" aria-label={part.status}>
          {STATUS[part.status]}
        </span>
        <b>{part.name}</b>
        {summary ? <span class="summary">{String(summary)}</span> : null}
        {part.ms !== undefined && <span class="muted took">{duration(part.ms)}</span>}
      </summary>
      {file && (
        <button class="link" onClick={() => post({ type: 'openFile', path: file })}>
          Open file
        </button>
      )}
      {Object.keys(input).length > 0 && <pre>{JSON.stringify(input, null, 2).slice(0, 4000)}</pre>}
      {part.output && <pre>{part.output}</pre>}
      {part.error && <pre class="error">{part.error}</pre>}
    </details>
  );
}

function AssistantPart({ part, final }: { part: Part; final: boolean }) {
  if (part.type === 'tool') return <Tool part={part} />;
  if (!part.text) return null;
  if (part.type === 'reasoning') {
    return (
      <details class="reasoning">
        <summary>{part.ms === undefined ? 'Thinking' : `Thought for ${duration(part.ms)}`}</summary>
        <Markdown text={part.text} final={final} />
      </details>
    );
  }
  return <Markdown text={part.text} final={final} />;
}

/** A failed turn, with the ways out of it. */
function Failure({ text, busy }: { text: string; busy: boolean }) {
  return (
    <div class="failure" role="group" aria-label="Turn failed">
      <b>Turn failed</b>
      <div>{text}</div>
      <div class="row">
        <button disabled={busy} onClick={() => post({ type: 'pickModel' })}>
          Switch Model
        </button>
        <button onClick={() => post({ type: 'showLog' })}>Show Log</button>
        <button onClick={() => post({ type: 'copyDiagnostics' })}>Copy Diagnostics</button>
      </div>
    </div>
  );
}

export function Message({ item, footer, hasText, busy }: { item: ItemView; footer: boolean; hasText: boolean; busy: boolean }) {
  if (item.kind === 'notice' && item.outcome === 'failed') return <Failure text={item.text} busy={busy} />;
  if (item.kind === 'notice') return <div class={`notice ${item.tone}`}>{item.text}</div>;
  if (item.kind === 'user') {
    return (
      <div class="user">
        <div class="user-head">
          <span>You</span>
          {item.text && (
            <button class="link user-copy" onClick={() => post({ type: 'copy', text: item.text })}>
              Copy
            </button>
          )}
        </div>
        <div class="user-text">{item.text}</div>
        {item.files.length > 0 && (
          <div class="row">
            {item.files.map((name) => (
              <span class="tag">{name}</span>
            ))}
          </div>
        )}
      </div>
    );
  }
  return (
    <div class="assistant">
      {item.parts.map((part) => (
        <AssistantPart key={part.key} part={part} final={item.done} />
      ))}
      {item.error && <Failure text={item.error} busy={busy} />}
      {item.route?.requested && (
        <div class="notice error">
          Requested {item.route.requested}, but OpenCode ran {item.route.label}.
        </div>
      )}
      {footer && (
        <div class="footer">
          {hasText && (
            <button class="link" onClick={() => post({ type: 'copyResponse', itemID: item.id })}>
              Copy response
            </button>
          )}
          <span title={`${item.model.providerID}/${item.model.id}`}>
            {item.route?.label} · {item.agent}
          </span>
        </div>
      )}
    </div>
  );
}
