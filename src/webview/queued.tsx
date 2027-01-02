// A message waiting in OpenCode's inbox, drawn as the bubble it will become.
import type { InboxPending } from '../core/pending';
import { Attachments } from './attachments';
import { PendingPreview } from './pending-preview';
import { ArrowUpIcon, PencilIcon, TrashIcon } from './schedule';
import { post } from './vscode';

export function QueuedMessage({ entry, index, canSteer }: { entry: InboxPending; /** Its place, when several wait. */ index?: number; canSteer: boolean }) {
  const steer = entry.delivery === 'steer';
  return (
    <div class={`queued-message ${steer ? 'is-steer' : 'is-queue'}`} role="group" aria-label={steer ? 'Steering message' : 'Queued message'}>
      <div class="queued-bubble">
        {entry.files.length > 0 && <Attachments itemID={entry.id} files={entry.files} />}
        <PendingPreview text={entry.text} />
      </div>
      <div class="queued-foot">
        <span class="pending-actions">
          <button
            type="button"
            class="icon"
            aria-label="Cancel pending message"
            title="Cancel pending message"
            onClick={() => post({ type: 'removeQueued', id: entry.id })}
          >
            <TrashIcon />
          </button>
          <button
            type="button"
            class="icon"
            aria-label="Edit pending message"
            title="Edit pending message"
            onClick={() => post({ type: 'removeQueued', id: entry.id, restore: true })}
          >
            <PencilIcon />
          </button>
          {canSteer && !steer && (
            <button
              type="button"
              class="icon"
              aria-label="Steer now"
              title="Steer now: read it at the next step instead of after this turn"
              onClick={() => post({ type: 'promoteQueued', id: entry.id })}
            >
              <ArrowUpIcon />
            </button>
          )}
        </span>
        <span class="queued-when" title={steer ? 'Read at the next execution boundary.' : 'Queued to send after the current turn finishes.'}>
          {steer ? 'Steer · next boundary' : 'Queued · after turn'}
          {index !== undefined && ` · #${index}`}
        </span>
      </div>
    </div>
  );
}
