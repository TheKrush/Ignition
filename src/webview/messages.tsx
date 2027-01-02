// Transcript rows.
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'preact/hooks';
import type { HostMessage, ItemView } from '../core/protocol';
import { activitySummary, responseBlocks, type Block, type TextPart, type ToolPart } from '../core/transcript';
import { Attachments } from './attachments';
import { renderMarkdown } from './markdown';
import { post } from './vscode';

let nextCopySeq = 0;
const makeCopyID = () => `copy_${++nextCopySeq}`;

function useCopyFeedback(): [boolean, (send: (copyID: string) => void) => void] {
  const [copied, setCopied] = useState(false);
  const copyID = useRef(makeCopyID());
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'copied' || message.copyID !== copyID.current) return;
      clearTimeout(timer.current);
      if (!message.ok) {
        setCopied(false);
        return;
      }
      setCopied(true);
      timer.current = setTimeout(() => setCopied(false), 1500);
    };
    window.addEventListener('message', listen);
    return () => {
      clearTimeout(timer.current);
      window.removeEventListener('message', listen);
    };
  }, []);

  return [
    copied,
    (send) => {
      copyID.current = makeCopyID();
      send(copyID.current);
    },
  ];
}

// VS Code opens clicked links itself unless the event stops here, skipping the confirmation.
function keepFromVsCode(event: Event) {
  event.preventDefault();
  event.stopPropagation();
}

function onAuxClick(event: MouseEvent) {
  if ((event.target as HTMLElement).closest('a')) keepFromVsCode(event);
}

