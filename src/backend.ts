/**
 * A JavaScript execution target on the YouTube Music web client. The player is
 * always driven over the Chrome DevTools Protocol: either the persistent
 * headless player or another CDP page (used by sync to push into Chrome).
 */
export interface TabBackend {
  /** Evaluate an expression inside the player page. */
  js<T = unknown>(expression: string): Promise<T>;
  /** Evaluate raw JavaScript and return the stringified result. */
  raw(js: string): Promise<string>;
  /** Release any long-lived connection so the process can exit. */
  close?(): Promise<void>;
}

export class JSError extends Error {}
