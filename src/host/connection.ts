// Attaches to OpenCode's shared background service and keeps the event stream alive.
import { OpenCode } from '@opencode/client/promise';
import { Service } from '@opencode/client/service';
import { classifyError, safeErrorText } from '../core/errors';
import { restartManagedService, safeToStart, startService, type Endpoint, type RestartOptions } from './service';

export type { Endpoint };

export type Client = ReturnType<typeof OpenCode.make>;

export interface ServerEvent {
  type: string;
  durable?: { seq: number };
  data?: any;
  location?: { directory?: string };
}

export interface ConnectionListener {
  onStatus(status: 'connecting' | 'ready' | 'error', message?: string): void;
  /** Called after every (re)connect. Events are not replayed, so state must be refetched. */
  onReady(client: Client): void;
  onEvent(event: ServerEvent): void;
}

const BACKOFF = [1000, 2000, 5000, 10000];
/** How long the service gets to answer `info`, and how long the event stream may stay silent (it pings every 15 s). */
const INFO_TIMEOUT_MS = 5000;
const IDLE_MS = 45_000;
/** A service is given up on only when this many probes in a row find it gone or refusing us. */
const STRIKES_BEFORE_START = 2;

class UnsupportedVersion extends Error {}
/** Already worded for the user. */
class Waiting extends Error {}

/** What the connection needs from the SDK, so tests can stand in for a real service. */
export interface ConnectionDeps {
  /** Read-only: the registered service, when it is there and healthy. Never starts or stops anything. */
  discover(): Promise<Endpoint | undefined>;
  /** True only when no registered service process can still be there. */
  safeToStart(): Promise<boolean>;
  /** Starts a service and waits for it. Never stops one. */
  start(command: string[], signal: AbortSignal): Promise<Endpoint>;
  /** Stops and starts a service Ignition itself started, once the user has confirmed it. */
  restart(command: string[], signal: AbortSignal, options: RestartOptions): Promise<Endpoint>;
  make(endpoint: Endpoint): Client;
}

export interface ConnectionOptions {
  infoTimeoutMs?: number;
  idleMs?: number;
  backoff?: number[];
}

const realDeps: ConnectionDeps = {
  discover: () => Service.discover(),
  safeToStart: () => safeToStart(),
  start: (command, signal) => startService(command, signal),
  restart: restartManagedService,
  make: (endpoint) => OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }),
};

export class Connection {
  private abort = new AbortController();
  private stream?: AbortController;
  private wake?: () => void;
  private running = false;
  /** The service this window is attached to. It is probed again before anything else is tried. */
  private endpoint?: Endpoint;
  private strikes = 0;
  /** While the service is being restarted, the loop must not start one of its own. */
  private restarting?: Promise<unknown>;

