import { execFileSync } from 'node:child_process';

const APPLESCRIPT = `
set jsB64 to "__B64__"
set jsCode to "eval(atob('" & jsB64 & "'))"
tell application "Google Chrome"
    repeat with w in windows
        repeat with t in tabs of w
            try
                if URL of t contains "music.youtube.com" then
                    return execute t javascript jsCode
                end if
            end try
        end repeat
    end repeat
end tell
return "__YTM_NO_TAB__"
`;

export class JSError extends Error {}

export class Tab {
  raw(js: string): string {
    const b64 = Buffer.from(js, 'utf8').toString('base64');
    const script = APPLESCRIPT.replace('__B64__', b64);
    const out = execFileSync('osascript', ['-e', script], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    }).trim();
    if (out === '__YTM_NO_TAB__') {
      throw new JSError(
        'No YouTube Music tab. Open https://music.youtube.com in Chrome.',
      );
    }
    return out;
  }

  js<T = unknown>(expression: string): T {
    const wrapped =
      `JSON.stringify((function(){ try { return (${expression}); } ` +
      `catch(e) { return {__error: String(e && e.stack || e)}; } })())`;
    const out = this.raw(wrapped);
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
