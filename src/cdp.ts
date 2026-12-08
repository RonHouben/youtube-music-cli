import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, openSync, closeSync, existsSync, readlinkSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { JSError, type TabBackend } from './bridge.js';
import { readChromeCookies } from './chrome-cookies.js';

export const CHROME =
  process.env.YTM_CHROME ??
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

export const HEADLESS_PORT = Number(process.env.YTM_HEADLESS_PORT ?? 9333);
export const HEADLESS_PROFILE =
  process.env.YTM_HEADLESS_PROFILE ??
  join(homedir(), 'Library/Application Support/ytm/headless');

const BASE = `http://127.0.0.1:${HEADLESS_PORT}`;
const MUSIC_URL = 'https://music.youtube.com/';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function getJsonAt(port: number, path: string, timeoutMs = 1500): Promise<any | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}${path}`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function getJson(path: string, timeoutMs = 1500): Promise<any | null> {
  return await getJsonAt(HEADLESS_PORT, path, timeoutMs);
}

/** Pick a free loopback port before launching a second Chrome. */
export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const address = srv.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

interface Pending {
  ok: (value: any) => void;
  bad: (err: Error) => void;
  timer: NodeJS.Timeout;
}

/** Minimal Chrome DevTools Protocol client over the built-in WebSocket. */
export class Cdp {
  private ws!: WebSocket;
  private nextId = 0;
  private pending = new Map<number, Pending>();

  private constructor() {}

  static async connect(wsUrl: string): Promise<Cdp> {
    const cdp = new Cdp();
    cdp.ws = new WebSocket(wsUrl);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP connect timeout')), 5000);
      cdp.ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      cdp.ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('CDP connection failed'));
      };
    });
    cdp.ws.onmessage = (event) => {
      let msg: any;
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id !== 'number') return;
      const pending = cdp.pending.get(msg.id);
      if (!pending) return;
      cdp.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) pending.bad(new Error(msg.error.message ?? 'CDP error'));
      else pending.ok(msg.result);
    };
    cdp.ws.onclose = () => {
      for (const p of cdp.pending.values()) {
        clearTimeout(p.timer);
        p.bad(new Error('CDP connection closed'));
      }
      cdp.pending.clear();
    };
    return cdp;
  }

  send(method: string, params: Record<string, unknown> = {}, timeoutMs = 20000): Promise<any> {
    const id = ++this.nextId;
    return new Promise((ok, bad) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        bad(new Error(`CDP ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { ok, bad, timer });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        bad(e instanceof Error ? e : new Error(String(e)));
      }
    });
  }

  /** Evaluate an expression in the page and return its value. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', {
      expression:
        `(function(){ try { return (${expression}); } ` +
        `catch(e) { return {__error: String(e && e.stack || e)}; } })()`,
      returnByValue: true,
      awaitPromise: true,
      userGesture: true,
    });
    if (result.exceptionDetails) {
      throw new JSError(result.exceptionDetails.text ?? 'evaluation failed');
    }
    const value = result.result?.value;
    if (value && typeof value === 'object' && '__error' in value) {
      throw new JSError(String((value as Record<string, unknown>).__error));
    }
    return value as T;
  }

  close() {
    try {
      this.ws.close();
    } catch {
      /* ignore */
    }
  }
}

async function browserVersion(): Promise<any | null> {
  return getJson('/json/version');
}

async function browserVersionAt(port: number): Promise<any | null> {
  return getJsonAt(port, '/json/version');
}

/**
 * True when a Chrome process is using this user-data-dir. Chrome's
 * SingletonLock points at "<host>-<pid>", but the browser's main process does
 * not repeat the default profile path on its command line, so the lock is not
 * enough on its own.
 */
