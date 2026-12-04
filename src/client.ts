import { execFileSync } from 'node:child_process';
import { JSError, Tab } from './bridge.js';

const ITEM_SEL = 'ytmusic-grid-renderer ytmusic-two-row-item-renderer';
const MENU_BTN = 'ytmusic-menu-renderer button[aria-label="Action menu"]';
const POPUP = 'ytmusic-menu-popup-renderer';
const DL_ITEM = 'ytmusic-menu-service-item-download-renderer';
const LIBRARY_ALBUMS = 'https://music.youtube.com/library/albums';

const SILENT_CSS =
  'ytmusic-popup-container,yt-confirm-dialog-renderer,' +
  'tp-yt-iron-overlay-backdrop{opacity:0 !important;}';

export interface GridAlbum {
  i: number;
  title: string;
  sub: string;
}

export interface NowPlaying {
  title: string | null;
  byline: string | null;
  time: string | null;
  elapsed: number | null;
  duration: number | null;
  playing: boolean;
  liked: boolean;
}

export interface DownloadResult {
  found: boolean;
  action: string;
  state?: string;
  menu?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Client {
  readonly tab = new Tab();
  private silentDepth = 0;
  private libraryReady = false;

  /** Bring the YouTube Music tab to the front (needed for menus to render). */
  activate(): boolean {
    const script = `
tell application "Google Chrome"
  activate
  set found to false
  repeat with w in windows
    set ti to 0
    repeat with t in tabs of w
      set ti to ti + 1
      if URL of t contains "music.youtube.com" then
        set index of w to 1
        delay 0.2
        set active tab index of window 1 to ti
        set found to true
        exit repeat
      end if
    end repeat
    if found then exit repeat
  end repeat
  return found
end tell`;
    try {
      return execFileSync('osascript', ['-e', script], { encoding: 'utf8' }).trim() === 'true';
    } catch {
      return false;
    }
  }

  // ---- navigation ------------------------------------------------
  async navigate(url: string, readyJs = "document.readyState==='complete'", timeoutMs = 30000) {
    this.libraryReady = false;
    try {
      this.tab.js(`location.href=${JSON.stringify(url)}; 'nav'`);
    } catch {
      /* navigation may kill the context momentarily */
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(400);
      try {
        if (this.tab.js<boolean>(readyJs)) return true;
      } catch {
        /* keep polling */
      }
    }
    return false;
  }

  async spa(endpoint: unknown, readyJs: string, timeoutMs = 20000): Promise<boolean> {
    this.libraryReady = false;
    try {
      this.tab.js(
        `(()=>{const a=document.querySelector('ytmusic-app'); if(!a) return false;` +
          `a.dispatchEvent(new CustomEvent('yt-navigate',{bubbles:true,composed:true,` +
          `detail:{endpoint:${JSON.stringify(endpoint)}}})); return true;})()`,
      );
    } catch {
      /* ignore */
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(300);
      try {
        if (this.tab.js<boolean>(readyJs)) return true;
      } catch {
        /* keep polling */
      }
    }
    return false;
  }

  // ---- library grid ----------------------------------------------
  async ensureLibrary(loadAll = true): Promise<number> {
    if (this.libraryReady) {
      const href = this.tab.js<string>('location.href') ?? '';
      if (href.includes('/library/albums')) {
        return this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`) ?? 0;
      }
    }
    let count = 0;
    try {
      count = this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`) ?? 0;
    } catch {
      count = 0;
    }
    const href = this.tab.js<string>('location.href') ?? '';
    if (!href.includes('/library/albums') || count === 0) {
      await this.spa(
        { browseEndpoint: { browseId: 'FEmusic_liked_albums' } },
        `document.querySelectorAll('${ITEM_SEL}').length>0`,
      );
      count = await this.waitItems();
    }
    if (loadAll) {
      let prev = -1;
      for (let i = 0; i < 30 && count !== prev; i++) {
        prev = count;
        this.tab.js("window.scrollTo(0, document.documentElement.scrollHeight); 's'");
        await sleep(800);
        count = this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`) ?? 0;
      }
    }
    this.libraryReady = true;
    return count;
  }

  async waitItems(timeoutMs = 20000): Promise<number> {
    const deadline = Date.now() + timeoutMs;
    let count = 0;
    while (Date.now() < deadline) {
      try {
        count = this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`) ?? 0;
      } catch {
        count = 0;
      }
      if (count) return count;
      await sleep(400);
    }
    return count;
  }

