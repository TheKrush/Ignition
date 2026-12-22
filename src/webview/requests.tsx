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

export function PermissionCard({ request }: { request: PermissionView }) {
  const [note, setNote] = useState('');
  const [sent, setSent] = useSent(request.id);
  const reply = (decision: 'once' | 'session' | 'always' | 'reject', message?: string) => {
    setSent(true);
    post({ type: 'permissionReply', requestID: request.id, decision, ...(message?.trim() ? { message: message.trim() } : {}) });
  };
  return (
    <section class="card" role="group" aria-label="Permission request">
      <div class="card-title">
        Allow <b>{request.action}</b>?
      </div>
      {request.subagent && <div class="muted">Asked by a subagent working for this chat.</div>}
      {request.message && <div class="muted">{request.message}</div>}
      <pre class="resources">{request.resources.join('\n')}</pre>
      {!!request.save?.length && (
        <div class="muted">"Always allow in this project" saves: {request.save.join(', ')}</div>
      )}
      <div class="row">
        <button class="primary" disabled={sent} onClick={() => reply('once')}>
          Allow once
        </button>
        {!!request.save?.length && !request.message && (
          <button disabled={sent} title="This chat only, while you keep it" onClick={() => reply('session')}>
            Allow for this session
          </button>
        )}
        {!!request.save?.length && (
          <button disabled={sent} onClick={() => reply('always')}>
            Always allow in this project
          </button>
        )}
        <button disabled={sent} onClick={() => reply('reject', note)}>
          Deny
        </button>
      </div>
      {!!request.save?.length && !request.message && (
        <div class="muted">
          "Allow for this session" covers {request.save.join(', ')} for this chat and its subagents: Ignition answers for you.
          Remove it with "Ignition: Manage Saved Permissions".
        </div>
      )}
      <input
        type="text"
        class="note"
        aria-label="Note to OpenCode when denying"
        placeholder="Optional note: OpenCode reads it and carries on"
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
    <form class="card" onSubmit={submit} aria-label="Question from OpenCode">
      <div class="card-title">{form.title}</div>
      {form.subagent && <div class="muted">Asked by a subagent working for this chat.</div>}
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