export function chromeDirInUse(userDataDir: string): boolean {
  const lock = join(userDataDir, 'SingletonLock');
  if (existsSync(lock)) {
    try {
      const target = readlinkSync(lock);
      const pid = Number(/-(\d+)$/.exec(target)?.[1]);
      if (pid > 0) {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          /* stale lock */
        }
      }
    } catch {
      /* not a symlink: fall through to the process table */
    }
  }

  const normalize = (value: string) => value.replace(/\/+$/, '');
  const wanted = normalize(userDataDir);
  let table = '';
  try {
    table = spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout ?? '';
  } catch {
    return false;
  }
  for (const line of table.split('\n')) {
    if (!line.includes('Google Chrome.app/Contents/MacOS/Google Chrome')) continue;
    if (line.includes('--type=') || line.includes('--headless')) continue;
    const match = /--user-data-dir=(?:"([^"]+)"|(\S+))/.exec(line);
    const dir = match ? (match[1] ?? match[2]) : defaultChromeUserDataDir();
    if (normalize(dir) === wanted) return true;
  }
  return false;
}

function defaultChromeUserDataDir(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'Google', 'Chrome')
    : join(homedir(), '.config', 'google-chrome');
}

/** ytm's own state directory, kept out of the Chrome profile. */
function ytmStateDir(): string {
  return process.platform === 'darwin'
    ? join(homedir(), 'Library', 'Application Support', 'ytm')
    : join(process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'), 'ytm');
}

async function launchBrowser(): Promise<string> {
  const info = await browserVersion();
  if (info) return info.Browser ?? 'Chrome';

  mkdirSync(HEADLESS_PROFILE, { recursive: true });
  const logPath = join(HEADLESS_PROFILE, 'chrome.log');
  const log = openSync(logPath, 'a');
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${HEADLESS_PORT}`,
      `--user-data-dir=${HEADLESS_PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-service-autorun',
      '--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--lang=en-US',
      '--window-size=1280,900',
    ],
    { detached: true, stdio: ['ignore', 'ignore', log] },
  );
  child.unref();
  closeSync(log);

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    await sleep(150);
    const up = await browserVersion();
    if (up) return up.Browser ?? 'Chrome';
    if (child.exitCode != null) {
      throw new Error(
        `Headless Chrome exited with code ${child.exitCode}. See ${logPath} ` +
          `(is ${CHROME} a valid Chrome install?)`,
      );
    }
  }
  throw new Error(`Headless Chrome did not expose port ${HEADLESS_PORT} in time`);
}

async function pickTarget(): Promise<{ id: string; ws: string; url: string }> {
  const list: any[] = (await getJson('/json/list')) ?? [];
  const existing = list.find(
    (t) => t.type === 'page' && String(t.url).includes('music.youtube.com'),
  );
  if (existing) {
    return {
      id: existing.id,
      ws: existing.webSocketDebuggerUrl,
      url: existing.url,
    };
  }
  const created = await fetch(`${BASE}/json/new?${encodeURIComponent('about:blank')}`, {
    method: 'PUT',
  }).then((r) => (r.ok ? r.json() : null));
  if (!created?.webSocketDebuggerUrl) {
    throw new Error('Could not open a page in headless Chrome');
  }
  return { id: created.id, ws: created.webSocketDebuggerUrl, url: created.url ?? '' };
}

export function buildUserAgent(browser: string) {
  const version = (browser.split('/')[1] ?? '0').trim();
  const major = version.split('.')[0] || '0';
  const platform =
    process.platform === 'darwin' ? 'Macintosh; Intel Mac OS X 10_15_7' : 'X11; Linux x86_64';
  const platformName = process.platform === 'darwin' ? 'macOS' : 'Linux';
  return {
    userAgent:
      `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) ` +
      `Chrome/${version} Safari/537.36`,
    acceptLanguage: 'en-US,en;q=0.9',
    platform: process.platform === 'darwin' ? 'MacIntel' : 'Linux x86_64',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: major },
        { brand: 'Google Chrome', version: major },
        { brand: 'Not?A_Brand', version: '24' },
      ],
      fullVersion: version,
      platform: platformName,
      platformVersion: '15.0.0',
      architecture: process.arch === 'arm64' ? 'arm' : 'x86',
      model: '',
      mobile: false,
    },
  };
}