  gridAlbums(): GridAlbum[] {
    return (
      this.tab.js<GridAlbum[]>(
        `Array.from(document.querySelectorAll('${ITEM_SEL}')).map((it,i)=>({i,` +
          `title:(it.innerText||'').split('\\n')[0].trim(),` +
          `sub:(it.innerText||'').split('\\n').slice(1,3).join(' ').trim()}))`,
      ) ?? []
    );
  }

  findIndex(title: string, fallback?: number): number | null {
    const items = this.gridAlbums();
    const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
    const target = norm(title);
    for (const it of items) {
      const t = norm(it.title ?? '');
      if (t === target) return it.i;
    }
    for (const it of items) {
      const t = norm(it.title ?? '');
      if (t && (t.includes(target) || target.includes(t))) return it.i;
    }
    if (fallback != null && fallback >= 0 && fallback < items.length) return fallback;
    return null;
  }

  // ---- silent mode -----------------------------------------------
  silent(on = true) {
    if (on) {
      this.silentDepth += 1;
      if (this.silentDepth === 1) {
        this.tab.js(
          `(()=>{let s=document.getElementById('ytm-silent');` +
            `if(!s){s=document.createElement('style');s.id='ytm-silent';` +
            `s.textContent=${JSON.stringify(SILENT_CSS)};` +
            `(document.head||document.documentElement).appendChild(s);}return true;})()`,
        );
      }
    } else {
      this.silentDepth = Math.max(0, this.silentDepth - 1);
      if (this.silentDepth === 0) {
        try {
          this.tab.js(
            `(()=>{const s=document.getElementById('ytm-silent');if(s)s.remove();return true;})()`,
          );
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ---- menu ------------------------------------------------------
  popupOpen(): boolean {
    return Boolean(
      this.tab.js<boolean>(
        `(()=>{const p=document.querySelector('${POPUP}'); if(!p) return false;` +
          `const d=p.closest('tp-yt-iron-dropdown')||p.parentElement;` +
          `return !d.hasAttribute('aria-hidden');})()`,
      ),
    );
  }

  async openMenu(index: number, timeoutMs = 6000): Promise<boolean> {
    this.closeMenu();
    const moved = this.tab.js<boolean>(
      `(()=>{const it=document.querySelectorAll('${ITEM_SEL}')[${index}];` +
        `if(!it) return false; it.scrollIntoView({block:'center',behavior:'instant'}); return true;})()`,
    );
    if (!moved) return false;
    await sleep(350);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      this.tab.js(
        `(()=>{const it=document.querySelectorAll('${ITEM_SEL}')[${index}];` +
          `const b=it.querySelector('${MENU_BTN}')||it.querySelector('ytmusic-menu-renderer button');` +
          `if(!b) return false; b.click(); return true;})()`,
      );
      for (let i = 0; i < 10; i++) {
        await sleep(80);
        if (this.popupOpen()) {
          const txt = this.downloadItemText();
          if (txt) return true;
        }
      }
      await sleep(250);
    }
    return false;
  }

  closeMenu() {
    for (let i = 0; i < 4; i++) {
      try {
        if (!this.popupOpen()) return;
        this.tab.js(
          `(()=>{const a=document.querySelector('ytmusic-app')||document.body;` +
            `a.dispatchEvent(new CustomEvent('yt-close-popup-action',{bubbles:true,composed:true}));` +
            `document.body.click(); return 'c';})()`,
        );
      } catch {
        return;
      }
    }
  }

  downloadItemText(): string | null {
    return this.tab.js<string | null>(
      `(()=>{const p=document.querySelector('${POPUP}');` +
        `const d=p&&p.querySelector('${DL_ITEM}'); return d?d.innerText.trim():null;})()`,
    );
  }

  clickDownloadItem(): boolean {
    return Boolean(
      this.tab.js<boolean>(
        `(()=>{const p=document.querySelector('${POPUP}');` +
          `const d=p&&p.querySelector('${DL_ITEM}'); if(!d) return false;` +
          `const t=d.querySelector('tp-yt-paper-item')||d; t.click(); return true;})()`,
      ),
    );
  }

  confirmOpen(): boolean {
    return Boolean(
      this.tab.js<boolean>(
        `(()=>{const d=document.querySelector('yt-confirm-dialog-renderer');` +
          `if(!d) return false; const s=getComputedStyle(d);` +
          `return !d.hasAttribute('aria-hidden') && s.display!=='none';})()`,
      ),
    );
  }

  clickDialogButton(which: 'remove' | 'cancel'): boolean {
    return Boolean(
      this.tab.js<boolean>(
        `(()=>{const d=document.querySelector('yt-confirm-dialog-renderer'); if(!d) return false;` +
          `const b=Array.from(d.querySelectorAll('button')).find(x=>` +
          `(x.getAttribute('aria-label')||x.innerText||'').trim().toLowerCase()===${JSON.stringify(which)});` +
          `if(!b) return false; b.click(); return true;})()`,
      ),
    );
  }

  async confirmRemove(timeoutMs = 5000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    let clicked = false;
    while (Date.now() < deadline) {
      if (this.confirmOpen()) {
        this.clickDialogButton('remove');
        clicked = true;
        break;
      }
      await sleep(150);
    }
    if (clicked) await sleep(800);
    return clicked;
  }

  cancelDialog(): boolean {
    return this.clickDialogButton('cancel');
  }

  // ---- download state/actions ------------------------------------
  async albumDownloadState(title: string, fallback?: number): Promise<DownloadResult> {
    this.activate();
    await sleep(300);
    await this.ensureLibrary(true);
    if (this.confirmOpen()) {
      this.cancelDialog();
      await sleep(300);
    }
    const idx = this.findIndex(title, fallback);
    if (idx == null) return { found: false, action: 'not_in_view', state: 'not_in_view' };
    if (!(await this.openMenu(idx))) return { found: true, action: 'menu_failed', state: 'menu_failed' };
    const txt = (this.downloadItemText() ?? '').toLowerCase();
    this.closeMenu();
    if (txt.includes('delete')) return { found: true, action: 'already_downloaded', state: 'downloaded' };
    if (txt.includes('download')) return { found: true, action: 'not_downloaded', state: 'not_downloaded' };
    return { found: true, action: 'unknown', state: 'unknown', menu: txt };
  }

  async setAlbumDownload(title: string, want: boolean, fallback?: number): Promise<DownloadResult> {
    this.activate();
    await sleep(300);
    await this.ensureLibrary(true);
    this.silent(true);
    try {
      return await this.setAlbumDownloadInner(title, want, fallback);
    } finally {
      this.silent(false);
    }
  }

  private async setAlbumDownloadInner(
    title: string,
    want: boolean,
    fallback?: number,
  ): Promise<DownloadResult> {
    const idx = this.findIndex(title, fallback);
    if (idx == null) return { found: false, action: 'not_in_view' };
    if (!(await this.openMenu(idx))) return { found: true, action: 'menu_failed' };
    const txt = (this.downloadItemText() ?? '').toLowerCase();
    if (want && txt.includes('delete')) {
      this.closeMenu();
      return { found: true, action: 'already_downloaded' };
    }
    if (!want && txt.includes('download') && !txt.includes('delete')) {
      this.closeMenu();
      return { found: true, action: 'not_downloaded' };
    }
    if (!this.clickDownloadItem()) {
      this.closeMenu();
      return { found: true, action: 'click_failed' };
    }
    if (!want) {
      const ok = await this.confirmRemove();
      this.closeMenu();
      return { found: true, action: ok ? 'removed' : 'remove_confirm_failed' };
    }
    await sleep(400);
    this.closeMenu();
    return { found: true, action: 'clicked' };
  }

  async downloadAllMissing(
    albums: Array<{ title: string }>,
    progress?: (n: number, total: number, title: string, action: string) => void,
  ) {
    this.activate();
    await sleep(300);
    this.silent(true);
    try {
      await this.ensureLibrary(true);
      const stats = {
        downloaded: 0,
        already: 0,
        skipped: 0,
        failed: 0,
      };
      const errors: Array<{ album: string; action: string }> = [];
      let failures = 0;
      for (let n = 0; n < albums.length; n++) {
        const a = albums[n];
        let action: string;
        try {
          const res = await this.setAlbumDownloadInner(a.title, true, n);
          action = res.action;
        } catch {
          try {
            await this.navigate(LIBRARY_ALBUMS);
            await this.waitItems();
            await this.ensureLibrary(true);
            const res = await this.setAlbumDownloadInner(a.title, true, n);
            action = res.action;
          } catch {
            action = 'error';
          }
        }
        if (action === 'clicked') {
          stats.downloaded++;
          failures = 0;
        } else if (action === 'already_downloaded') {
          stats.already++;
          failures = 0;
        } else if (action === 'not_in_view') {
          stats.skipped++;
          failures++;
        } else {
          stats.failed++;
          failures++;
          errors.push({ album: a.title, action });
        }
        progress?.(n + 1, albums.length, a.title, action);
        if (failures >= 8) break;
      }
      return { ...stats, errors, total: albums.length };
    } finally {
      this.silent(false);
    }
  }

  // ---- playback --------------------------------------------------
  videoState(): { t: number; d: number | null; paused: boolean; volume: number; muted: boolean } | null {
    return this.tab.js(
      `(()=>{const v=document.querySelector('video'); if(!v) return null;` +
        `return {t:v.currentTime,d:v.duration,paused:v.paused,vol:v.volume,muted:v.muted};})()`,
    );
  }

  async playVideo(videoId: string, timeoutMs = 20000): Promise<NowPlaying> {
    await this.spa(
      { watchEndpoint: { videoId } },
      "(document.querySelector('ytmusic-player-bar .title')||{}).textContent.trim().length>0",
      timeoutMs,
    );
    await sleep(500);
    if (!this.nowPlaying().playing) this.play();
    await sleep(300);
    return this.nowPlaying();
  }

  async playPlaylist(playlistId: string, timeoutMs = 20000): Promise<NowPlaying> {
    await this.spa(
      { watchPlaylistEndpoint: { playlistId } },
      "(document.querySelector('ytmusic-player-bar .title')||{}).textContent.trim().length>0",
      timeoutMs,
    );
    await sleep(800);
    if (!this.nowPlaying().playing) this.play();
    await sleep(300);
    return this.nowPlaying();
  }

  clickPlayerLabel(label: string): boolean {
    return Boolean(
      this.tab.js<boolean>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          `.find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)});` +
          "if(!b) return false; b.click(); return true;})()",
      ),
    );
  }

  play(): boolean {
    return this.clickPlayerLabel('Play');
  }

  pause(): boolean {
    return this.clickPlayerLabel('Pause');
  }

  toggle(): boolean {
    return this.clickPlayerLabel('Pause') || this.clickPlayerLabel('Play');
  }

  next(): boolean {
    return this.clickPlayerLabel('Next');
  }

  previous(): boolean {
    return this.clickPlayerLabel('Previous');
  }

  like(on = true): boolean {
    return this.clickPlayerLabel(on ? 'Like' : 'Unlike');
  }

  mute(on = true): boolean {
    return this.clickPlayerLabel(on ? 'Mute' : 'Unmute');
  }

  shuffle(on = true): boolean {
    const cur = this.tab.js<string | null>(
      "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
        ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Shuffle'));" +
        'return b?b.getAttribute(\'aria-label\'):null;})()',
    );
    if (cur == null) return false;
    const isOn = !cur.toLowerCase().includes('off') && cur !== 'Shuffle';
    if (isOn !== on) return this.clickPlayerLabel(cur);
    return true;
  }

  async repeat(mode: 'off' | 'all' | 'one') {
    const wanted = { off: 'Repeat off', all: 'Repeat all', one: 'Repeat one' }[mode];
    for (let i = 0; i < 4; i++) {
      const cur = this.tab.js<string | null>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Repeat'));" +
          'return b?b.getAttribute(\'aria-label\'):null;})()',
      );
      if (!cur) return 'no-button';
      if (cur === wanted) return cur;
      this.clickPlayerLabel(cur);
      await sleep(200);
    }
    return this.tab.js<string | null>(
      "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
        ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Repeat'));" +
        'return b?b.getAttribute(\'aria-label\'):\'?\';})()',
    );
  }

  nowPlaying(): NowPlaying {
    const bar = this.tab.js<{ title: string | null; byline: string | null; time: string | null }>(
      "(()=>{const b=document.querySelector('ytmusic-player-bar'); if(!b) return null;" +
        "const g=s=>{const e=b.querySelector(s); return e?e.textContent.trim():null;};" +
        "return {title:g('.title'), byline:g('.byline'), time:g('.time-info')};})()",
    );
    const playing = Boolean(
      this.tab.js<boolean>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          ".find(x=>x.getAttribute('aria-label')==='Pause'); return !!b;})()",
      ),
    );
    const liked = Boolean(
      this.tab.js<boolean>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          ".find(x=>x.getAttribute('aria-label')==='Unlike'); return !!b;})()",
      ),
    );
    let elapsed: number | null = null;
    let duration: number | null = null;
    const m = bar?.time?.match(/(\d+):(\d+)\s*\/\s*(\d+):(\d+)/);
    if (m) {
      elapsed = Number(m[1]) * 60 + Number(m[2]);
      duration = Number(m[3]) * 60 + Number(m[4]);
    }
    return {
      title: bar?.title ?? null,
      byline: bar?.byline ?? null,
      time: bar?.time ?? null,
      elapsed,
      duration,
      playing,
      liked,
    };
  }

  downloadProgress(): string | null {
    return this.tab.js<string | null>(
      "(()=>{const els=Array.from(document.querySelectorAll(" +
        "'tp-yt-paper-toast, ytmusic-video-download-toast-renderer'));" +
        "const t=els.map(e=>(e.innerText||'').trim())" +
        ".find(s=>/Downloading|Downloaded/.test(s)); return t||null;})()",
    );
  }
}
