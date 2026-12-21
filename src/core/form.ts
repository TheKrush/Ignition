// Rules for OpenCode questions: which fields apply, and whether an answer is acceptable.
// Mirrors the form schema in @opencode/schema: `when` conditions are ANDed, a condition on a
// multiselect asks whether the selection includes the value, an unanswered field makes the
// condition false for both operators, and inactive fields are neither required nor answerable.
import type { FormFieldView } from './protocol';

export type FormValue = string | number | boolean | string[];
export type FormValues = Record<string, FormValue>;

export function initialValue(field: FormFieldView): FormValue {
  if (field.default !== undefined) return field.default;
  // An external field is a step taken elsewhere; OpenCode requires it to be confirmed as `true`.
  if (field.type === 'boolean' || field.type === 'external') return false;
  if (field.type === 'multiselect') return [];
  return '';
}

export function initialValues(fields: FormFieldView[]): FormValues {
  return Object.fromEntries(fields.map((field) => [field.key, initialValue(field)]));
}

function answered(field: FormFieldView | undefined, value: FormValue | undefined): boolean {
  if (!field || value === undefined) return false;
  if (field.type === 'external') return value === true;
  if (Array.isArray(value)) return value.length > 0;
  return value !== '';
}

function matches(field: FormFieldView, value: FormValue, expected: string | number | boolean): boolean {
  if (Array.isArray(value)) return value.includes(String(expected));
  if (field.type === 'number' || field.type === 'integer') return Number(value) === Number(expected);
  if (field.type === 'boolean') return value === expected;
  return String(value) === String(expected);
}

/** The fields that currently apply, in order. A field is judged only against earlier active fields. */
export function activeFields(fields: FormFieldView[], values: FormValues): FormFieldView[] {
  const active: FormFieldView[] = [];
  for (const field of fields) {
    if (field.hidden) continue;
    const holds = (field.when ?? []).every((rule) => {
      const source = active.find((candidate) => candidate.key === rule.key);
      const value = values[rule.key];
      if (!source || !answered(source, value)) return false;
      const equal = matches(source, value, rule.value);
      return rule.op === 'eq' ? equal : !equal;
    });
    if (holds) active.push(field);
  }
  return active;
}

const FORMATS: Record<string, RegExp> = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  date: /^\d{4}-\d{2}-\d{2}$/,
  'date-time': /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/,
};

function textError(field: FormFieldView, text: string): string | undefined {
  if (field.minLength !== undefined && text.length < field.minLength) return `At least ${field.minLength} characters.`;
  if (field.maxLength !== undefined && text.length > field.maxLength) return `At most ${field.maxLength} characters.`;
  if (field.format === 'uri' && !URL.canParse(text)) return 'Enter a valid link.';
  const format = field.format && FORMATS[field.format];
  if (format && !format.test(text)) return `Enter a valid ${field.format}.`;
  if (field.pattern) {
    try {
      if (!new RegExp(field.pattern).test(text)) return 'This does not match the expected format.';
    } catch {
      // An unusable pattern is left for OpenCode to judge.
    }
  }
  return undefined;
}

/** Why this field's current value cannot be sent, or undefined when it can. */
export function fieldError(field: FormFieldView, value: FormValue | undefined): string | undefined {
  if (field.type === 'external') {
    return value === true ? undefined : 'Open the link, then confirm you have finished.';
  }
  if (!answered(field, value)) {
    if (field.type === 'boolean') return undefined;
    return field.required ? 'This answer is required.' : undefined;
  }
  const known = new Set(field.options?.map((option) => option.value));
  const open = !field.options || field.custom;
  switch (field.type) {
    case 'number':
    case 'integer': {
      const number = Number(value);
      if (!Number.isFinite(number)) return 'Enter a number.';
      if (field.type === 'integer' && !Number.isInteger(number)) return 'Enter a whole number.';
      if (field.minimum !== undefined && number < field.minimum) return `At least ${field.minimum}.`;
      if (field.maximum !== undefined && number > field.maximum) return `At most ${field.maximum}.`;
      return undefined;
    }
    case 'multiselect': {
      const picked = value as string[];
      if (field.minItems !== undefined && picked.length < field.minItems) return `Choose at least ${field.minItems}.`;
      if (field.maxItems !== undefined && picked.length > field.maxItems) return `Choose at most ${field.maxItems}.`;
      if (!open && picked.some((entry) => !known.has(entry))) return 'Choose from the listed options.';
      return undefined;
    }
    case 'string': {
      const text = String(value);
      if (!open && !known.has(text)) return 'Choose from the listed options.';
      return textError(field, text);
    }
    default:
      return undefined;
  }
}

export function formErrors(fields: FormFieldView[], values: FormValues): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of activeFields(fields, values)) {
    const error = fieldError(field, values[field.key]);
    if (error) errors[field.key] = error;
  }
  return errors;
}

/** Why OpenCode would refuse this answer: a field that does not apply, or a rule it breaks. */
export function answerError(fields: FormFieldView[], answer: FormValues): string | undefined {
  const known = new Set(activeFields(fields, answer).map((field) => field.key));
  if (Object.keys(answer).some((key) => !known.has(key))) return 'That answer does not match the question.';
  const [problem] = Object.entries(formErrors(fields, answer));
  return problem && `${problem[0]}: ${problem[1]}`;
}

/** The answer to send: active, answered fields only, with numbers as numbers. */
export function buildAnswer(fields: FormFieldView[], values: FormValues): FormValues {
  const answer: FormValues = {};
  for (const field of activeFields(fields, values)) {
    const value = values[field.key];
    if (value === undefined || value === '') continue;
    if (field.type === 'external' && value !== true) continue;
    if (Array.isArray(value) && !value.length) continue;
    answer[field.key] = field.type === 'number' || field.type === 'integer' ? Number(value) : value;
  }
  return answer;
}