async function waitFor(cdp: Cdp, js: string, timeoutMs = 30000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (await cdp.evaluate<boolean>(js)) return true;
    } catch {
      /* context may be mid-navigation */
    }
    await sleep(300);
  }
  return false;
}

/**
 * `ytcfg.LOGGED_IN` alone can stay true after a session dies ("signed out on a
 * different tab"), which made the player look ready while it played the
 * signed-out, ad-supported stream. Require the sign-back-in notice to be absent.
 */
const SIGNED_IN_JS =
  "(Boolean(window.ytcfg&&ytcfg.get&&ytcfg.get('LOGGED_IN'))" +
  " && ytcfg.get('SESSION_INDEX')!==undefined && ytcfg.get('SESSION_INDEX')!==''" +
  " && !(document.body&&document.body.textContent||'').includes('Sign back in'))";

async function injectCookies(cdp: Cdp): Promise<number> {
  const cookies = readChromeCookies();
  if (!cookies.length) {
    throw new Error(
      'No YouTube cookies found in Chrome. Sign in to https://music.youtube.com in Chrome once.',
    );
  }
  const payload = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path ?? '/',
    secure: c.secure ?? true,
    httpOnly: c.httpOnly ?? true,
    ...(c.expires ? { expires: c.expires } : {}),
    ...(c.sameSite ? { sameSite: c.sameSite } : {}),
  }));
  // Chrome keeps the consent marker on .google.com, which is not imported; a
  // fresh profile without it lands on consent.youtube.com instead of the player.
  if (!cookies.some((c) => c.name === 'SOCS' || c.name === 'CONSENT')) {
    payload.push({
      name: 'SOCS',
      value: 'CAI',
      domain: '.youtube.com',
      path: '/',
      secure: true,
      httpOnly: true,
    });
  }
  await cdp.send('Network.setCookies', { cookies: payload });
  return payload.length;
}