function onContentClick(
  event: MouseEvent,
  onCopyCode: (block: HTMLElement, code: string) => void,
) {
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
    if (button.dataset.act === 'insert') {
      post({ type: 'insert', text: code });
    } else if (block) {
      onCopyCode(block, code);
    }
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
  // Each new piece of a streaming reply replaces the HTML, so chosen wrapping and active copy feedback are put back.
  const box = useRef<HTMLDivElement>(null);
  const wraps = useRef<(string | undefined)[]>([]);
  const pendingCopies = useRef(new Map<string, number>());
  const [copiedIndex, setCopiedIndex] = useState<number>();
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    const listen = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (message?.type !== 'copied') return;
      const index = pendingCopies.current.get(message.copyID);
      if (index === undefined) return;
      pendingCopies.current.delete(message.copyID);
      clearTimeout(copyTimer.current);
      if (!message.ok) {
        setCopiedIndex(undefined);
        return;
      }
      setCopiedIndex(index);
      copyTimer.current = setTimeout(() => setCopiedIndex(undefined), 1500);
    };
    window.addEventListener('message', listen);
    return () => {
      clearTimeout(copyTimer.current);
      window.removeEventListener('message', listen);
    };
  }, []);

  useLayoutEffect(() => {
    box.current?.querySelectorAll<HTMLElement>('.code').forEach((block, index) => {
      const wrap = wraps.current[index];
      if (wrap) block.dataset.wrap = wrap;
      const btn = block.querySelector<HTMLButtonElement>('button[data-act="copy"]');
      if (btn) {
        const isCopied = copiedIndex === index;
        btn.textContent = isCopied ? '✓ Copied' : 'Copy';
        btn.dataset.copied = isCopied ? 'true' : 'false';
      }
    });
  }, [html, copiedIndex]);

  const click = (event: MouseEvent) => {
    onContentClick(event, (block, code) => {
      const blocks = [...(box.current?.querySelectorAll<HTMLElement>('.code') ?? [])];
      const index = blocks.indexOf(block);
      if (index < 0) return;
      const copyID = makeCopyID();
      pendingCopies.current.set(copyID, index);
      post({ type: 'copy', text: code, copyID });
    });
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

const STATUS = { pending: '○', running: '◌', completed: '✓', error: '✕', blocked: '⊘' } as const;

function Tool({ part }: { part: ToolPart }) {
  const input = part.input;
  const file = [input.filePath, input.path, input.file].find((value) => typeof value === 'string') as string | undefined;
  const command = typeof input.command === 'string' ? input.command : undefined;
  const described = typeof input.description === 'string' && input.description ? input.description : undefined;
  const summary = file ?? [command, input.pattern, input.query, input.url, described].find((value) => typeof value === 'string');
  // The model's own words for a command never stand in for the command.
  const note = summary === command ? described : undefined;
  // A command that ended with an error code still ran, so OpenCode counts the call as completed.
  const status = part.denied ? 'blocked' : part.exit !== undefined ? 'error' : part.status;
  const verdict = part.denied === 'declined' ? 'Declined' : part.denied ? 'Blocked' : part.exit !== undefined ? `Exit code ${part.exit}` : part.status === 'error' ? 'Failed' : undefined;
  return (
    <details class={`tool ${status}`}>
      <summary title={command}>
        <span class="status" role="img" aria-label={status}>
          {STATUS[status]}
        </span>
        <b>{part.name}</b>
        {note && <span class="described">{note}</span>}
        {summary ? <span class="summary">{String(summary)}</span> : null}
        <span class="facts">
          {verdict && <span class={`badge ${part.denied ? 'blocked' : 'failed'}`}>{verdict}</span>}
          {part.result && <span>{part.result}</span>}
          {part.ms !== undefined && <span>{duration(part.ms)}</span>}
        </span>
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

function Thought({ part, final }: { part: TextPart; final: boolean }) {
  return (
    <details class="reasoning">
      <summary>{part.ms === undefined ? 'Thinking' : `Thought for ${duration(part.ms)}`}</summary>
      <Markdown text={part.text} final={final} />
    </details>
  );
}

/** One line for what was done between two pieces of the reply; collapsed by default except on failure. */
function Activity({ block }: { block: Extract<Block, { kind: 'activity' }> }) {
  const calls = block.parts.filter((part) => part.type === 'tool').length;
  const status = block.live ? 'running' : block.failed ? 'error' : calls && block.denied === calls ? 'blocked' : 'completed';
  // Once the user has opened or closed it, their choice stands across streaming updates.
  const [chosen, setChosen] = useState<boolean>();
  const open = chosen ?? block.failed > 0;
  return (
    <details class={`activity ${status}`} open={open}>
      <summary onClick={(event) => (event.preventDefault(), setChosen(!open))}>
        <span class="status" role="img" aria-label={status === 'error' ? 'failed' : status}>
          {STATUS[status]}
        </span>
        <span class="summary">
          {block.live ? 'Running · ' : ''}
          {activitySummary(block.parts, duration)}
        </span>
        {block.failed > 0 && <span class="failed">{block.failed} failed</span>}
        {block.exits > 0 && <span class="failed">{block.exits} exited with an error</span>}
        {block.denied > 0 && <span class="blocked">{block.denied} blocked</span>}
      </summary>
      <div class="steps">
        {block.parts.map((part) =>
          part.type === 'tool' ? <Tool key={part.key} part={part} /> : <Thought key={part.key} part={part} final={!block.live} />,
        )}
      </div>
    </details>
  );
}

function CopyButton({ label, onCopy }: { label: string; onCopy: (copyID: string) => void }) {
  const [copied, trigger] = useCopyFeedback();
  const title = copied ? 'Copied' : label;
  return (
    <button
      class={`icon copy ${copied ? 'copied' : ''}`}
      aria-label={title}
      title={title}
      onClick={() => trigger(onCopy)}
    >
      {copied ? (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" d="M3 8.5 6.5 12 13 4.5" />
        </svg>
      ) : (
        <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
          <path fill="none" stroke="currentColor" stroke-width="1.2" d="M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3" />
        </svg>
      )}
    </button>
  );
}

/** A failed turn, with the ways out of it. */
function Failure({ text, busy }: { text: string; busy: boolean }) {
  return (
    <div class="failure" role="group" aria-label="Turn failed">
      <div class="failure-head">
        <span class="failure-icon" aria-hidden="true">
          !
        </span>
        <b>Turn failed</b>
      </div>
      <div class="failure-body">{text}</div>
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

export function Message({ item, busy }: { item: ItemView; busy: boolean }) {
  const textRef = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [collapsible, setCollapsible] = useState(false);

  useLayoutEffect(() => {
    if (item.kind !== 'user' || expanded) return;
    const el = textRef.current;
    if (!el) return;
    setCollapsible(el.scrollHeight > el.clientHeight + 2);
  }, [item.id, item.kind === 'user' ? item.text : '', expanded]);

  if (item.kind === 'notice' && item.outcome === 'failed') return <Failure text={item.text} busy={busy} />;
  if (item.kind === 'notice' && item.recovered?.errors.length) {
    const { times, errors } = item.recovered;
    return (
      <details class="notice info recovered">
        <summary>
          {item.text}
          {times > 1 && ` · ${times} times`}
        </summary>
        {[...new Set(errors)].map((error) => (
          <div key={error}>
            {error}
            {errors.length > 1 && ` (×${errors.filter((other) => other === error).length})`}
          </div>
        ))}
      </details>
    );
  }
  if (item.kind === 'notice') return <div class={`notice ${item.tone}`}>{item.text}</div>;
  if (item.kind !== 'user') return null;
  return (
    <div class="user" role="group" aria-label="Your message">
      <div class="bubble">
        {item.files.length > 0 && <Attachments itemID={item.id} files={item.files} />}
        <div ref={textRef} class={`user-text ${expanded ? 'expanded' : 'collapsed'}`}>
          {item.text}
        </div>
        {collapsible && (
          <div class="user-toggle-row">
            <button class="link user-toggle" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
              {expanded ? 'Show less' : 'Show more'}
              <svg viewBox="0 0 16 16" width="12" height="12" aria-hidden="true">
                <path
                  fill="none"
                  stroke="currentColor"
                  stroke-width="1.5"
                  stroke-linecap="round"
                  stroke-linejoin="round"
                  d={expanded ? 'M4 10l4-4 4 4' : 'M4 6l4 4 4-4'}
                />
              </svg>
            </button>
          </div>
        )}
      </div>
      {item.text && (
        <div class="user-actions">
          <CopyButton label="Copy message" onCopy={(copyID) => post({ type: 'copy', text: item.text, copyID })} />
        </div>
      )}
    </div>
  );
}

/** The consecutive steps of one reply, read as one. */
function BookmarkIcon({ filled }: { filled: boolean }) {
  return (
    <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
      {filled ? (
        <path fill="currentColor" d="M4 2.5A1.5 1.5 0 0 1 5.5 1h5A1.5 1.5 0 0 1 12 2.5v12l-4-2.5-4 2.5v-12Z" />
      ) : (
        <path
          fill="none"
          stroke="currentColor"
          stroke-width="1.3"
          stroke-linejoin="round"
          d="M4.2 2.5A1.2 1.2 0 0 1 5.4 1.3h5.2a1.2 1.2 0 0 1 1.2 1.2v11.7L8 11.8l-3.8 2.4V2.5Z"
        />
      )}
    </svg>
  );
}

function BookmarkButton({ active, disabled, onToggle }: { active: boolean; disabled: boolean; onToggle: () => void }) {
  return (
    <button
      type="button"
      class={`link response-bookmark${active ? ' active' : ''}`}
      aria-pressed={active}
      aria-label={active ? 'Remove bookmark' : 'Bookmark response'}
      title={active ? 'Remove bookmark' : 'Bookmark response'}
      disabled={disabled}
      onClick={onToggle}
    >
      <BookmarkIcon filled={active} />
    </button>
  );
}

export function Response({
  steps,
  footer,
  took,
  busy,
  running,
  changes,
  bookmarks,
  canBookmark,
}: {
  steps: (ItemView & { kind: 'assistant' })[];
  footer: boolean;
  /** The whole response's duration, when it is known. */
  took?: number;
  busy: boolean;
  /** This reply is still being worked on. */
  running: boolean;
  /** Files this reply's turn changed. */
  changes?: number;
  bookmarks?: ReadonlySet<string>;
  canBookmark?: boolean;
}) {
  const last = steps[steps.length - 1];
  const rerouted = new Map(steps.flatMap((step) => (step.route?.requested ? [[step.route.requested, step.route.label] as const] : [])));
  return (
    <div class="assistant">
      {responseBlocks(steps, running).map((block) =>
        block.kind === 'text' ? (
          <div class="response-text-wrap" key={block.key} data-response-key={block.key}>
            <Markdown text={block.part.text} final={block.final} />
            {block.part.text.trim() && (() => {
              const sep = block.key.indexOf(':');
              const messageID = sep >= 0 ? block.key.slice(0, sep) : block.key;
              const partKey = sep >= 0 ? block.key.slice(sep + 1) : 'text:0';
              const step = steps.find((s) => s.id === messageID);
              return (
                <div class="response-actions">
                  <CopyButton label="Copy response" onCopy={(copyID) => post({ type: 'copy', text: block.part.text, copyID })} />
                  <BookmarkButton
                    active={bookmarks?.has(block.key) ?? false}
                    disabled={!canBookmark}
                    onToggle={() =>
                      post({
                        type: 'toggleBookmark',
                        key: block.key,
                        messageID,
                        partKey,
                        preview: block.part.text,
                        ...(step?.startedAt !== undefined ? { at: step.startedAt } : {}),
                      })
                    }
                  />
                </div>
              );
            })()}
          </div>
        ) : block.kind === 'activity' ? (
          <Activity key={block.key} block={block} />
        ) : (
          <Failure key={block.key} text={block.text} busy={busy} />
        ),
      )}
      {[...rerouted].map(([requested, ran]) => (
        <div class="notice error">
          Requested {requested}, but OpenCode ran {ran}.
        </div>
      ))}
      {footer && (
        <div class="footer">
          {!!changes && (
            <button class="link" title="Files changed in the last turn" onClick={() => post({ type: 'showChanges' })}>
              ±{changes} file{changes > 1 ? 's' : ''}
            </button>
          )}
          {took !== undefined && (
            <span class="took-all" title="From the first step starting to the last one finishing, including tools and waiting for you">
              {duration(took)}
            </span>
          )}
          <span class="ran" title={`Model: ${last.model.providerID}/${last.model.id}${last.model.variant ? `#${last.model.variant}` : ''}\nAgent: ${last.agent}`}>
            Model: {last.route?.label} · Agent: {last.agent}
          </span>
        </div>
      )}
    </div>
  );
}