  constructor(
    private readonly command: () => string,
    private readonly listener: ConnectionListener,
    private readonly deps: ConnectionDeps = realDeps,
    private readonly options: ConnectionOptions = {},
  ) {}

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.loop();
  }

  currentEndpoint(): Endpoint | undefined {
    return this.endpoint;
  }

  /** Drops the current stream, or skips the backoff wait, and connects again. */
  retry(): void {
    this.stream?.abort();
    this.wake?.();
  }

  async restartManaged(signal?: AbortSignal): Promise<Endpoint> {
    // Checked here too: a second request must not let go of the loop the first one holds.
    if (this.restarting) throw new Error('A server restart is already in progress.');
    const combined = signal ? AbortSignal.any([this.abort.signal, signal]) : this.abort.signal;
    const run = this.deps.restart([this.command(), 'serve', '--service'], combined, { endpoint: this.endpoint });
    this.restarting = run.catch(() => undefined);
    try {
      const next = await run;
      this.endpoint = next;
      this.strikes = 0;
      this.retry();
      return next;
    } finally {
      this.restarting = undefined;
    }
  }

  dispose(): void {
    this.abort.abort();
    this.retry();
  }

  private async probe(client: Client, stream: AbortController) {
    const signal = AbortSignal.any([stream.signal, AbortSignal.timeout(this.options.infoTimeoutMs ?? INFO_TIMEOUT_MS)]);
    const info = await client.server.info({ signal });
    if (!info.version.startsWith('2.')) {
      throw new UnsupportedVersion(`OpenCode ${info.version} is not supported. Ignition needs OpenCode v2.`);
    }
    return info;
  }

  /** Uses the service that is there, and starts one only when there is none to use. */
  private async attach(stream: AbortController) {
    // A healthy registered service is used as it is, including one that replaced the last.
    const found = await this.deps.discover().catch(() => undefined);
    if (this.abort.signal.aborted) throw new Error('disposed');
    if (found) {
      // What an earlier service did says nothing about one found at another address.
      if (found.url !== this.endpoint?.url) this.strikes = 0;
      this.endpoint = found;
    }
    if (this.endpoint) {
      const client = this.deps.make(this.endpoint);
      try {
        const info = await this.probe(client, stream);
        this.strikes = 0;
        return { client, info };
      } catch (error) {
        if (error instanceof UnsupportedVersion || this.abort.signal.aborted || stream.signal.aborted) throw error;
        const kind = classifyError(error);
        // A slow or unwell answer shows it is there, so it starts the count over: such a service
        // is waited for.
        this.strikes = kind === 'unreachable' || kind === 'unauthorized' ? this.strikes + 1 : 0;
        if (this.strikes < STRIKES_BEFORE_START) {
          throw new Waiting(`Waiting for OpenCode. (${safeErrorText(error)})`);
        }
        this.endpoint = undefined;
      }
    }
    // A failed probe does not show that a service is gone, so the registered process is asked for.
    if (!(await this.deps.safeToStart())) {
      throw new Waiting(
        'OpenCode\'s service is registered but not answering. Ignition is waiting and will not stop or replace it. If it stays this way, run "opencode service status", then "opencode service start", in a terminal.',
      );
    }
    if (this.abort.signal.aborted) throw new Error('disposed');
    const endpoint = await this.deps.start([this.command(), 'serve', '--service'], this.abort.signal);
    if (this.abort.signal.aborted) throw new Error('disposed');
    // Kept before it is probed, so a slow first answer does not start another.
    this.endpoint = endpoint;
    this.strikes = 0;
    const client = this.deps.make(endpoint);
    return { client, info: await this.probe(client, stream) };
  }

  private async loop(): Promise<void> {
    const backoff = this.options.backoff ?? BACKOFF;
    let failures = 0;
    while (!this.abort.signal.aborted) {
      while (this.restarting) await this.restarting;
      if (this.abort.signal.aborted) return;
      const stream = (this.stream = new AbortController());
      let idle: ReturnType<typeof setTimeout> | undefined;
      try {
        this.listener.onStatus('connecting');
        const { client, info } = await this.attach(stream);
        let ready = false;
        // A stream that goes silent is dropped and reconnected rather than trusted forever.
        const touch = () => {
          clearTimeout(idle);
          idle = setTimeout(() => stream.abort(), this.options.idleMs ?? IDLE_MS);
        };
        touch();
        for await (const event of client.event.subscribe({ signal: stream.signal, onActivity: touch })) {
          touch();
          if (!ready) {
            ready = true;
            failures = 0;
            this.listener.onStatus('ready', info.version);
            this.listener.onReady(client);
          }
          this.listener.onEvent(event as ServerEvent);
        }
        if (!this.abort.signal.aborted) this.listener.onStatus('connecting', 'The connection closed.');
      } catch (error) {
        if (!this.abort.signal.aborted) {
          const message = error instanceof Waiting ? error.message : safeErrorText(error);
          this.listener.onStatus(stream.signal.aborted ? 'connecting' : 'error', message);
        }
      } finally {
        clearTimeout(idle);
      }
      if (this.abort.signal.aborted) return;
      const delay = backoff[Math.min(failures++, backoff.length - 1)];
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, delay);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = undefined;
    }
  }
}