/** Connect to (or launch) the headless player and make sure it is signed in. */
export async function connectPlayer(): Promise<Cdp> {
  const browser = await launchBrowser();
  const target = await pickTarget();
  const cdp = await Cdp.connect(target.ws);

  await cdp.send('Page.enable');
  await cdp.send('Network.enable');
  await cdp
    .send('Network.setUserAgentOverride', buildUserAgent(browser))
    .catch(() => undefined);
  await cdp.send('Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => undefined);

  const signedIn = async () =>
    Boolean(await cdp.evaluate(SIGNED_IN_JS).catch(() => false));

  const href =
    (await cdp.evaluate<string>('location.href').catch(() => '')) || '';
  // Consent pages embed the target in a `continue=` query parameter, so match
  // the actual host instead of looking for the name anywhere in the URL.
  const fresh = !/^https?:\/\/music\.youtube\.com\//i.test(href);

  // The profile may already hold its own session (from `ytm browser login`).
  // Copying Chrome's cookies over it - what used to happen on every reconnect -
  // replaces a working sign-in with a copy that Google has usually rotated
  // away, and then the player silently falls back to ad-supported YouTube.
  const hasProfileSession = async () =>
    ((await cdp.send('Network.getCookies', { urls: [MUSIC_URL] })).cookies ?? []).some(
      (c: { name: string }) =>
        c.name === 'LOGIN_INFO' || c.name === 'SID' || c.name === '__Secure-1PSID',
    );

  if (fresh) {
    // Cookies must be present before the first load: an anonymous first load
    // shows YouTube's "browser deprecated" gate and never boots the player.
    await cdp.send('Page.addScriptToEvaluateOnNewDocument', {
      source:
        "Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>undefined});",
    });
    if (!(await hasProfileSession())) await injectCookies(cdp);
    await cdp.send('Page.navigate', { url: MUSIC_URL });
    await waitFor(cdp, "document.readyState==='complete'");
  }

  const ready = await waitFor(cdp, "Boolean(document.querySelector('ytmusic-app'))", 20000);
  if (!ready) {
    const diag = await cdp
      .evaluate(
        "({url:location.href, title:document.title, " +
          "body:(document.body?document.body.innerText:'').slice(0,120)})",
      )
      .catch(() => null);
    throw new Error(
      'YouTube Music did not finish loading in headless Chrome' +
        (diag ? `: ${JSON.stringify(diag)}` : ''),
    );
  }
  if (!(await signedIn())) {
    throw new Error(
      'The private player is not signed in. Run `ytm browser login` and sign in ' +
        'in the window it opens, then retry.',
    );
  }
  await cdp.send('Page.bringToFront').catch(() => undefined);
  return cdp;
}

/**
 * Headless implementation of TabBackend. Chrome is started lazily on first use,
 * so commands that only need the API never launch a browser.
 */
export class HeadlessTab implements TabBackend {
  private player: Promise<Cdp> | null = null;
  private active: Cdp | null = null;

  private conn(): Promise<Cdp> {
    if (!this.player) {
      this.player = connectPlayer().then((cdp) => {
        this.active = cdp;
        return cdp;
      });
    }
    return this.player;
  }

  private async withRetry<T>(fn: (cdp: Cdp) => Promise<T>): Promise<T> {
    try {
      return await fn(await this.conn());
    } catch (e) {
      if (!/closed|connect|target/i.test((e as Error).message)) throw e;
      this.reset();
      return await fn(await this.conn());
    }
  }

  async js<T = unknown>(expression: string): Promise<T> {
    const value = await this.withRetry((cdp) => cdp.evaluate<T>(expression));
    return (value === undefined ? null : value) as T;
  }

  async raw(js: string): Promise<string> {
    const value = await this.withRetry((cdp) => cdp.evaluate(js));
    return JSON.stringify(value ?? null);
  }

  /** Drop the connection; the detached browser keeps running. */
  reset() {
    this.active?.close();
    this.active = null;
    this.player = null;
  }

  async close() {
    this.reset();
  }
}

/** A TabBackend over one CDP page, used to drive a second Chrome profile. */
export class CdpTab implements TabBackend {
  constructor(private readonly cdp: Cdp) {}

  async js<T = unknown>(expression: string): Promise<T> {
    const value = await this.cdp.evaluate<T>(expression);
    return (value === undefined ? null : value) as T;
  }

  async raw(js: string): Promise<string> {
    return JSON.stringify((await this.cdp.evaluate(js)) ?? null);
  }

  async close() {
    this.cdp.close();
  }
}

export interface ProfileSession {
  cdp: Cdp;
  tab: CdpTab;
  browser: string;
  signedIn: boolean;
  pid: number;
  close: () => Promise<void>;
}

/**
 * Open a hidden Chrome on an existing user-data-dir (the real Chrome profile).
 * Unlike connectPlayer this never imports cookies: the profile already has its
 * own session, and copying Chrome's cookies over it would log it out.
 */
export async function openProfileSession(
  userDataDir: string,
  opts: { timeoutMs?: number; profileDirectory?: string } = {},
): Promise<ProfileSession> {
  const timeout = opts.timeoutMs ?? 45000;
  if (chromeDirInUse(userDataDir)) {
    throw new Error(`Chrome is running with ${userDataDir} — quit Chrome and retry`);
  }
  // A crash can leave the ProcessSingleton files behind; Chrome refuses to
  // start on them even though the owning process is gone.
  for (const name of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    try {
      rmSync(join(userDataDir, name), { force: true });
    } catch {
      /* not there */
    }
  }
  mkdirSync(userDataDir, { recursive: true });
  const port = await freePort();
  const logPath = join(ytmStateDir(), 'chrome-push.log');
  let log: number | null = null;
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    log = openSync(logPath, 'a');
  } catch {
    /* running without a log is fine */
  }
  const child = spawn(
    CHROME,
    [
      '--headless=new',
      `--remote-debugging-port=${port}`,
      `--user-data-dir=${userDataDir}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-service-autorun',
      '--noerrdialogs',
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      '--disable-extensions',
      '--disable-component-extensions-with-background-pages',
      '--disable-default-apps',
      '--disable-sync',
      ...(opts.profileDirectory ? [`--profile-directory=${opts.profileDirectory}`] : []),
      '--autoplay-policy=no-user-gesture-required',
      '--disable-blink-features=AutomationControlled',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
      '--lang=en-US',
      '--window-size=1280,900',
    ],
    { detached: true, stdio: ['ignore', 'ignore', log ?? 'ignore'] },
  );
  child.unref();
  if (log != null) closeSync(log);

  const fail = (message: string): never => {
    try {
      child.kill();
    } catch {
      /* already gone */
    }
    let tail = '';
    try {
      tail = readFileSync(logPath, 'utf8').trim().slice(-400);
    } catch {
      /* no log */
    }
    throw new Error(`${message}${tail ? `: ${tail}` : ''}`);
  };

  const deadline = Date.now() + timeout;
  let version: any = null;
  while (Date.now() < deadline && !(version = await browserVersionAt(port))) {
    if (child.exitCode != null) fail(`Chrome exited with code ${child.exitCode}`);
    await sleep(150);
  }
  if (!version) fail('Chrome did not expose its debugging port');
  const browser = String(version.Browser ?? 'Chrome');

  const created = await fetch(`http://127.0.0.1:${port}/json/new?about:blank`, {
    method: 'PUT',
  }).then((r) => (r.ok ? r.json() : null));
  if (!created?.webSocketDebuggerUrl) fail('Could not open a page in Chrome');

  const cdp = await Cdp.connect(created.webSocketDebuggerUrl);
  let closed = false;
  const pid = child.pid ?? 0;
  const close = async () => {
    if (closed) return;
    closed = true;
    await cdp.send('Browser.close', {}, 5000).catch(() => undefined);
    cdp.close();
    const until = Date.now() + 8000;
    while (Date.now() < until) {
      if (!(await browserVersionAt(port))) return;
      await sleep(200);
    }
    // A broken socket must not leave a hidden Chrome holding the profile.
    if (pid) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  };

  try {
    await cdp.send('Page.enable');
    await cdp.send('Network.enable');
    await cdp
      .send('Network.setUserAgentOverride', buildUserAgent(browser))
      .catch(() => undefined);
    await cdp
      .send('Emulation.setFocusEmulationEnabled', { enabled: true })
      .catch(() => undefined);
    await cdp
      .send('Page.addScriptToEvaluateOnNewDocument', {
        source:
          "Object.defineProperty(Navigator.prototype,'webdriver',{get:()=>undefined});",
      })
      .catch(() => undefined);
    await cdp.send('Page.navigate', { url: MUSIC_URL });
    let ready = await waitFor(cdp, "Boolean(document.querySelector('ytmusic-app'))", 12000);
    if (!ready) {
      const href = (await cdp.evaluate<string>('location.href').catch(() => '')) ?? '';
      if (href.includes('consent.youtube.com')) {
        // A copied profile (or one without a consent decision) lands here
        // instead of the player. The marker only affects consent.
        await cdp
          .send('Network.setCookie', {
            name: 'SOCS',
            value: 'CAI',
            domain: '.youtube.com',
            path: '/',
            secure: true,
            httpOnly: true,
          })
          .catch(() => undefined);
        await cdp.send('Page.navigate', { url: MUSIC_URL });
        ready = await waitFor(cdp, "Boolean(document.querySelector('ytmusic-app'))", 30000);
      }
    }
    if (!ready) {
      const diag = await cdp
        .evaluate(
          "({url:location.href,title:document.title,body:(document.body?document.body.innerText:'').slice(0,240)})",
        )
        .catch(() => null);
      fail(
        'YouTube Music did not load in the Chrome profile' +
          (diag ? `: ${JSON.stringify(diag)}` : ''),
      );
    }
    const signedIn = Boolean(await cdp.evaluate(SIGNED_IN_JS).catch(() => false));
    return { cdp, tab: new CdpTab(cdp), browser, signedIn, pid, close };
  } catch (e) {
    await close().catch(() => undefined);
    throw e;
  }
}

