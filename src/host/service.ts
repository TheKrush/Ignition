// Starts OpenCode's shared service without any path that can stop one. The SDK's `Service.ensure`
// terminates a registered service after three slow answers, so Ignition starts the service itself,
// and only when no registered process can still be there.
import { spawn, type ChildProcess } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { uptime } from 'node:os';
import { fallback, Service } from '@opencode/client/service';

export type Endpoint = NonNullable<Awaited<ReturnType<typeof Service.discover>>>;

const START_TIMEOUT_MS = 30_000;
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
  failure?: string;
  ended: boolean;
}

let pending: Start | undefined;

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
  const start: Start = { command: command.join('\0'), ended: false };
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
  timeoutMs?: number;
}

/**
 * Runs `command` as a detached service and waits until it is registered and healthy. If another
 * client started one meanwhile, OpenCode lets only one stay and that one is returned.
 */
export async function startService(command: string[], signal: AbortSignal, options: StartOptions = {}): Promise<Endpoint> {
  const discover = options.discover ?? (() => Service.discover());
  // A start that has not finished is waited for again, so retries never pile processes up.
  if (!pending || pending.ended || pending.failure || pending.command !== command.join('\0')) {
    pending = spawnService(command);
  }
  const start = pending;
  const deadline = Date.now() + (options.timeoutMs ?? START_TIMEOUT_MS);
  while (!signal.aborted && Date.now() < deadline) {
    const found = await discover().catch(() => undefined);
    if (found) return found;
    if (start.failure) throw new Error(start.failure);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error('OpenCode did not start in time.');
}
