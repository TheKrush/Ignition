// Attaches to OpenCode's shared background service and keeps the event stream alive.
import { OpenCode } from '@opencode/client/promise';
import { Service } from '@opencode/client/service';
import { classifyError, safeErrorText } from '../core/errors';

export type Client = ReturnType<typeof OpenCode.make>;

export interface ServerEvent {
  type: string;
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

export type Endpoint = Awaited<ReturnType<typeof Service.ensure>>;

/** What the connection needs from the SDK, so tests can stand in for a real service. */
export interface ConnectionDeps {
  ensure(options: { command: string[]; env: Record<string, string> }): Promise<Endpoint>;
  make(endpoint: Endpoint): Client;
}

export interface ConnectionOptions {
  infoTimeoutMs?: number;
  idleMs?: number;
  backoff?: number[];
}

const realDeps: ConnectionDeps = {
  ensure: (options) => Service.ensure(options),
  make: (endpoint) => OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) }),
};

export class Connection {
  private abort = new AbortController();
  private stream?: AbortController;
  private wake?: () => void;
  private running = false;
  /**
   * The service this window is attached to. While it exists, reconnecting only probes it:
   * `Service.ensure` treats three slow answers in a row as a dead service and terminates it,
   * which would kill a shared service that is merely busy.
   */
  private endpoint?: Endpoint;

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

  /** Drops the current stream, or skips the backoff wait, and connects again. */
  retry(): void {
    this.stream?.abort();
    this.wake?.();
  }

  dispose(): void {
    this.abort.abort();
    this.retry();
  }

  private async probe(client: Client, stream: AbortController) {
    const signal = AbortSignal.any([stream.signal, AbortSignal.timeout(this.options.infoTimeoutMs ?? INFO_TIMEOUT_MS)]);
    const info = await client.server.info({ signal });
    if (!info.version.startsWith('2.')) {
      throw new Error(`OpenCode ${info.version} is not supported. Ignition needs OpenCode v2.`);
    }
    return info;
  }

  /** Reuses the known service when it answers, and starts or finds one only when there is none. */
  private async attach(stream: AbortController) {
    if (this.endpoint) {
      const client = this.deps.make(this.endpoint);
      try {
        return { client, info: await this.probe(client, stream) };
      } catch (error) {
        if (this.abort.signal.aborted || stream.signal.aborted) throw error;
        const kind = classifyError(error);
        // Gone (refused, reset) or replaced (new credentials): look for the new one. Anything else
        // means it is there but slow, so it is waited for and never replaced.
        if (kind !== 'unreachable' && kind !== 'unauthorized') {
          throw new Error(`OpenCode is busy and did not answer; waiting for it. (${safeErrorText(error)})`);
        }
        this.endpoint = undefined;
      }
    }
    // No `version` option on purpose: with one, `ensure` would replace a running service.
    const endpoint = await this.deps.ensure({
      command: [this.command(), 'serve', '--service'],
      // The extension host runs on Electron; this must not leak into the service.
      env: { ELECTRON_RUN_AS_NODE: undefined } as unknown as Record<string, string>,
    });
    if (this.abort.signal.aborted) throw new Error('disposed');
    const client = this.deps.make(endpoint);
    const info = await this.probe(client, stream);
    this.endpoint = endpoint;
    return { client, info };
  }

  private async loop(): Promise<void> {
    const backoff = this.options.backoff ?? BACKOFF;
    let failures = 0;
    while (!this.abort.signal.aborted) {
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
          this.listener.onStatus(stream.signal.aborted ? 'connecting' : 'error', safeErrorText(error));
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