export interface HeadlessStatus {
  running: boolean;
  port: number;
  profile: string;
  browser?: string;
  page?: string;
  signedIn?: boolean;
}

export async function headlessStatus(): Promise<HeadlessStatus> {
  const info = await browserVersion();
  if (!info) return { running: false, port: HEADLESS_PORT, profile: HEADLESS_PROFILE };
  let page: string | undefined;
  let signedIn: boolean | undefined;
  try {
    const target = (await getJson('/json/list'))?.find?.(
      (t: any) => t.type === 'page' && String(t.url).includes('music.youtube.com'),
    );
    page = target?.url;
    if (target?.webSocketDebuggerUrl) {
      const cdp = await Cdp.connect(target.webSocketDebuggerUrl);
      signedIn = Boolean(await cdp.evaluate(SIGNED_IN_JS).catch(() => false));
      cdp.close();
    }
  } catch {
    /* status is best-effort */
  }
  return {
    running: true,
    port: HEADLESS_PORT,
    profile: HEADLESS_PROFILE,
    browser: info.Browser,
    page,
    signedIn,
  };
}

export async function startHeadless(): Promise<HeadlessStatus> {
  await launchBrowser();
  const cdp = await connectPlayer();
  const status = await headlessStatus();
  cdp.close();
  return status;
}

