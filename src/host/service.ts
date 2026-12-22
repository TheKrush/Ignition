// Starts OpenCode's shared service without any path that can stop one. The SDK's `Service.ensure`
// terminates a registered service after three slow answers, so Ignition starts the service itself,
// and only when no registered process can still be there.
import { spawn } from 'node:child_process';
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
  const env = { ...process.env };
  for (const name of HOST_ONLY) delete env[name];
  const child = spawn(command[0], command.slice(1), { detached: true, windowsHide: true, stdio: 'ignore', env });
  let failure: string | undefined;
  child.once('error', () => (failure = 'Could not start OpenCode. Check ignition.opencodePath.'));
  child.once('exit', (code) => {
    // A clean exit means another service won the start.
    if (code) failure = `OpenCode's service stopped while starting (exit code ${code}).`;
  });
  child.unref();
  const deadline = Date.now() + (options.timeoutMs ?? START_TIMEOUT_MS);
  while (!signal.aborted && Date.now() < deadline) {
    const found = await discover().catch(() => undefined);
    if (found) return found;
    if (failure) throw new Error(failure);
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
  throw new Error('OpenCode did not start in time.');
}
