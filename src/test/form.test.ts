import assert from 'node:assert/strict';
import { test } from 'node:test';
import { activeFields, buildAnswer, fieldError, formErrors, initialValues } from '../core/form';
import type { FormFieldView } from '../core/protocol';

const field = (extra: Partial<FormFieldView> & Pick<FormFieldView, 'key' | 'type'>): FormFieldView => extra;
const keys = (fields: FormFieldView[]) => fields.map((entry) => entry.key);

test('a condition on an unanswered field is false for both operators', () => {
  const fields = [
    field({ key: 'mode', type: 'string' }),
    field({ key: 'a', type: 'string', when: [{ key: 'mode', op: 'eq', value: 'x' }] }),
    field({ key: 'b', type: 'string', when: [{ key: 'mode', op: 'neq', value: 'x' }] }),
  ];
  assert.deepEqual(keys(activeFields(fields, initialValues(fields))), ['mode']);
  assert.deepEqual(keys(activeFields(fields, { mode: 'x', a: '', b: '' })), ['mode', 'a']);
  assert.deepEqual(keys(activeFields(fields, { mode: 'y', a: '', b: '' })), ['mode', 'b']);
});

test('conditions on a multiselect ask whether the selection includes the value', () => {
  const fields = [
    field({ key: 'tags', type: 'multiselect', options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }] }),
    field({ key: 'withA', type: 'string', when: [{ key: 'tags', op: 'eq', value: 'a' }] }),
    field({ key: 'withoutA', type: 'string', when: [{ key: 'tags', op: 'neq', value: 'a' }] }),
  ];
  assert.deepEqual(keys(activeFields(fields, { tags: ['a', 'b'], withA: '', withoutA: '' })), ['tags', 'withA']);
  assert.deepEqual(keys(activeFields(fields, { tags: ['b'], withA: '', withoutA: '' })), ['tags', 'withoutA']);
  assert.deepEqual(keys(activeFields(fields, { tags: [], withA: '', withoutA: '' })), ['tags']);
});

test('conditions compare numbers and booleans by type, and all of them must hold', () => {
  const fields = [
    field({ key: 'count', type: 'integer' }),
    field({ key: 'ok', type: 'boolean' }),
    field({
      key: 'more',
      type: 'string',
      when: [
        { key: 'count', op: 'eq', value: 3 },
        { key: 'ok', op: 'eq', value: true },
      ],
    }),
  ];
  assert.deepEqual(keys(activeFields(fields, { count: '3', ok: true, more: '' })), ['count', 'ok', 'more']);
  assert.deepEqual(keys(activeFields(fields, { count: '3', ok: false, more: '' })), ['count', 'ok']);
});

test('a field behind an inactive field is inactive, and inactive fields are not required or sent', () => {
  const fields = [
    field({ key: 'a', type: 'string' }),
    field({ key: 'b', type: 'string', required: true, when: [{ key: 'a', op: 'eq', value: 'yes' }] }),
    field({ key: 'c', type: 'string', required: true, when: [{ key: 'b', op: 'eq', value: 'z' }] }),
  ];
  const values = { a: 'no', b: 'z', c: 'q' };
  assert.deepEqual(formErrors(fields, values), {});
  assert.deepEqual(buildAnswer(fields, values), { a: 'no' });
});

test('numbers, text and selections are checked against their constraints', () => {
  assert.match(fieldError(field({ key: 'n', type: 'number', minimum: 1 }), '0') ?? '', /At least 1/);
  assert.match(fieldError(field({ key: 'n', type: 'integer' }), '1.5') ?? '', /whole number/);
  assert.match(fieldError(field({ key: 'n', type: 'number' }), 'abc') ?? '', /number/);
  assert.match(fieldError(field({ key: 's', type: 'string', maxLength: 2 }), 'abc') ?? '', /At most 2/);
  assert.match(fieldError(field({ key: 's', type: 'string', pattern: '^a+$' }), 'b') ?? '', /expected format/);
  assert.match(fieldError(field({ key: 's', type: 'string', format: 'email' }), 'nope') ?? '', /valid email/);
  assert.match(fieldError(field({ key: 'm', type: 'multiselect', options: [], minItems: 1, required: false }), ['x']) ?? '', /listed options/);
  assert.match(fieldError(field({ key: 'm', type: 'multiselect', options: [{ value: 'a', label: 'A' }], minItems: 2 }), ['a']) ?? '', /at least 2/);
  assert.match(fieldError(field({ key: 'm', type: 'multiselect', options: [{ value: 'a', label: 'A' }], maxItems: 0 }), ['a']) ?? '', /at most 0/);
  assert.equal(fieldError(field({ key: 'n', type: 'integer', minimum: 1, maximum: 3 }), '2'), undefined);
  assert.equal(fieldError(field({ key: 'o', type: 'string', options: [{ value: 'a', label: 'A' }], custom: true }), 'free'), undefined);
  assert.match(fieldError(field({ key: 'o', type: 'string', options: [{ value: 'a', label: 'A' }] }), 'free') ?? '', /listed options/);
  assert.match(fieldError(field({ key: 'r', type: 'string', required: true }), '') ?? '', /required/);
});

test('the answer holds numbers as numbers and leaves out unanswered fields', () => {
  const fields = [
    field({ key: 'n', type: 'integer' }),
    field({ key: 's', type: 'string' }),
    field({ key: 'm', type: 'multiselect', options: [{ value: 'a', label: 'A' }] }),
    field({ key: 'b', type: 'boolean' }),
    field({ key: 'link', type: 'external', url: 'https://example.com' }),
  ];
  assert.deepEqual(buildAnswer(fields, { n: '4', s: '', m: [], b: false, link: true }), { n: 4, b: false, link: true });
});

test('a step taken elsewhere must be confirmed before the answer can be sent', () => {
  const fields = [field({ key: 'link', type: 'external', url: 'https://example.com' })];
  assert.equal(initialValues(fields).link, false);
  assert.match(formErrors(fields, initialValues(fields)).link ?? '', /confirm/);
  assert.deepEqual(formErrors(fields, { link: true }), {});
  assert.deepEqual(buildAnswer(fields, { link: true }), { link: true });
});
