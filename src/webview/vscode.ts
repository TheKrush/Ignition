import type { WebviewMessage } from '../core/protocol';

interface VsCodeApi {
  postMessage(message: WebviewMessage): void;
  getState(): { draft?: string; sessionID?: string } | undefined;
  setState(state: { draft?: string; sessionID?: string }): void;
}

declare function acquireVsCodeApi(): VsCodeApi;

export const vscode = acquireVsCodeApi();
export const post = (message: WebviewMessage): void => vscode.postMessage(message);
