// Which OpenCode versions Ignition has been tested with. The baseline ships with the extension:
// nothing is fetched, and no version is ever blocked here.
export const TESTED_OPENCODE = '2.7.0';

export type Tone = 'ok' | 'info' | 'warning' | 'error' | 'neutral';

export interface Compatibility {
  state: 'verified' | 'sameLine' | 'newer' | 'older' | 'unsupported' | 'unknown';
  tone: Tone;
  title: string;
  body: string;
}

function parts(version: string): [number, number, number] | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

export function assessCompatibility(version: string | undefined, ignition: string): Compatibility {
  const running = version ? parts(version) : undefined;
  if (!version || !running) {
    return {
      state: 'unknown',
      tone: 'neutral',
      title: 'OpenCode version not available',
      body: `Latest Ignition-tested release is ${TESTED_OPENCODE}.`,
    };
  }
  const [major, minor, patch] = running;
  if (major !== 2) {
    return {
      state: 'unsupported',
      tone: 'error',
      title: `OpenCode ${version} · Unsupported OpenCode version`,
      body: 'Ignition requires OpenCode v2. Install it, or point ignition.opencodePath at a v2 executable.',
    };
  }
  const [, testedMinor, testedPatch] = parts(TESTED_OPENCODE)!;
  if (minor === testedMinor && patch === testedPatch) {
    return {
      state: 'verified',
      tone: 'ok',
      title: `OpenCode ${version} · Tested with Ignition ${ignition}`,
      body: 'Compatibility is based on ordinary use and focused checks. Coverage varies by feature.',
    };
  }
  if (minor === testedMinor) {
    return {
      state: 'sameLine',
      tone: 'info',
      title: `OpenCode ${version} · Same release line as the tested ${TESTED_OPENCODE}`,
      body: 'This exact release has not been tested. No problem is known.',
    };
  }
  const newer = minor > testedMinor;
  return {
    state: newer ? 'newer' : 'older',
    tone: 'warning',
    title: `OpenCode ${version} · ${newer ? 'Newer' : 'Older'} than Ignition's latest tested version (${TESTED_OPENCODE})`,
    body: `Connection continues normally; some features have not been verified against ${version}.`,
  };
}

export function compareVersions(a: string, b: string): number {
  const pa = parts(a);
  const pb = parts(b);
  if (!pa || !pb) return 0;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

export interface UpdateAssessment {
  restartRequired: boolean;
  updateAvailable: boolean;
  tone: Tone;
  summary: string;
}

export function assessUpdateStatus(input: {
  running?: string;
  installed?: string;
  latest?: string;
  isLocalServer: boolean;
}): UpdateAssessment {
  const { running, installed, latest, isLocalServer } = input;
  const restartRequired = !!(isLocalServer && installed && running && compareVersions(installed, running) > 0);
  const baseline = isLocalServer ? installed ?? running : running;
  const updateAvailable = !!(latest && baseline && compareVersions(latest, baseline) > 0);

  if (restartRequired) {
    return {
      restartRequired: true,
      updateAvailable,
      tone: 'warning',
      summary: `Installed OpenCode ${installed} is newer than the running server (${running}). Restart the server to use the updated version.`,
    };
  }
  if (updateAvailable) {
    return {
      restartRequired: false,
      updateAvailable: true,
      tone: 'info',
      summary: `OpenCode ${latest} is available (currently ${baseline}).`,
    };
  }
  if (latest && baseline) {
    return {
      restartRequired: false,
      updateAvailable: false,
      tone: 'neutral',
      summary: `OpenCode ${baseline} is up to date.`,
    };
  }
  return {
    restartRequired: false,
    updateAvailable: false,
    tone: 'neutral',
    summary: isLocalServer
      ? 'Release update status is unavailable.'
      : 'Connected to a non-local server; local CLI version does not apply.',
  };
}

/** What a chat says when the running OpenCode is newer than what was tested, or cannot be used. */
export function versionNote(version: string | undefined): { tone: 'info' | 'warning'; text: string } | undefined {
  const running = version ? parts(version) : undefined;
  if (!version || !running) return undefined;
  const tested = parts(TESTED_OPENCODE)!;
  const { state } = assessCompatibility(version, '');
  if (state === 'unsupported') return { tone: 'warning', text: `OpenCode ${version} is not supported. Ignition needs OpenCode v2.` };
  const newerPatch = state === 'sameLine' && running[2] > tested[2];
  if (state !== 'newer' && !newerPatch) return undefined;
  return {
    tone: newerPatch ? 'info' : 'warning',
    text: `OpenCode ${version} is newer than the ${TESTED_OPENCODE} Ignition was tested with.`,
  };
}
