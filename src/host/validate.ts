// Everything a webview posts is untrusted input. Each message is checked and copied into a
// known shape here, so the rest of the host only ever sees well-formed messages.
import {
  MAX_ATTACHMENTS,
  MAX_DATA_URL,
  MAX_PATH,
  MAX_TEXT,
  type WebviewMessage,
} from '../core/protocol';
import { MAX_SCHEDULED_TEXT, validRepeat, validStop } from '../core/schedule';

export type Parsed = { message: WebviewMessage } | { error: string };

const NO_FIELDS = new Set([
  'ready',
  'stop',
  'cancelCongestionRecovery',
  'dismissCongestionRecovery',
  'retry',
  'pickAgent',
  'pickModel',
  'pickVariant',
  'attach',
  'mention',
  'loadEarlier',
  'showChanges',
  'compact',
  'refreshChat',
  'openChatFolder',
  'startNewChat',
  'loadOlderRecentChats',
  'listSubagents',
  'checkSubmission',
  'resendSubmission',
  'discardSubmission',
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text = (value: unknown, max: number): string | undefined =>
  typeof value === 'string' && value.length <= max ? value : undefined;

const id = (value: unknown): string | undefined => {
  const found = text(value, 200);
  return found && found.length > 0 && !/[\0-\x1f]/.test(found) ? found : undefined;
};

function answerOf(value: unknown): Record<string, string | number | boolean | string[]> | undefined {
  if (!isObject(value)) return undefined;
  const entries = Object.entries(value);
  if (entries.length > 200 || JSON.stringify(value).length > MAX_TEXT) return undefined;
  const answer: Record<string, string | number | boolean | string[]> = {};
  for (const [key, entry] of entries) {
    if (key.length > 200) return undefined;
    if (typeof entry === 'string' && entry.length <= MAX_TEXT) answer[key] = entry;
    else if (typeof entry === 'number' && Number.isFinite(entry)) answer[key] = entry;
    else if (typeof entry === 'boolean') answer[key] = entry;
    else if (
      Array.isArray(entry) &&
      entry.length <= 500 &&
      entry.every((item) => typeof item === 'string' && item.length <= 10_000)
    ) {
      answer[key] = entry as string[];
    } else return undefined;
  }
  return answer;
}

export function parseMessage(raw: unknown): Parsed {
  if (!isObject(raw) || typeof raw.type !== 'string') return { error: 'malformed message' };
  const type = raw.type;
  if (NO_FIELDS.has(type)) return { message: { type } as WebviewMessage };
  const bad = (what: string): Parsed => ({ error: `invalid ${type}: ${what}` });
  switch (type) {
    case 'send': {
      const value = text(raw.text, MAX_TEXT);
      if (value === undefined) return bad('text is too long');
      const delivery = raw.delivery === 'steer' || raw.delivery === 'queue' ? raw.delivery : undefined;
      return { message: { type, text: value, ...(delivery ? { delivery } : {}) } };
    }
    case 'setCongestionRecovery': {
      return typeof raw.enabled === 'boolean' ? { message: { type, enabled: raw.enabled } } : bad('enabled');
    }
    case 'schedulePrompt': {
      const sessionID = id(raw.sessionID);
      const value = text(raw.text, MAX_SCHEDULED_TEXT);
      const at = raw.at;
      const found = raw.id === undefined ? undefined : id(raw.id);
      const revision = id(raw.revision);
      if ((raw.sessionID !== undefined && !sessionID) || (raw.id !== undefined && (!found || !sessionID))) return bad('id');
      if (value === undefined) return bad('text is too long');
      if (typeof at !== 'number' || !Number.isSafeInteger(at)) return bad('time');
      if (found ? !revision : raw.revision !== undefined) return bad('revision');
      if (raw.repeat !== undefined && !validRepeat(raw.repeat)) return bad('interval');
      const start = raw.start;
      if (start !== undefined && (!raw.repeat || (start !== 'interval' && start !== 'available' && !(found && start === 'keep')))) return bad('start');
      if (raw.stop !== undefined && (!raw.repeat || !validStop(raw.stop))) return bad('stop marker');
      const message = { type, sessionID, text: value, at, repeat: raw.repeat, start, stop: raw.stop } as const;
      return { message: found && revision && sessionID ? { ...message, sessionID, id: found, revision } : message };
    }
    case 'editingScheduled': {
      const found = raw.id === undefined ? undefined : id(raw.id);
      if (raw.id !== undefined && !found) return bad('id');
      return { message: { type, ...(found ? { id: found } : {}) } };
    }
    case 'scheduledAction': {
      const found = id(raw.id);
      const revision = id(raw.revision);
      const action = raw.action;
      if (!found || !revision || (action !== 'sendNow' && action !== 'cancel' && action !== 'restore' && action !== 'dismiss' && action !== 'pause' && action !== 'resume')) return bad('action');
      return { message: { type, id: found, revision, action } };
    }
    case 'attachData': {
      const dataUrl = text(raw.dataUrl, MAX_DATA_URL);
      const name = text(raw.name, 1000)?.slice(0, 200);
      if (dataUrl === undefined || !dataUrl.startsWith('data:')) return bad('not a data URL or too large');
      return name === undefined ? bad('name') : { message: { type, name, dataUrl } };
    }
    case 'attachTooLarge': {
      const name = text(raw.name, 1000)?.slice(0, 200) ?? 'file';
      return { message: { type, name } };
    }
    case 'removeAttachment':
    case 'addSkill':
    case 'promoteQueued': {
      const found = id(raw.id);
      return found ? { message: { type, id: found } } : bad('id');
    }
    case 'removeQueued': {
      const found = id(raw.id);
      return found ? { message: { type, id: found, ...(raw.restore === true ? { restore: true } : {}) } } : bad('id');
    }
    case 'copy': {
      const value = text(raw.text, MAX_TEXT);
      if (value === undefined) return bad('text');
      const copyID = raw.copyID === undefined ? undefined : id(raw.copyID);
      if (raw.copyID !== undefined && !copyID) return bad('copyID');
      return { message: { type, text: value, ...(copyID ? { copyID } : {}) } };
    }
    case 'insert': {
      const value = text(raw.text, MAX_TEXT);
      return value === undefined ? bad('text') : { message: { type, text: value } };
    }
    case 'copyResponse': {
      const found = id(raw.itemID);
      if (!found) return bad('itemID');
      const copyID = raw.copyID === undefined ? undefined : id(raw.copyID);
      if (raw.copyID !== undefined && !copyID) return bad('copyID');
      return { message: { type, itemID: found, ...(copyID ? { copyID } : {}) } };
    }
    case 'openAttachment': {
      const found = id(raw.itemID);
      if (!found) return bad('itemID');
      const index = raw.index;
      return typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < MAX_ATTACHMENTS ? { message: { type, itemID: found, index } } : bad('index');
    }
    case 'loadAttachments': {
      const found = id(raw.itemID);
      return found ? { message: { type, itemID: found } } : bad('itemID');
    }
    case 'openFile': {
      const path = text(raw.path, MAX_PATH);
      return path && !path.includes('\0') ? { message: { type, path } } : bad('path');
    }
    case 'openLink': {
      const url = text(raw.url, 4000);
      if (!url || !URL.canParse(url) || !/^https?:$/.test(new URL(url).protocol)) return bad('url');
      return { message: { type, url } };
    }
    case 'permissionReply': {
      const requestID = id(raw.requestID);
      const decision = raw.decision;
      if (!requestID || (decision !== 'once' && decision !== 'session' && decision !== 'always' && decision !== 'reject')) return bad('request');
      // A note only means something with a refusal.
      const note = decision === 'reject' ? text(raw.message, 2000) : undefined;
      return { message: { type, requestID, decision, ...(note ? { message: note } : {}) } };
    }
    case 'formReply': {
      const formID = id(raw.formID);
      const answer = answerOf(raw.answer);
      return formID && answer ? { message: { type, formID, answer } } : bad('answer');
    }
    case 'formCancel': {
      const formID = id(raw.formID);
      return formID ? { message: { type, formID } } : bad('formID');
    }
    case 'renameChat': {
      const value = text(raw.title, 200);
      return value === undefined ? bad('title') : { message: { type, title: value } };
    }
    case 'listRecentChats': {
      const query = raw.query === undefined ? undefined : text(raw.query, 200);
      if (raw.query !== undefined && query === undefined) return bad('query');
      return { message: { type, ...(query !== undefined ? { query } : {}) } };
    }
    case 'draftRedelegation':
    case 'openChat': {
      const sessionID = id(raw.sessionID);
      return sessionID ? { message: { type, sessionID } } : bad('sessionID');
    }
    case 'removeBookmark':
    case 'jumpToBookmark': {
      const key = id(raw.key);
      return key ? { message: { type, key } } : bad('key');
    }
    case 'toggleBookmark': {
      const key = id(raw.key);
      const messageID = id(raw.messageID);
      const partKey = id(raw.partKey);
      const preview = text(raw.preview, MAX_TEXT);
      const at = typeof raw.at === 'number' && Number.isFinite(raw.at) ? raw.at : undefined;
      return key && messageID && partKey && preview !== undefined
        ? { message: { type, key, messageID, partKey, preview, ...(at !== undefined ? { at } : {}) } }
        : bad('bookmark');
    }
    default:
      return { error: `unknown message type` };
  }
}
