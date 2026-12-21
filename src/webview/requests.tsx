// Permission requests and questions from OpenCode.
import { useEffect, useState } from 'preact/hooks';
import type { FormFieldView, FormView, PermissionView } from '../core/protocol';
import { post } from './vscode';

/** Disables a card while its reply is on the way, and enables it again if the reply fails. */
function useSent(): [boolean, (sent: boolean) => void] {
  const [sent, setSent] = useState(false);
  useEffect(() => {
    const listen = (event: MessageEvent) => event.data?.type === 'error' && setSent(false);
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);
  return [sent, setSent];
}

export function PermissionCard({ request }: { request: PermissionView }) {
  const [sent, setSent] = useSent();
  const reply = (decision: 'once' | 'always' | 'reject') => {
    setSent(true);
    post({ type: 'permissionReply', sessionID: request.sessionID, requestID: request.id, decision });
  };
  return (
    <section class="card" role="group" aria-label="Permission request">
      <div class="card-title">
        Allow <b>{request.action}</b>?
      </div>
      {request.message && <div class="muted">{request.message}</div>}
      <pre class="resources">{request.resources.join('\n')}</pre>
      {request.resources.join('\n').split('\n').length > 8 && (
        <div class="warning">This is long. Scroll the box to read all of it before allowing.</div>
      )}
      {!!request.save?.length && <div class="muted">"Always allow" saves: {request.save.join(', ')}</div>}
      <div class="row">
        <button class="primary" disabled={sent} onClick={() => reply('once')}>
          Allow once
        </button>
        <button disabled={sent} onClick={() => reply('always')}>
          Always allow
        </button>
        <button disabled={sent} onClick={() => reply('reject')}>
          Reject
        </button>
      </div>
    </section>
  );
}

type Value = string | number | boolean | string[];

function initial(field: FormFieldView): Value {
  if (field.default !== undefined) return field.default;
  if (field.type === 'boolean') return false;
  if (field.type === 'multiselect') return [];
  return '';
}

function visible(field: FormFieldView, values: Record<string, Value>): boolean {
  if (field.hidden) return false;
  return (field.when ?? []).every((rule) => (values[rule.key] === rule.value) === (rule.op === 'eq'));
}

function Field({ field, value, onChange }: { field: FormFieldView; value: Value; onChange: (value: Value) => void }) {
  const label = field.title ?? field.key;
  const text = (event: Event) => (event.target as HTMLInputElement).value;
  if (field.type === 'external') {
    return (
      <div class="field">
        <span>{label}</span>
        <button type="button" onClick={() => field.url && post({ type: 'openLink', url: field.url })}>
          Open link
        </button>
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
      </legend>
      {field.description && <div class="muted">{field.description}</div>}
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
          <span>
            {option.label}
            {option.description && <small class="muted"> {option.description}</small>}
          </span>
        </label>
      ))}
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
  const [values, setValues] = useState<Record<string, Value>>(() =>
    Object.fromEntries(form.fields.map((field) => [field.key, initial(field)])),
  );
  const [sent, setSent] = useSent();
  const shown = form.fields.filter((field) => visible(field, values));
  const missing = shown.some(
    (field) =>
      field.required &&
      field.type !== 'external' &&
      (values[field.key] === '' || (Array.isArray(values[field.key]) && !(values[field.key] as string[]).length)),
  );
  const submit = (event: Event) => {
    event.preventDefault();
    const answer: Record<string, Value> = {};
    for (const field of shown) {
      const value = values[field.key];
      if (field.type === 'external' || value === '') continue;
      answer[field.key] = field.type === 'number' || field.type === 'integer' ? Number(value) : value;
    }
    setSent(true);
    post({ type: 'formReply', sessionID: form.sessionID, formID: form.id, answer });
  };
  return (
    <form class="card" onSubmit={submit} aria-label="Question from OpenCode">
      <div class="card-title">{form.title}</div>
      {shown.map((field) => (
        <Field
          key={field.key}
          field={field}
          value={values[field.key]}
          onChange={(value) => setValues((current) => ({ ...current, [field.key]: value }))}
        />
      ))}
      <div class="row">
        <button class="primary" type="submit" disabled={sent || missing}>
          Send answer
        </button>
        <button
          type="button"
          disabled={sent}
          onClick={() => post({ type: 'formCancel', sessionID: form.sessionID, formID: form.id })}
        >
          Dismiss
        </button>
      </div>
    </form>
  );
}
