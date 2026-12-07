import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = promisify(execFile);

const APPLESCRIPT = `
set jsB64 to "__B64__"
set jsCode to "eval(atob('" & jsB64 & "'))"
set tabFound to false
set jsError to ""
tell application "Google Chrome"
    repeat with w in windows
        repeat with t in tabs of w
            try
                if URL of t contains "music.youtube.com" then
                    set tabFound to true
                    try
                        return execute t javascript jsCode
                    on error errMsg
                        set jsError to errMsg
                    end try
                end if
            end try
        end repeat
    end repeat
end tell
if jsError is not "" then return "__YTM_JS_ERROR__" & jsError
if tabFound then return "__YTM_JS_ERROR__executing JavaScript failed"
return "__YTM_NO_TAB__"
`;

export class JSError extends Error {}

/** A JavaScript execution target on the real YouTube Music web client. */
export interface TabBackend {
  /** Evaluate an expression inside the player page. */
  js<T = unknown>(expression: string): Promise<T>;
  /** Evaluate raw JavaScript and return the stringified result. */
  raw(js: string): Promise<string>;
  /** Release any long-lived connection so the process can exit. */
  close?(): Promise<void>;
}

/** Runs JavaScript in the YouTube Music tab of the user's running Chrome. */
export class Tab implements TabBackend {
  async raw(js: string): Promise<string> {
    const b64 = Buffer.from(js, 'utf8').toString('base64');
    const script = APPLESCRIPT.replace('__B64__', b64);
    const { stdout } = await run('osascript', ['-e', script], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    const out = stdout.trim();
    if (out === '__YTM_NO_TAB__') {
      throw new JSError(
        'No YouTube Music tab. Open https://music.youtube.com in Chrome, or run with --headless.',
      );
    }
    if (out.startsWith('__YTM_JS_ERROR__')) {
      const detail = out.slice('__YTM_JS_ERROR__'.length) || 'executing JavaScript failed';
      throw new JSError(`Chrome could not run JavaScript in the YouTube Music tab: ${detail}`);
    }
    return out;
  }

  async js<T = unknown>(expression: string): Promise<T> {
    const wrapped =
      `JSON.stringify((function(){ try { return (${expression}); } ` +
      `catch(e) { return {__error: String(e && e.stack || e)}; } })())`;
    const out = await this.raw(wrapped);
    if (out === '' || out === 'missing value') return null as T;
    let value: unknown;
    try {
      value = JSON.parse(out);
    } catch {
      return out as T;
    }
    if (value && typeof value === 'object' && '__error' in value) {
      throw new JSError(String((value as Record<string, unknown>).__error));
    }
    return value as T;
  }
}
