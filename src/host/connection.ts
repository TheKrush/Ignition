// Attaches to OpenCode's shared background service and keeps the event stream alive.
import { OpenCode } from '@opencode/client/promise';
import { Service } from '@opencode/client/service';

export type Client = ReturnType<typeof OpenCode.make>;

export interface ServerEvent {
  type: string;
  data?: any;
}

export interface ConnectionListener {
  onStatus(status: 'connecting' | 'ready' | 'error', message?: string): void;
  /** Called after every (re)connect. Events are not replayed, so state must be refetched. */
  onReady(client: Client): void;
  onEvent(event: ServerEvent): void;
}

const BACKOFF = [1000, 2000, 5000, 10000];

export class Connection {
  private abort = new AbortController();
  private stream?: AbortController;
  private wake?: () => void;
  private running = false;

  constructor(
    private readonly command: () => string,
    private readonly listener: ConnectionListener,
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

  private async loop(): Promise<void> {
    let failures = 0;
    while (!this.abort.signal.aborted) {
      this.stream = new AbortController();
      try {
        this.listener.onStatus('connecting');
        // No `version` option on purpose: with one, `ensure` would replace a running service.
        const endpoint = await Service.ensure({
          command: [this.command(), 'serve', '--service'],
          // The extension host runs on Electron; this must not leak into the service.
          env: { ELECTRON_RUN_AS_NODE: undefined } as unknown as Record<string, string>,
        });
        const client = OpenCode.make({ baseUrl: endpoint.url, headers: Service.headers(endpoint) });
        const info = await client.server.info();
        if (!info.version.startsWith('2.')) {
          throw new Error(`OpenCode ${info.version} is not supported. Ignition needs OpenCode v2.`);
        }
        let ready = false;
        for await (const event of client.event.subscribe({ signal: this.stream.signal })) {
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
          const reason = error instanceof Error ? error.message : String(error);
          this.listener.onStatus(this.stream.signal.aborted ? 'connecting' : 'error', reason);
        }
      }
      if (this.abort.signal.aborted) return;
      const delay = BACKOFF[Math.min(failures++, BACKOFF.length - 1)];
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
