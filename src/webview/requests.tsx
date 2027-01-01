// Permission requests and questions from OpenCode.
import { useEffect, useState } from 'preact/hooks';
import { activeFields, buildAnswer, formErrors, initialValues, type FormValue } from '../core/form';
import type { FormFieldView, FormView, PermissionView } from '../core/protocol';
import { post } from './vscode';

/** Disables a card while its reply is on the way, and enables it again only if that reply failed. */
function useSent(requestID: string): [boolean, (sent: boolean) => void] {
  const [sent, setSent] = useState(false);
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      const { type, requestID: id } = event.data ?? {};
      if ((type === 'error' || type === 'unanswered') && id === requestID) setSent(false);
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, [requestID]);
  return [sent, setSent];
}

function ObservedAge({ firstSeen }: { firstSeen: number }) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - firstSeen) / 1000));
  const age = seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  return <span class="muted card-meta">Seen here {age} ago</span>;
}

export function PermissionCard({ request }: { request: PermissionView }) {
  const [note, setNote] = useState('');
  const [sent, setSent] = useSent(request.id);
  const [expanded, setExpanded] = useState(false);
  const commandText = request.resources.join('\n');
  const longCommand = commandText.length > 360 || request.resources.length > 6;
  const reply = (decision: 'once' | 'session' | 'always' | 'reject', message?: string) => {
    setSent(true);
    post({ type: 'permissionReply', requestID: request.id, decision, ...(message?.trim() ? { message: message.trim() } : {}) });
  };
  return (
    <section class="card permission-card" role="group" aria-label="Permission request">
      <div class="card-head">
        <span class="card-badge">Approval required</span>
        <b class="card-title">{request.action}</b>
        {request.firstSeen !== undefined && <ObservedAge firstSeen={request.firstSeen} />}
      </div>
      {request.subagent && <div class="muted card-meta">Asked by a subagent working for this chat.</div>}
      {request.toolSource && <div class="muted card-meta">Requested by a tool call.</div>}
      {request.message && <div class="card-desc">{request.message}</div>}
      <div class="muted card-meta">Allow once approves this request and its associated resources:</div>
      <pre class={`resources ${longCommand && !expanded ? 'clipped' : ''}`}>{commandText}</pre>
      {request.resources.length > 1 && <div class="muted card-meta">OpenCode does not identify which individual resource required approval.</div>}
      {longCommand && (
        <div class="card-expand-row">
          <button type="button" class="link" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
            {expanded ? 'Show less' : 'Show all resources'}
          </button>
        </div>
      )}
      <div class="row card-actions">
        <button class="primary" disabled={sent} onClick={() => reply('once')}>
          Allow once
        </button>
        {!!request.save?.length && !request.message && !request.required && (
          <button disabled={sent} onClick={() => reply('session')}>
            Allow for this session
          </button>
        )}
        {!!request.save?.length && (
          <button
            disabled={sent}
            onClick={() => reply('always')}
          >
            Always allow in this project
          </button>
        )}
        <button disabled={sent} onClick={() => reply('reject', note)}>
          Deny
        </button>
      </div>
      {!!request.save?.length && (
        <div class="muted card-meta">
          Patterns for a remembered allowance: {request.save.join(', ')}.{' '}
          {!request.message && !request.required
            ? 'For this session, Ignition answers matching requests for this chat and its subagents. Always allow saves the patterns for the project. Remove either with "Ignition: Manage Saved Permissions".'
            : 'Always allow saves these patterns for the project.'}
        </div>
      )}
      <input
        type="text"
        class="note"
        aria-label="Note to OpenCode when denying"
        placeholder="Optional guidance when denying (OpenCode reads it and carries on)"
        maxLength={2000}
        value={note}
        onInput={(event) => setNote((event.target as HTMLInputElement).value)}
      />
    </section>
  );
}

type Value = FormValue;