export async function stopHeadless(): Promise<boolean> {  const info = await browserVersion();
  if (!info?.webSocketDebuggerUrl) return false;
  const browser = await Cdp.connect(info.webSocketDebuggerUrl);
  try {
    await browser.send('Browser.close', {}, 5000);
  } catch {
    /* closing drops the connection */
  }
  browser.close();
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    if (!(await browserVersion())) return true;
    await sleep(200);
  }
  return false;
}

/**
 * Open the private profile in a visible Chrome window so it can be signed in
 * once. Copied Chrome cookies go stale whenever Google rotates them (and then
 * the player falls back to signed-out, ad-supported YouTube); a session that
 * lives in the profile itself keeps working.
 */
export async function loginHeadless(timeoutMs = 600000): Promise<{ signedIn: boolean }> {
  await stopHeadless();
  mkdirSync(HEADLESS_PROFILE, { recursive: true });
  const logPath = join(HEADLESS_PROFILE, 'chrome.log');
  const log = openSync(logPath, 'a');
  const child = spawn(
    CHROME,
    [
      `--remote-debugging-port=${HEADLESS_PORT}`,
      `--user-data-dir=${HEADLESS_PROFILE}`,
      '--no-first-run',
      '--no-default-browser-check',
      '--no-service-autorun',
      '--disable-blink-features=AutomationControlled',
      '--lang=en-US',
      '--window-size=1280,900',
      MUSIC_URL,
    ],
    { detached: true, stdio: ['ignore', 'ignore', log] },
  );
  child.unref();
  closeSync(log);

  const deadline = Date.now() + 20000;
  while (Date.now() < deadline && !(await browserVersion())) await sleep(200);
  if (!(await browserVersion())) throw new Error(`Chrome did not start. See ${logPath}`);

  const target = await pickTarget();
  const cdp = await Cdp.connect(target.ws);
  try {
    await cdp.send('Page.enable');
    const until = Date.now() + timeoutMs;
    while (Date.now() < until) {
      const ok =
        (await cdp.evaluate(SIGNED_IN_JS).catch(() => false)) &&
        (await cdp
          .evaluate(
            "Boolean([...document.querySelectorAll('button')].find(b=>b.getAttribute('aria-label')==='Open avatar menu'))",
          )
          .catch(() => false));
      if (ok) {
        await cdp.send('Browser.close', {}, 5000).catch(() => undefined);
        return { signedIn: true };
      }
      await sleep(1500);
    }
    return { signedIn: false };
  } finally {
    cdp.close();
  }
}
