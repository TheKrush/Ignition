// Starts OpenCode's shared service without any path that can stop one. The SDK's `Service.ensure`
// terminates a registered service after three slow answers, so Ignition starts the service itself,
// and only when no registered process can still be there.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { uptime } from 'node:os';
import { fallback, Service } from '@opencode/client/service';

export type Endpoint = NonNullable<Awaited<ReturnType<typeof Service.discover>>>;

const START_TIMEOUT_MS = 30_000;
const SHUTDOWN_TIMEOUT_MS = 15_000;
const POLL_MS = 250;
/** Clock and uptime readings are not exact; a registration this close to boot is not called old. */
const BOOT_MARGIN_MS = 60_000;
/** Variables of the process hosting the extension that the service must not inherit. */
const HOST_ONLY = ['ELECTRON_RUN_AS_NODE', 'APPIMAGE', 'APPDIR', 'ARGV0', 'OWD', 'OPENCODE_PTY_HANDOFF'];

/** Whether a new service can be started without disturbing one that may still be there. */
export async function safeToStart(file = fallback(), upSeconds = uptime()): Promise<boolean> {
  let pid: unknown;
  try {
    const { mtimeMs } = await stat(file);
    // Written before this boot: the process it names is gone, even if its number is in use again.
    if (mtimeMs < Date.now() - upSeconds * 1000 - BOOT_MARGIN_MS) return true;
    pid = (JSON.parse(await readFile(file, 'utf8')) as { pid?: unknown } | null)?.pid;
  } catch (error) {
    // The error is dropped here: a parse error quotes the file, which holds a password.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
  if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0); // Signal 0 only asks whether the process exists.
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** A process that was started and may still become the service. */
interface Start {
  command: string;
  pid?: number;
  failure?: string;
  ended: boolean;
}

export interface ManagedService {
  pid: number;
  url: string;
  id?: string;
}

export type OwnershipStatus =
  | { kind: 'managed'; info: ManagedService }
  | { kind: 'external'; reason: string }
  | { kind: 'none'; reason: string };

export interface ServiceOwnershipStore {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

const MANAGED_KEY = 'managedService';
let pending: Start | undefined;
let managed: ManagedService | undefined;
let ownershipStore: ServiceOwnershipStore | undefined;
let restarting: Promise<Endpoint> | undefined;

export function configureServiceOwnership(store: ServiceOwnershipStore): void {
  ownershipStore = store;
}

export function resetServiceOwnershipForTest(): void {
  pending = undefined;
  managed = undefined;
  ownershipStore = undefined;
  restarting = undefined;
}

function setManaged(next: ManagedService | undefined): void {
  managed = next;
  void ownershipStore?.update(MANAGED_KEY, next);
}

/** Reads non-secret registration fields (`pid`, `url`, `id`), ignoring registrations from before this boot. */
export async function readRegistration(file = fallback(), upSeconds = uptime()): Promise<ManagedService | undefined> {
  try {
    const { mtimeMs } = await stat(file);
    if (mtimeMs < Date.now() - upSeconds * 1000 - BOOT_MARGIN_MS) return undefined;
    const raw = JSON.parse(await readFile(file, 'utf8')) as { pid?: unknown; url?: unknown; id?: unknown } | null;
    if (!raw || typeof raw.pid !== 'number' || !Number.isInteger(raw.pid) || raw.pid <= 0 || typeof raw.url !== 'string' || !raw.url) {
      return undefined;
    }
    return {
      pid: raw.pid,
      url: raw.url,
      ...(typeof raw.id === 'string' && raw.id ? { id: raw.id } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function inspectOwnership(
  endpoint?: Endpoint,
  options: { registration?: () => Promise<ManagedService | undefined> } = {},
): Promise<OwnershipStatus> {
  const reg = await (options.registration ?? (() => readRegistration()))();
  if (!reg && !endpoint) {
    return { kind: 'none', reason: 'No OpenCode server is currently connected or registered.' };
  }
  const candidate = managed ?? ownershipStore?.get<ManagedService>(MANAGED_KEY);
  if (!candidate) {
    return {
      kind: 'external',
      reason: 'This OpenCode server was not started by this Ignition profile (or was running before Ignition attached).',
    };
  }
  if (!reg || reg.pid !== candidate.pid || reg.url !== candidate.url || (candidate.id && reg.id && reg.id !== candidate.id)) {
    return {
      kind: 'external',
      reason: 'The running OpenCode server registration does not match the process started by this Ignition profile.',
    };
  }
  if (endpoint && endpoint.url !== candidate.url) {
    return {
      kind: 'external',
      reason: 'The connected OpenCode endpoint does not match the managed server started by this Ignition profile.',
    };
  }
  return { kind: 'managed', info: candidate };
}

function spawnService(command: string[]): Start {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    // The service outlives this window and runs tools, so the editor's channels stay here.
    if (HOST_ONLY.includes(name) || name.startsWith('VSCODE_')) delete env[name];
  }
  const child: ChildProcess = spawn(command[0], command.slice(1), {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
    env,
  });
  const start: Start = { command: command.join('\0'), pid: child.pid, ended: false };
  child.once('error', () => (start.failure = 'Could not start OpenCode. Check ignition.opencodePath.'));
  child.once('exit', (code) => {
    start.ended = true;
    // A clean exit means another service won the start.
    if (code) start.failure = `OpenCode's service stopped while starting (exit code ${code}).`;
  });
  child.unref();
  return start;
}

export interface StartOptions {
  discover?: () => Promise<Endpoint | undefined>;
  registration?: () => Promise<ManagedService | undefined>;
  spawn?: (command: string[]) => Start;
  timeoutMs?: number;
}

/**
 * Runs `command` as a detached service and waits until it is registered and healthy. If another
 * client started one meanwhile, OpenCode lets only one stay and that one is returned.
 */
export async function startService(command: string[], signal: AbortSignal, options: StartOptions = {}): Promise<Endpoint> {
  const discover = options.discover ?? (() => Service.discover());
  const readReg = options.registration ?? (() => readRegistration());
  // A start that has not finished is waited for again, so retries never pile processes up.
  if (!pending || pending.ended || pending.failure || pending.command !== command.join('\0')) {
    pending = (options.spawn ?? spawnService)(command);
  }
  const start = pending;
  const deadline = Date.now() + (options.timeoutMs ?? START_TIMEOUT_MS);
  while (!signal.aborted && Date.now() < deadline) {
    const found = await discover().catch(() => undefined);
    if (found) {
      const reg = await readReg().catch(() => undefined);
      if (reg && reg.url === found.url && (start.pid === undefined || reg.pid === start.pid)) {
        setManaged(reg);
      }
      return found;
    }
    if (start.failure) throw new Error(start.failure);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error('OpenCode did not start in time.');
}

export interface RestartOptions extends StartOptions {
  endpoint?: Endpoint;
  stop?: () => Promise<void>;
  safeToStart?: () => Promise<boolean>;
  shutdownTimeoutMs?: number;
}

/**
 * Stops and restarts only a server whose ownership is verified as launched by this Ignition host.
 * Refuses externally managed or ambiguously owned servers.
 */
export async function restartManagedService(
  command: string[],
  signal: AbortSignal,
  options: RestartOptions = {},
): Promise<Endpoint> {
  if (restarting) throw new Error('A server restart is already in progress.');
  const run = (async () => {
    const ownership = await inspectOwnership(options.endpoint, options);
    if (ownership.kind !== 'managed') {
      throw new Error(ownership.reason);
    }
    const stop = options.stop ?? (() => Service.stop({ file: fallback() }));
    const canStart = options.safeToStart ?? (() => safeToStart());
    await stop();
    const deadline = Date.now() + (options.shutdownTimeoutMs ?? SHUTDOWN_TIMEOUT_MS);
    while (!signal.aborted && Date.now() < deadline) {
      if (await canStart().catch(() => false)) break;
      await new Promise((resolve) => setTimeout(resolve, POLL_MS));
    }
    if (!(await canStart().catch(() => false))) {
      throw new Error('Managed OpenCode server did not shut down in time.');
    }
    setManaged(undefined);
    pending = undefined;
    return await startService(command, signal, options);
  })();
  restarting = run;
  try {
    return await run;
  } finally {
    if (restarting === run) restarting = undefined;
  }
}