function Field({ field, value, onChange }: { field: FormFieldView; value: Value; onChange: (value: Value) => void }) {
  const label = field.title ?? field.key;
  const text = (event: Event) => (event.target as HTMLInputElement).value;
  if (field.type === 'external') {
    return (
      <div class="field">
        <span>{label}</span>
        {field.description && <div class="muted">{field.description}</div>}
        <button type="button" onClick={() => field.url && post({ type: 'openLink', url: field.url })}>
          Open link
        </button>
        <label class="option">
          <input type="checkbox" checked={value === true} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
          <span>I have finished this step</span>
        </label>
      </div>
    );
  }
  if (field.type === 'boolean') {
    return (
      <label class="option">
        <input type="checkbox" checked={value === true} onChange={(e) => onChange((e.target as HTMLInputElement).checked)} />
        <span>{label}</span>
      </label>
    );
  }
  const picked = Array.isArray(value) ? value : [value];
  const known = new Set(field.options?.map((option) => option.value));
  return (
    <fieldset class="field">
      <legend>
        {label}
        {field.required ? ' *' : ''}
        {field.options?.length ? (
          <small class="muted field-kind">{field.type === 'multiselect' ? ' · Choose any' : ' · Choose one'}</small>
        ) : null}
      </legend>
      {field.description && <div class="muted field-desc">{field.description}</div>}
      <div class="options-list">
      {field.options?.map((option) => (
        <label class="option" key={option.value}>
          <input
            type={field.type === 'multiselect' ? 'checkbox' : 'radio'}
            name={field.key}
            checked={picked.includes(option.value)}
            onChange={(e) => {
              if (field.type !== 'multiselect') return onChange(option.value);
              const rest = (value as string[]).filter((entry) => entry !== option.value);
              onChange((e.target as HTMLInputElement).checked ? [...rest, option.value] : rest);
            }}
          />
          <span class="option-body">
            <span class="option-label">{option.label}</span>
            {option.description && <small class="muted option-desc">{option.description}</small>}
          </span>
        </label>
      ))}
      </div>
      {(!field.options || field.custom) && (
        <input
          {...({ type: field.type === 'number' || field.type === 'integer' ? 'number' : 'text' } as { type: 'text' })}
          aria-label={label}
          placeholder={field.options ? 'Or type your own answer' : field.placeholder}
          value={String(picked.find((entry) => !known.has(String(entry))) ?? '')}
          onInput={(event) => {
            if (field.type !== 'multiselect') return onChange(text(event));
            const chosen = (value as string[]).filter((entry) => known.has(entry));
            onChange(text(event) ? [...chosen, text(event)] : chosen);
          }}
        />
      )}
    </fieldset>
  );
}

export function FormCard({ form }: { form: FormView }) {
  const [values, setValues] = useState<Record<string, Value>>(() => initialValues(form.fields));
  const [sent, setSent] = useSent(form.id);
  const [touched, setTouched] = useState(false);
  const shown = activeFields(form.fields, values);
  const errors = formErrors(form.fields, values);
  const invalid = Object.keys(errors).length > 0;
  const submit = (event: Event) => {
    event.preventDefault();
    setTouched(true);
    if (invalid || sent) return;
    setSent(true);
    post({ type: 'formReply', formID: form.id, answer: buildAnswer(form.fields, values) });
  };
  return (
    <form class="card question-card" onSubmit={submit} aria-label="Question from OpenCode">
      <div class="card-head">
        <span class="card-badge">Waiting for your answer</span>
        <b class="card-title">{form.title}</b>
      </div>
      {form.subagent && <div class="muted card-meta">Asked by a subagent working for this chat.</div>}
      {shown.map((field) => (
        <div key={field.key}>
          <Field
            field={field}
            value={values[field.key]}
            onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
          />
          {touched && errors[field.key] && <div class="warning" role="alert">{errors[field.key]}</div>}
        </div>
      ))}
      <div class="row">
        <button class="primary" type="submit" disabled={sent}>
          Send answer
        </button>
        <button
          type="button"
          disabled={sent}
          onClick={() => {
            setSent(true);
            post({ type: 'formCancel', formID: form.id });
          }}
        >
          Dismiss
        </button>
      </div>
    </form>
  );
}
