import { loopScript, NO_LOOP, type LoopState } from './loop.js';
import { HeadlessTab } from './cdp.js';
import type { TabBackend } from './backend.js';

const ITEM_SEL = 'ytmusic-grid-renderer ytmusic-two-row-item-renderer';
const MENU_BTN = 'ytmusic-menu-renderer button[aria-label="Action menu"]';
const POPUP = 'ytmusic-menu-popup-renderer';
const DL_ITEM = 'ytmusic-menu-service-item-download-renderer';
const LIBRARY_ALBUMS = 'https://music.youtube.com/library/albums';

const SILENT_CSS =
  'ytmusic-popup-container,yt-confirm-dialog-renderer,' +
  'tp-yt-iron-overlay-backdrop{opacity:0 !important;}';

export type Backend = 'headless' | 'tab';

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
  /** 0-100, or null when no media element exists yet. */
  volume: number | null;
  muted: boolean;
  /** Album art URL from the player bar, if any. */
  thumbnail: string | null;
}

export interface DownloadResult {
  found: boolean;
  action: string;
  state?: string;
  menu?: string | null;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Client {
  readonly tab: TabBackend;
  readonly backend = 'headless' as const;
  private silentDepth = 0;
  private libraryReady = false;

  constructor(tab?: TabBackend) {
    this.tab = tab ?? new HeadlessTab();
  }

  /** Close the player connection so the CLI can exit. */
  async close() {
    try {
      await this.tab.close?.();
    } catch {
      /* nothing to release */
    }
  }

  // ---- navigation ------------------------------------------------
  async navigate(url: string, readyJs = "document.readyState==='complete'", timeoutMs = 30000) {
    this.libraryReady = false;
    try {
      await this.tab.js(`(()=>{location.href=${JSON.stringify(url)};return 'nav';})()`);
    } catch {
      /* navigation may kill the context momentarily */
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(400);
      try {
        if (await this.tab.js<boolean>(readyJs)) return true;
      } catch {
        /* keep polling */
      }
    }
    return false;
  }

  async spa(endpoint: unknown, readyJs: string, timeoutMs = 20000): Promise<boolean> {
    this.libraryReady = false;
    // An event dispatched before the SPA mounts is dropped (the page is still
    // loading right after a browser start).
    for (let i = 0; i < 100; i++) {
      const mounted = await this.tab
        .js<boolean>(
          "!!document.querySelector('ytmusic-app') && !!document.querySelector('ytmusic-nav-bar')",
        )
        .catch(() => false);
      if (mounted) break;
      await sleep(100);
    }
    try {
      await this.tab.js(
        `(()=>{const a=document.querySelector('ytmusic-app'); if(!a) return false;` +
          `a.dispatchEvent(new CustomEvent('yt-navigate',{bubbles:true,composed:true,` +
          `detail:{endpoint:${JSON.stringify(endpoint)}}})); return true;})()`,
      );
    } catch {
      /* ignore */
    }
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await sleep(120);
      try {
        if (await this.tab.js<boolean>(readyJs)) return true;
      } catch {
        /* keep polling */
      }
    }
    return false;
  }

  // ---- library grid ----------------------------------------------
  async ensureLibrary(loadAll = true): Promise<number> {
    if (this.libraryReady) {
      const href = (await this.tab.js<string>('location.href')) ?? '';
      if (href.includes('/library/albums')) {
        return (await this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`)) ?? 0;
      }
    }
    let count = 0;
    try {
      count = (await this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`)) ?? 0;
    } catch {
      count = 0;
    }
    const href = (await this.tab.js<string>('location.href')) ?? '';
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
        await this.tab.js(
          "(()=>{window.scrollTo(0,document.documentElement.scrollHeight);return 's';})()",
        );
        await sleep(800);
        count = (await this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`)) ?? 0;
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
        count = (await this.tab.js<number>(`document.querySelectorAll('${ITEM_SEL}').length`)) ?? 0;
      } catch {
        count = 0;
      }
      if (count) return count;
      await sleep(400);
    }
    return count;
  }

  async gridAlbums(): Promise<GridAlbum[]> {
    return (
      (await this.tab.js<GridAlbum[]>(
        `Array.from(document.querySelectorAll('${ITEM_SEL}')).map((it,i)=>({i,` +
          `title:(it.innerText||'').split('\\n')[0].trim(),` +
          `sub:(it.innerText||'').split('\\n').slice(1,3).join(' ').trim()}))`,
      )) ?? []
    );
  }

  async findIndex(title: string, fallback?: number): Promise<number | null> {
    const items = await this.gridAlbums();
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
  async silent(on = true) {
    if (on) {
      this.silentDepth += 1;
      if (this.silentDepth === 1) {
        await this.tab.js(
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
          await this.tab.js(
            `(()=>{const s=document.getElementById('ytm-silent');if(s)s.remove();return true;})()`,
          );
        } catch {
          /* ignore */
        }
      }
    }
  }

  // ---- menu ------------------------------------------------------
  async popupOpen(): Promise<boolean> {
    return Boolean(
      await this.tab.js<boolean>(
        `(()=>{const p=document.querySelector('${POPUP}'); if(!p) return false;` +
          `const d=p.closest('tp-yt-iron-dropdown')||p.parentElement;` +
          `return !d.hasAttribute('aria-hidden');})()`,
      ),
    );
  }

  async openMenu(index: number, timeoutMs = 6000): Promise<boolean> {
    await this.closeMenu();
    const moved = await this.tab.js<boolean>(
      `(()=>{const it=document.querySelectorAll('${ITEM_SEL}')[${index}];` +
        `if(!it) return false; it.scrollIntoView({block:'center',behavior:'instant'}); return true;})()`,
    );
    if (!moved) return false;
    await sleep(350);
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      await this.tab.js(
        `(()=>{const it=document.querySelectorAll('${ITEM_SEL}')[${index}];` +
          `const b=it.querySelector('${MENU_BTN}')||it.querySelector('ytmusic-menu-renderer button');` +
          `if(!b) return false; b.click(); return true;})()`,
      );
      for (let i = 0; i < 10; i++) {
        await sleep(80);
        if (await this.popupOpen()) {
          const txt = await this.downloadItemText();
          if (txt) return true;
        }
      }
      await sleep(250);
    }
    return false;
  }

  async closeMenu() {
    for (let i = 0; i < 4; i++) {
      try {
        if (!(await this.popupOpen())) return;
        await this.tab.js(
          `(()=>{const a=document.querySelector('ytmusic-app')||document.body;` +
            `a.dispatchEvent(new CustomEvent('yt-close-popup-action',{bubbles:true,composed:true}));` +
            `document.body.click(); return 'c';})()`,
        );
      } catch {
        return;
      }
    }
  }

  async downloadItemText(): Promise<string | null> {
    return await this.tab.js<string | null>(
      `(()=>{const p=document.querySelector('${POPUP}');` +
        `const d=p&&p.querySelector('${DL_ITEM}'); return d?d.innerText.trim():null;})()`,
    );
  }

  async clickDownloadItem(): Promise<boolean> {
    return Boolean(
      await this.tab.js<boolean>(
        `(()=>{const p=document.querySelector('${POPUP}');` +
          `const d=p&&p.querySelector('${DL_ITEM}'); if(!d) return false;` +
          `const t=d.querySelector('tp-yt-paper-item')||d; t.click(); return true;})()`,
      ),
    );
  }

  async confirmOpen(): Promise<boolean> {
    return Boolean(
      await this.tab.js<boolean>(
        `(()=>{const d=document.querySelector('yt-confirm-dialog-renderer');` +
          `if(!d) return false; const s=getComputedStyle(d);` +
          `return !d.hasAttribute('aria-hidden') && s.display!=='none';})()`,
      ),
    );
  }

  async clickDialogButton(which: 'remove' | 'cancel'): Promise<boolean> {
    return Boolean(
      await this.tab.js<boolean>(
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
      if (await this.confirmOpen()) {
        await this.clickDialogButton('remove');
        clicked = true;
        break;
      }
      await sleep(150);
    }
    if (clicked) await sleep(800);
    return clicked;
  }

  async cancelDialog(): Promise<boolean> {
    return await this.clickDialogButton('cancel');
  }

  // ---- download state/actions ------------------------------------
  async albumDownloadState(title: string, fallback?: number): Promise<DownloadResult> {
    await sleep(300);
    await this.ensureLibrary(true);
    if (await this.confirmOpen()) {
      await this.cancelDialog();
      await sleep(300);
    }
    const idx = await this.findIndex(title, fallback);
    if (idx == null) return { found: false, action: 'not_in_view', state: 'not_in_view' };
    if (!(await this.openMenu(idx))) return { found: true, action: 'menu_failed', state: 'menu_failed' };
    const txt = ((await this.downloadItemText()) ?? '').toLowerCase();
    await this.closeMenu();
    if (txt.includes('delete')) return { found: true, action: 'already_downloaded', state: 'downloaded' };
    if (txt.includes('download')) return { found: true, action: 'not_downloaded', state: 'not_downloaded' };
    return { found: true, action: 'unknown', state: 'unknown', menu: txt };
  }

  async setAlbumDownload(title: string, want: boolean, fallback?: number): Promise<DownloadResult> {
    await sleep(300);
    await this.ensureLibrary(true);
    await this.silent(true);
    try {
      return await this.setAlbumDownloadInner(title, want, fallback);
    } finally {
      await this.silent(false);
    }
  }

  private async setAlbumDownloadInner(
    title: string,
    want: boolean,
    fallback?: number,
  ): Promise<DownloadResult> {
    const idx = await this.findIndex(title, fallback);
    if (idx == null) return { found: false, action: 'not_in_view' };
    if (!(await this.openMenu(idx))) return { found: true, action: 'menu_failed' };
    const txt = ((await this.downloadItemText()) ?? '').toLowerCase();
    if (want && txt.includes('delete')) {
      await this.closeMenu();
      return { found: true, action: 'already_downloaded' };
    }
    if (!want && txt.includes('download') && !txt.includes('delete')) {
      await this.closeMenu();
      return { found: true, action: 'not_downloaded' };
    }
    if (!(await this.clickDownloadItem())) {
      await this.closeMenu();
      return { found: true, action: 'click_failed' };
    }
    if (!want) {
      const ok = await this.confirmRemove();
      await this.closeMenu();
      return { found: true, action: ok ? 'removed' : 'remove_confirm_failed' };
    }
    await sleep(400);
    await this.closeMenu();
    return { found: true, action: 'clicked' };
  }

  async downloadAllMissing(
    albums: Array<{ title: string }>,
    progress?: (n: number, total: number, title: string, action: string) => void,
  ) {
    await sleep(300);
    await this.silent(true);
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
      await this.silent(false);
    }
  }

  // ---- playback --------------------------------------------------
  async videoState(): Promise<{ t: number; d: number | null; paused: boolean; volume: number; muted: boolean } | null> {
    return await this.tab.js(
      `(()=>{const v=document.querySelector('video'); if(!v) return null;` +
        `return {t:v.currentTime,d:v.duration,paused:v.paused,vol:v.volume,muted:v.muted};})()`,
    );
  }

  /** Playback rate of the media element (1 = normal). */
  async playbackRate(): Promise<number | null> {
    return await this.tab.js<number | null>(
      "(()=>{const v=document.querySelector('video'); return v?v.playbackRate:null})()",
    );
  }

  async setPlaybackRate(rate: number): Promise<number | null> {
    const clamped = Math.min(4, Math.max(0.1, rate));
    return await this.tab.js<number | null>(
      `(()=>{const v=document.querySelector('video'); if(!v) return null;` +
        `v.playbackRate=${clamped}; return v.playbackRate;})()`,
    );
  }

  async playVideo(videoId: string, timeoutMs = 20000): Promise<NowPlaying> {
    await this.spa(
      { watchEndpoint: { videoId } },
      "(document.querySelector('ytmusic-player-bar .title')||{}).textContent.trim().length>0",
      timeoutMs,
    );
    await sleep(500);
    if (!(await this.nowPlaying()).playing) await this.play();
    await sleep(300);
    return await this.nowPlaying();
  }

  async playPlaylist(playlistId: string, timeoutMs = 20000): Promise<NowPlaying> {
    await this.spa(
      { watchPlaylistEndpoint: { playlistId } },
      "(document.querySelector('ytmusic-player-bar .title')||{}).textContent.trim().length>0",
      timeoutMs,
    );
    await sleep(800);
    if (!(await this.nowPlaying()).playing) await this.play();
    await sleep(300);
    return await this.nowPlaying();
  }

  async clickPlayerLabel(label: string): Promise<boolean> {
    return Boolean(
      await this.tab.js<boolean>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          `.find(x=>x.getAttribute('aria-label')===${JSON.stringify(label)});` +
          "if(!b) return false; b.click(); return true;})()",
      ),
    );
  }

  async play(): Promise<boolean> {
    return await this.clickPlayerLabel('Play');
  }

  async pause(): Promise<boolean> {
    return await this.clickPlayerLabel('Pause');
  }

  async toggle(): Promise<boolean> {
    return (await this.clickPlayerLabel('Pause')) || (await this.clickPlayerLabel('Play'));
  }

  async next(): Promise<boolean> {
    return await this.clickPlayerLabel('Next');
  }

  async previous(): Promise<boolean> {
    return await this.clickPlayerLabel('Previous');
  }

  async like(on = true): Promise<boolean> {
    return await this.clickPlayerLabel(on ? 'Like' : 'Unlike');
  }

  /** Jump to a position (seconds). Keeps the current play/pause state. */
  async seek(seconds: number): Promise<{
    position: number;
    duration: number | null;
    playing: boolean;
  }> {
    const target = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
    // The player's own API is authoritative. The <video> element can belong to
    // a preload/ad stream and drift far from the track the player bar shows.
    const state = await this.tab
      .js<{
        position: number;
        duration: number | null;
        playing: boolean;
      } | null>(
        `(()=>{const pl=document.querySelector('ytmusic-player');` +
          `const p=pl&&pl.getPlayer&&pl.getPlayer();` +
          `if(!p||typeof p.seekTo!=='function') return null;` +
          `const d=p.getDuration(); const duration=isFinite(d)&&d>0?d:null;` +
          `const t=duration===null?${target}:Math.min(${target},Math.max(0,duration-0.25));` +
          `p.seekTo(t); const s=p.getPlayerState();` +
          `return {position:t,duration,playing:s===1||s===3};})()`,
      )
      .catch(() => null);
    if (state) return state;

    // Older players without the JS API: seek the media element directly.
    const fallback = await this.tab.js<{
      position: number;
      duration: number | null;
      playing: boolean;
    } | null>(
      `(()=>{const v=document.querySelector('video'); if(!v) return null;` +
        `const d=isFinite(v.duration)?v.duration:null;` +
        `v.currentTime=d===null?${target}:Math.min(${target},Math.max(0,d-0.25));` +
        `return {position:v.currentTime,duration:d,playing:!v.paused};})()`,
    );
    if (!fallback) throw new Error('Nothing loaded to seek in');
    return fallback;
  }

  /**
   * Read the A–B section loop (and the current position/track), replacing it
   * first when `next` is given. The loop is enforced inside the page.
   */
  async loop(next?: LoopState): Promise<LoopState & { t: number | null; currentVideoId: string | null }> {
    const res = await this.tab.js<
      (LoopState & { t: number | null; currentVideoId: string | null }) | null
    >(loopScript(next));
    if (!res) throw new Error('No player to loop in');
    // A loop for another track is stale even if the watcher has not run yet.
    if (res.videoId && res.currentVideoId && res.videoId !== res.currentVideoId) {
      return (await this.tab.js<LoopState & { t: number | null; currentVideoId: string | null }>(
        loopScript(NO_LOOP),
      ))!;
    }
    return res;
  }

  /** Current repeat mode from the player bar button. */
  async repeatMode(): Promise<'off' | 'all' | 'one' | null> {
    const label = await this.tab.js<string | null>(
      "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
        ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Repeat'));" +
        "return b?b.getAttribute('aria-label'):null;})()",
    );
    if (!label) return null;
    const mode = label.replace(/^Repeat\s*/i, '').toLowerCase();
    return mode === 'one' || mode === 'all' ? mode : 'off';
  }

  async shuffle(on = true): Promise<boolean> {
    const cur = await this.tab.js<string | null>(
      "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
        ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Shuffle'));" +
        'return b?b.getAttribute(\'aria-label\'):null;})()',
    );
    if (cur == null) return false;
    const isOn = !cur.toLowerCase().includes('off') && cur !== 'Shuffle';
    if (isOn !== on) return await this.clickPlayerLabel(cur);
    return true;
  }

  async repeat(mode: 'off' | 'all' | 'one') {
    const wanted = { off: 'Repeat off', all: 'Repeat all', one: 'Repeat one' }[mode];
    for (let i = 0; i < 4; i++) {
      const cur = await this.tab.js<string | null>(
        "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Repeat'));" +
          'return b?b.getAttribute(\'aria-label\'):null;})()',
      );
      if (!cur) return 'no-button';
      if (cur === wanted) return cur;
      await this.clickPlayerLabel(cur);
      await sleep(200);
    }
    return await this.tab.js<string | null>(
      "(()=>{const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
        ".find(x=>(x.getAttribute('aria-label')||'').startsWith('Repeat'));" +
        'return b?b.getAttribute(\'aria-label\'):\'?\';})()',
    );
  }

  async nowPlaying(): Promise<NowPlaying> {
    const bar = await this.tab.js<{
      title: string | null;
      byline: string | null;
      time: string | null;
      volume: number | null;
      muted: boolean;
      thumb: string | null;
    }>(
      "(()=>{const b=document.querySelector('ytmusic-player-bar'); if(!b) return null;" +
        "const g=s=>{const e=b.querySelector(s); return e?e.textContent.trim():null;};" +
        "const v=document.querySelector('video');" +
        "const i=b.querySelector('img');" +
        'const thumb=i?i.src.replace(/=w\\d+-h\\d+/,"=w120-h120"):null;' +
        "return {title:g('.title'), byline:g('.byline'), time:g('.time-info')," +
        "volume:v?Math.round(v.volume*100):null, muted:v?v.muted:false, thumb};})()",
    );
    const playing = Boolean(
      await this.tab.js<boolean>(
        "(()=>{const v=document.querySelector('video');" +
          "if(v) return !v.paused && !v.ended;" +
          "const b=Array.from(document.querySelectorAll('ytmusic-player-bar button'))" +
          ".find(x=>x.getAttribute('aria-label')==='Pause'); return !!b;})()",
      ),
    );
    const liked = Boolean(
      await this.tab.js<boolean>(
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
      volume: bar?.volume ?? null,
      muted: bar?.muted ?? false,
      thumbnail: bar?.thumb ?? null,
    };
  }

  // ---- queue -----------------------------------------------------

  /** Navigate to YouTube Music's search page (SPA navigation, playback continues). */
  async searchPage(query: string, timeoutMs = 20000): Promise<boolean> {
    const ready =
      `(()=>{
        const q=${JSON.stringify(query.trim())}.toLowerCase();
        const input=document.querySelector('ytmusic-search-box input, input#input');
        const box=input?String(input.value||'').trim().toLowerCase():'';
        let url='';
        try {
          const m=/[?&]q=([^&]*)/.exec(location.href||'');
          if(m) url=decodeURIComponent(m[1].replace(/\\+/g,' ')).trim().toLowerCase();
        } catch(e) { /* malformed query */ }
        if(box!==q && url!==q) return false;
        const rows=[...document.querySelectorAll('ytmusic-responsive-list-item-renderer,ytmusic-two-row-item-renderer')];
        return rows.some((r)=>{
          const text=(r.innerText||'').trim();
          return text.length>3 && /(song|album|single|ep|playlist|video|artist|views|tracks?)/i.test(text);
        });
      })()`;
    const ok = await this.spa({ searchEndpoint: { query } }, ready, timeoutMs);
    // The URL/input can update a beat before the result list replaces the
    // previous query's rows; give the list time to settle.
    if (ok) await sleep(450);
    return ok;
  }

  async queueSize(): Promise<number> {
    return (
      (await this.tab.js<number>(
        "(()=>{try{return document.querySelector('ytmusic-app').queue.getItems().length}catch(e){return -1}})()",
      )) ?? -1
    );
  }

  /** Remove queue slots by their player queue index; indices stay valid in any order. */
  async removeQueueItems(indices: number[]): Promise<{ removed: number; remaining: number }> {
    const wanted = [...new Set(indices.map((i) => Math.floor(i)))].filter((i) => i >= 0);
    if (!wanted.length) return { removed: 0, remaining: await this.queueSize() };
    wanted.sort((a, b) => b - a);
    return (
      (await this.tab.js<{ removed: number; remaining: number }>(
        `(()=>{
          const app=document.querySelector('ytmusic-app');
          const q=app&&app.queue;
          if(!q) return {removed:0,remaining:-1};
          // The player's queue.removeItem() takes the item's queue id (the
          // watchEndpoint index), not the item object. Grouped entries wrap
          // it under the primary renderer and carry their own ids.
          const itemId=(it)=>{
            const w=it&&it.playlistPanelVideoWrapperRenderer;
            const r=(it&&it.playlistPanelVideoRenderer)||
              (w&&((w.primaryRenderer&&w.primaryRenderer.playlistPanelVideoRenderer)||
                (w.counterpart||[]).map((x)=>x&&x.playlistPanelVideoRenderer).find(Boolean)));
            const ep=r&&r.navigationEndpoint;
            const index=ep&&ep.watchEndpoint&&ep.watchEndpoint.index;
            return typeof index==='number'?String(index):'';
          };
          const before=q.getItems().length;
          for(const idx of ${JSON.stringify(wanted)}){
            const items=q.getItems();
            if(idx<0||idx>=items.length) continue;
            const id=itemId(items[idx]);
            if(!id) continue;
            try{ q.removeItem(id); }catch(e){}
          }
          const remaining=q.getItems().length;
          return {removed:Math.max(0,before-remaining),remaining};
        })()`,
      )) ?? { removed: 0, remaining: -1 }
    );
  }

  /**
   * Opens the action menu of the best-matching row on the current page.
   * Shared by "Add to queue" and "Download" so both pick the same row.
   */
  private async openRowMenu(
    rowSelector: string,
    match: {
      title?: string;
      artist?: string;
      videoId?: string;
      kind?: 'song' | 'album' | 'playlist';
    } = {},
  ): Promise<{ ok: boolean; text?: string; videoId?: string }> {
    // Dismiss any menu left over from an earlier action, otherwise clicking
    // the row button toggles a stale popup closed.
    await this.tab.js(
      `(()=>{const a=document.querySelector('ytmusic-app');` +
        `if(a)a.dispatchEvent(new CustomEvent('yt-close-popup-action',{bubbles:true,composed:true}));` +
        `document.body.click();return true;})()`,
    );
    await sleep(200);

    return (
      (await this.tab.js<{ ok: boolean; text?: string; videoId?: string }>(
        `(()=>{
          const norm=(s)=>(s||'').toLowerCase().replace(/\\s+/g,' ').trim();
          const core=(s)=>(s||'')
            .replace(/\\([^)]*\\)|\\[[^\\]]*\\]/g,' ')
            .replace(/\\s(?:feat|ft|with)\\b.*$/,'')
            .replace(/\\s+/g,' ')
            .trim();
          let rows=[...document.querySelectorAll(${JSON.stringify(rowSelector)})];
          const title=norm(${JSON.stringify(match.title ?? '')});
          const titleCore=core(title);
          const artist=norm(${JSON.stringify(match.artist ?? '')});
          const videoId=${JSON.stringify(match.videoId ?? '')};
          const kind=${JSON.stringify(match.kind ?? '')};
          const videoLink=(r)=>{
            const href=[...r.querySelectorAll('a[href]')]
              .map((a)=>a.getAttribute('href')||'')
              .find((h)=>/(?:[?&])v=/.test(h));
            const m=href?/(?:[?&])v=([A-Za-z0-9_-]+)/.exec(href):null;
            return m?m[1]:null;
          };
          const rowName=(r)=>{
            const line=((r.innerText||'').split('\\n')).map((s)=>s.trim()).find(Boolean);
            return norm(line||'');
          };
          const titleMatch=(name)=>{
            const rc=core(name);
            if(!titleCore||!rc) return false;
            return rc===titleCore||rc.includes(titleCore)||titleCore.includes(rc);
          };
          if(videoId){
            // Prefer the exact video. Otherwise only a playable row with a real
            // title match may stand in; never a different song, album or playlist.
            const exact=rows.filter((r)=>videoLink(r)===videoId);
            if(exact.length) rows=exact;
            else {
              rows=rows.filter((r)=>videoLink(r)!==null);
              if(!titleCore) return {ok:false};
              rows=rows.filter((r)=>titleMatch(rowName(r)));
              if(!rows.length) return {ok:false};
            }
          } else if(titleCore){
            // Albums/playlists have no video id to anchor them: require a title
            // match so stale search results cannot supply an unrelated album.
            rows=rows.filter((r)=>titleMatch(rowName(r)));
            if(!rows.length) return {ok:false};
          }
          const score=(r)=>{
            const lines=(r.innerText||'').split('\\n').map(norm).filter(Boolean);
            const rowTitle=lines[0]||'';
            const meta=lines.slice(1).join(' ');
            let s=0;
            if(videoId){
              if(videoLink(r)===videoId) s+=50;
              else if((r.innerHTML||'').includes(videoId)) s+=10;
            }
            const rowCore=core(rowTitle);
            if(titleCore){
              if(rowCore===titleCore) s+=8;
              else if(rowCore.includes(titleCore)||titleCore.includes(rowCore)) s+=4;
              else if(meta.includes(title)) s+=1;
            }
            if(artist&&meta.includes(artist)) s+=2;
            // Prefer the requested kind when a title exists as both a song and
            // an album/playlist on the same results page.
            if(kind==='album'&&/\\b(album|ep|single)\\b/.test(meta)) s+=2;
            if(kind==='playlist'&&/\\bplaylist\\b/.test(meta)) s+=2;
            if(kind==='song'&&/\\b(song|video)\\b/.test(meta)) s+=1;
            // Official tracks do not carry a view count; fan uploads do.
            if(!/\\d+[km]? views/.test(meta)) s+=1;
            return s;
          };
          let idx=-1, best=-1;
          rows.forEach((r,i)=>{const s=score(r); if(s>best){best=s;idx=i}});
          const row=rows[idx];
          if(!row) return {ok:false};
          row.scrollIntoView({block:'center'});
          const btn=row.querySelector('ytmusic-menu-renderer button[aria-label="Action menu"]')||row.querySelector('ytmusic-menu-renderer button');
          if(!btn) return {ok:false};
          btn.click();
          const found=videoLink(row);
          return {ok:true,text:(row.innerText||'').replace(/\\n/g,' | ').slice(0,110),videoId:found||undefined};
        })()`,
      )) ?? { ok: false }
    );
  }

  /**
   * Downloads one row on the current page by choosing "Download" from its menu.
   * A row whose file is already stored offers "Remove download" instead, so
   * this never un-downloads anything.
   */
  async downloadRow(
    rowSelector: string,
    match: { title?: string; artist?: string; videoId?: string } = {},
  ): Promise<{
    ok: boolean;
    action: 'downloaded' | 'already_downloaded' | 'menu_failed';
    videoId?: string;
  }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const opened = await this.openRowMenu(rowSelector, match);
      if (!opened.ok) continue;

      for (let i = 0; i < 20; i++) {
        await sleep(120);
        const res = await this.tab.js<{ state: string }>(
          `(()=>{
            const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')];
            if(!popups.length) return {state:'waiting'};
            const visible=popups.filter((p)=>p.getBoundingClientRect().width>0);
            const popup=visible[visible.length-1]||popups[popups.length-1];
            const item=popup.querySelector('ytmusic-menu-service-item-download-renderer');
            if(!item) return {state:'no_item'};
            // The renderer can hold a hidden "Delete from downloads" entry and
            // a visible Download entry; textContent sees the hidden one too.
            const text=(item.textContent||'').trim().toLowerCase();
            if(!text) return {state:'waiting'};
            if(text.includes('remove')||text.includes('delete')) return {state:'already_downloaded'};
            if(!text.includes('download')) return {state:'no_item'};
            const clickable=[...item.querySelectorAll('tp-yt-paper-item')]
              .find((e)=>!e.hasAttribute('hidden')&&e.getBoundingClientRect().width>0)||item;
            clickable.click();
            return {state:'downloaded'};
          })()`,
        );
        const state = res?.state;
        if (state === 'downloaded' || state === 'already_downloaded') {
          await this.closeMenu();
          return { ok: true, action: state, videoId: opened.videoId };
        }
        if (state === 'no_item') break;
      }
      await this.closeMenu();
    }
    return { ok: false, action: 'menu_failed' };
  }

  /**
   * Download the track in the player bar. Used when an exact video id must be
   * loaded (the watch page), not a search result that may be a different
   * release. The menu item reads "Delete from downloads" when it is stored.
   */
  async downloadPlayerBarSong(): Promise<{
    ok: boolean;
    action: 'downloaded' | 'already_downloaded' | 'menu_failed';
  }> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const opened = await this.tab.js<boolean>(
        `(()=>{
          const a=document.querySelector('ytmusic-app');
          if(a)a.dispatchEvent(new CustomEvent('yt-close-popup-action',{bubbles:true,composed:true}));
          const bar=document.querySelector('ytmusic-player-bar');
          const b=bar&&bar.querySelector('ytmusic-menu-renderer button');
          if(!b) return false;
          b.click(); return true;
        })()`,
      );
      if (!opened) {
        await sleep(300);
        continue;
      }

      for (let i = 0; i < 20; i++) {
        await sleep(120);
        const res = await this.tab.js<{ state: string }>(
          `(async()=>{
            const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));
            const read=()=>{
              const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((p)=>p.getBoundingClientRect().width>0);
              const popup=popups[popups.length-1];
              if(!popup) return null;
              const item=popup.querySelector('ytmusic-menu-service-item-download-renderer');
              return item?{item,text:(item.textContent||'').trim().toLowerCase()}:null;
            };
            let found=read();
            if(!found) return {state:'waiting'};
            let text=found.text;
            if(!text) return {state:'waiting'};
            if(text.includes('delete')||text.includes('remove')) return {state:'already_downloaded'};
            if(!text.includes('download')) return {state:'no_item'};
            // The local download index can take a moment to hydrate after a
            // navigation; avoid re-downloading a stored track.
            await sleep(1200);
            found=read();
            if(!found) return {state:'waiting'};
            text=found.text;
            if(text.includes('delete')||text.includes('remove')) return {state:'already_downloaded'};
            if(!text.includes('download')) return {state:'no_item'};
            const clickable=[...found.item.querySelectorAll('tp-yt-paper-item')]
              .find((e)=>!e.hasAttribute('hidden')&&e.getBoundingClientRect().width>0)||found.item;
            clickable.click();
            return {state:'downloaded'};
          })()`,
        );
        const state = res?.state;
        if (state === 'downloaded' || state === 'already_downloaded') {
          await this.closeMenu();
          return { ok: true, action: state };
        }
        if (state === 'no_item') break;
      }
      await this.closeMenu();
    }
    return { ok: false, action: 'menu_failed' };
  }

  /** Wait for a download started from the player bar menu to finish. */
  async waitPlayerBarDownload(
    opts: { timeoutMs?: number; onProgress?: (state: string) => void } = {},
  ): Promise<'downloaded' | 'timeout'> {
    const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
    let lastToast = '';
    for (let i = 0; Date.now() < deadline; i++) {
      await sleep(1000);
      const toast = (await this.downloadProgress().catch(() => null)) ?? '';
      if (toast && toast !== lastToast) {
        lastToast = toast;
        opts.onProgress?.(toast);
      }
      if (/downloaded/i.test(toast) && !/downloading/i.test(toast)) return 'downloaded';
      if (i % 4 === 3) {
        const opened = await this.tab.js<boolean>(
          `(()=>{const bar=document.querySelector('ytmusic-player-bar');` +
            `const b=bar&&bar.querySelector('ytmusic-menu-renderer button');` +
            `if(!b) return false; b.click(); return true;})()`,
        );
        if (opened) {
          await sleep(450);
          const text = await this.tab.js<string | null>(
            `(()=>{const ps=[...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((p)=>p.getBoundingClientRect().width>0);` +
              `const p=ps[ps.length-1]; if(!p) return null;` +
              `const item=p.querySelector('ytmusic-menu-service-item-download-renderer');` +
              `return item?((item.textContent||'').trim().toLowerCase()):null;})()`,
          );
          await this.closeMenu();
          if (text && /delete|remove/.test(text)) return 'downloaded';
        }
      }
      opts.onProgress?.('downloading…');
    }
    return 'timeout';
  }

  /**
   * The header's download control state: an album page has a button labelled
   * "Download"/"Remove download", a playlist page only exposes the item in the
   * header's Action menu. The toast is included as a second signal.
   */
  async pageDownloadState(): Promise<{
    hasHeader: boolean;
    label: string | null;
    toast: string | null;
  }> {
    return (
      (await this.tab.js<{
        hasHeader: boolean;
        label: string | null;
        toast: string | null;
      }>(
        `(()=>{
          const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer,ytmusic-header-renderer');
          let label=null;
          if(h){
            label=[...h.querySelectorAll('button,[role="button"]')]
              .map((b)=>(b.getAttribute('aria-label')||b.innerText||'').trim())
              .find((t)=>/download/i.test(t))||null;
          }
          const toast=[...document.querySelectorAll('tp-yt-paper-toast, ytmusic-video-download-toast-renderer')]
            .map((e)=>(e.innerText||'').trim())
            .find((s)=>/Downloading|Downloaded/i.test(s))||null;
          return {hasHeader:!!h,label,toast};
        })()`,
      )) ?? { hasHeader: false, label: null, toast: null }
    );
  }

  /** Click the album header's Download button, if the page has one. */
  async clickHeaderDownload(): Promise<'clicked' | 'already_downloaded' | 'none'> {
    return (
      (await this.tab.js<'clicked' | 'already_downloaded' | 'none'>(
        `(()=>{
          const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer,ytmusic-header-renderer');
          if(!h) return 'none';
          const b=[...h.querySelectorAll('button,[role="button"]')].find((x)=>{
            const l=(x.getAttribute('aria-label')||'').trim().toLowerCase();
            return l==='download'||l==='downloaded'||l.startsWith('remove')||l.startsWith('delete');
          });
          if(!b) return 'none';
          const l=(b.getAttribute('aria-label')||'').trim().toLowerCase();
          if(l==='downloaded'||l.includes('remove')||l.includes('delete')) return 'already_downloaded';
          b.click(); return 'clicked';
        })()`,
      )) ?? 'none'
    );
  }

  /** Click Download in an album/playlist page's header Action menu. */
  async clickHeaderMenuDownload(): Promise<
    'clicked' | 'already_downloaded' | 'in_progress' | 'none'
  > {
    await this.closeMenu();
    return (
      (await this.tab.js<'clicked' | 'already_downloaded' | 'in_progress' | 'none'>(
        `(async()=>{
          const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));
          const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer,ytmusic-header-renderer');
          if(!h) return 'none';
          const btn=h.querySelector('ytmusic-menu-renderer button[aria-label="Action menu"]')||h.querySelector('ytmusic-menu-renderer button');
          if(!btn) return 'none';
          btn.click();
          await sleep(500);
          const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((p)=>p.getBoundingClientRect().width>0);
          const popup=popups[popups.length-1];
          if(!popup) return 'none';
          const items=[...popup.querySelectorAll('ytmusic-menu-service-item-download-renderer,ytmusic-menu-service-item-renderer')];
          const item=items.find((e)=>/download/i.test((e.textContent||'')));
          if(!item) return 'none';
          const text=(item.textContent||'').trim().toLowerCase();
          if(text.includes('remove')||text.includes('delete')) return 'already_downloaded';
          if(text.includes('cancel')) return 'in_progress';
          const clickable=[...item.querySelectorAll('tp-yt-paper-item')]
            .find((e)=>!e.hasAttribute('hidden')&&e.getBoundingClientRect().width>0)||item;
          clickable.click();
          return 'clicked';
        })()`,
      )) ?? 'none'
    );
  }

  /** Read the header menu's download item, leaving the menu closed. */
  async headerDownloadItemText(): Promise<string | null> {
    await this.closeMenu();
    const text = await this.tab
      .js<string | null>(
        `(async()=>{
          const sleep=(ms)=>new Promise((r)=>setTimeout(r,ms));
          const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer,ytmusic-header-renderer');
          if(!h) return null;
          const btn=h.querySelector('ytmusic-menu-renderer button[aria-label="Action menu"]')||h.querySelector('ytmusic-menu-renderer button');
          if(!btn) return null;
          btn.click();
          await sleep(450);
          const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((p)=>p.getBoundingClientRect().width>0);
          const popup=popups[popups.length-1];
          if(!popup) return null;
          const item=[...popup.querySelectorAll('ytmusic-menu-service-item-download-renderer,ytmusic-menu-service-item-renderer')]
            .find((e)=>/download/i.test((e.textContent||'')));
          return item?((item.textContent||'').trim()):null;
        })()`,
      )
      .catch(() => null);
    await this.closeMenu();
    return text ?? null;
  }

  /**
   * Download the album/playlist on the current page, then wait for the app to
   * finish. Albums expose a header button; playlists use the Action menu.
   */
  async downloadPage(
    opts: {
      timeoutMs?: number;
      onProgress?: (state: string) => void;
    } = {},
  ): Promise<{
    ok: boolean;
    action: 'downloaded' | 'already_downloaded' | 'no_download' | 'timeout';
    message?: string;
  }> {
    const timeout = opts.timeoutMs ?? 15 * 60_000;
    const deadline = Date.now() + timeout;
    const first = await this.pageDownloadState();
    if (first.label && /^(downloaded|remove|delete)/i.test(first.label)) {
      return { ok: true, action: 'already_downloaded' };
    }

    let clicked: 'clicked' | 'already_downloaded' | 'in_progress' | 'none' = 'none';
    for (let attempt = 0; attempt < 2 && clicked === 'none'; attempt++) {
      clicked = await this.clickHeaderDownload();
      if (clicked === 'none') clicked = await this.clickHeaderMenuDownload();
      if (clicked === 'none') await sleep(700);
    }
    await this.closeMenu();
    if (clicked === 'already_downloaded') return { ok: true, action: 'already_downloaded' };
    if (clicked === 'none') {
      return {
        ok: false,
        action: 'no_download',
        message: 'the page offers no Download action',
      };
    }

    let lastToast = '';
    let retried = false;
    for (let i = 0; Date.now() < deadline; i++) {
      await sleep(1000);
      const state = await this.pageDownloadState();
      const toast = state.toast ?? '';
      if (toast && toast !== lastToast) {
        lastToast = toast;
        opts.onProgress?.(toast);
      }
      if (/downloaded/i.test(toast) && !/downloading/i.test(toast)) {
        return { ok: true, action: 'downloaded' };
      }
      if (state.label && /^(downloaded|remove|delete)/i.test(state.label)) {
        return { ok: true, action: 'downloaded' };
      }
      if (state.label && /downloading/i.test(state.label)) {
        opts.onProgress?.('downloading…');
      }

      // Playlists have no header button: reopen the menu occasionally to read
      // its state, and retry once if the click clearly did not register.
      if (i > 0 && i % 5 === 0) {
        const text = await this.headerDownloadItemText().catch(() => null);
        if (text && /remove|delete/i.test(text)) return { ok: true, action: 'downloaded' };
        if (text && /download/i.test(text) && !/cancel/i.test(text) && !retried && i > 30) {
          retried = true;
          await this.clickHeaderMenuDownload();
          await this.closeMenu();
        }
      }
      opts.onProgress?.(
        state.label && /download/i.test(state.label) && !/remove/i.test(state.label)
          ? `download: ${state.label}`
          : 'downloading…',
      );
    }
    return {
      ok: false,
      action: 'timeout',
      message: 'the download did not finish in time',
    };
  }

  /**
   * Wait for a row download started by downloadRow to finish. The app swaps
   * "Download" for "Remove download" once the track is stored.
   */
  async waitRowDownload(
    rowSelector: string,
    match: { title?: string; artist?: string; videoId?: string } = {},
    opts: { timeoutMs?: number; onProgress?: (state: string) => void } = {},
  ): Promise<'downloaded' | 'timeout'> {
    const deadline = Date.now() + (opts.timeoutMs ?? 5 * 60_000);
    let lastToast = '';
    for (let i = 0; Date.now() < deadline; i++) {
      await sleep(1000);
      const toast = (await this.downloadProgress().catch(() => null)) ?? '';
      if (toast && toast !== lastToast) {
        lastToast = toast;
        opts.onProgress?.(toast);
      }
      if (/downloaded/i.test(toast) && !/downloading/i.test(toast)) return 'downloaded';
      if (i % 4 === 3) {
        if (await this.openRowMenu(rowSelector, match)) {
          const text = ((await this.downloadItemText()) ?? '').toLowerCase();
          await this.closeMenu();
          if (text.includes('remove') || text.includes('delete')) return 'downloaded';
        }
      }
      opts.onProgress?.('downloading…');
    }
    return 'timeout';
  }

  /**
   * Adds one row on the current page to the player's own queue, by opening that
   * row's menu and clicking "Add to queue". Selects by index when given,
   * otherwise by best title/artist match.
   */
  async queueAddRow(
    rowSelector: string,
    match: { title?: string; artist?: string; kind?: 'song' | 'album' | 'playlist' } = {},
  ): Promise<{ added: boolean; row: string | null }> {
    return this.queueMenuRow(rowSelector, match, 'Add to queue');
  }

  /**
   * Insert one row after the current queue item, leaving the rest of the queue
   * in place. Albums/playlists insert all of their tracks.
   */
  async playNextRow(
    rowSelector: string,
    match: { title?: string; artist?: string; kind?: 'song' | 'album' | 'playlist' } = {},
  ): Promise<{ added: boolean; row: string | null }> {
    return this.queueMenuRow(rowSelector, match, 'Play next');
  }

  /**
   * Insert an album/playlist after the current queue item from its own page.
   * `browseId` is the album browse id, or `VL<playlistId>` for a playlist.
   */
  async playNextPage(
    title: string,
    artist: string,
    browseId: string,
  ): Promise<{ added: boolean; row: string | null }> {
    return this.pageMenuRow(title, artist, browseId, 'Play next');
  }

  /**
   * Append an album/playlist to the end of the queue from its own page.
   * `browseId` is the album browse id, or `VL<playlistId>` for a playlist.
   */
  async queueAddPage(
    title: string,
    artist: string,
    browseId: string,
  ): Promise<{ added: boolean; row: string | null }> {
    return this.pageMenuRow(title, artist, browseId, 'Add to queue');
  }

  /** Choose a queue action from the header menu of an album/playlist page. */
  private async pageMenuRow(
    title: string,
    artist: string,
    browseId: string,
    label: 'Play next' | 'Add to queue',
  ): Promise<{ added: boolean; row: string | null }> {
    const before = await this.queueSize();
    const needle = title.toLowerCase().replace(/\s+/g, ' ').trim();
    // Match the header's own title line, not just any text on the page. A
    // stale header from a previous album (even by the same artist) must not
    // satisfy the wait and receive the queue action. The artist line comes
    // before the title, so check every line rather than only the first.
    const ready =
      `(()=>{const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer');` +
      `if(!h) return false; const lines=(h.innerText||'').split('\\n').map((s)=>s.toLowerCase().replace(/\\s+/g,' ').trim()).filter(Boolean);` +
      `return lines.includes(${JSON.stringify(needle)});})()`;

    const navigated = await this.spa({ browseEndpoint: { browseId } }, ready, 15000).catch(() => false);
    if (!navigated) return { added: false, row: null };

    for (let attempt = 0; attempt < 2; attempt++) {
      const clicked = await this.tab
        .js<boolean>(
          `(async()=>{
            const wait=(ms)=>new Promise((r)=>setTimeout(r,ms));
            const h=document.querySelector('ytmusic-responsive-header-renderer,ytmusic-detail-header-renderer');
            if(!h) return false;
            const btn=h.querySelector('ytmusic-menu-renderer button[aria-label="Action menu"]')||h.querySelector('ytmusic-menu-renderer button');
            if(!btn) return false;
            const app=document.querySelector('ytmusic-app');
            if(app) app.dispatchEvent(new CustomEvent('yt-close-popup-action',{bubbles:true,composed:true}));
            btn.click();
            // The menu mounts asynchronously; poll instead of waiting a fixed
            // half second for it to appear.
            const deadline=Date.now()+1200;
            while(Date.now()<deadline){
              const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')].filter((p)=>p.getBoundingClientRect().width>0);
              const popup=popups[popups.length-1];
              if(popup){
                const items=[...popup.querySelectorAll('tp-yt-paper-item,ytmusic-menu-service-item-renderer,ytmusic-menu-navigation-item-renderer')];
                const target=items.find((e)=>(e.innerText||'').trim().toLowerCase().includes(${JSON.stringify(label.toLowerCase())}));
                if(target){ target.click(); return true; }
              }
              await wait(40);
            }
            return false;
          })()`,
        )
        .catch(() => false);
      if (!clicked) continue;

      for (let i = 0; i < 30; i++) {
        if ((await this.queueSize()) > before) return { added: true, row: 'header' };
        await sleep(100);
      }
    }

    return { added: false, row: null };
  }

  private async queueMenuRow(
    rowSelector: string,
    match: { title?: string; artist?: string; kind?: 'song' | 'album' | 'playlist' },
    label: 'Add to queue' | 'Play next',
  ): Promise<{ added: boolean; row: string | null }> {
    const before = await this.queueSize();

    for (let attempt = 0; attempt < 2; attempt++) {
      const opened = await this.openRowMenu(rowSelector, match);
      if (!opened.ok) continue;

      for (let i = 0; i < 20; i++) {
        await sleep(120);
        const clicked = await this.tab.js<boolean>(
          `(()=>{
            const popups=[...document.querySelectorAll('ytmusic-menu-popup-renderer')];
            if(!popups.length) return false;
            // The most recently opened menu is the last one with layout; YouTube
            // keeps aria-hidden on a wrapper even while the menu is visible.
            const visible=popups.filter((p)=>p.getBoundingClientRect().width>0);
            const popup=visible[visible.length-1]||popups[popups.length-1];
            const items=[...popup.querySelectorAll('tp-yt-paper-item,ytmusic-menu-service-item-renderer,ytmusic-menu-navigation-item-renderer')];
            const target=items.find((e)=>(e.innerText||'').trim().toLowerCase().includes(${JSON.stringify(label.toLowerCase())}));
            if(!target) return false; target.click(); return true;
          })()`,
        );
        if (clicked) break;
      }

      // The queue grows asynchronously; poll instead of comparing immediately.
      for (let i = 0; i < 24; i++) {
        if ((await this.queueSize()) > before) {
          return { added: true, row: opened.text ?? null };
        }
        await sleep(100);
      }
    }

    return { added: false, row: null };
  }

  async queueItems(): Promise<
    Array<{
      index: number;
      title: string;
      byline: string;
      length: string | null;
      current: boolean;
      videoId: string | null;
    }>
  > {
    return (
      (await this.tab.js<
        Array<{
          index: number;
          title: string;
          byline: string;
          length: string | null;
          current: boolean;
          videoId: string | null;
        }>
      >(
        `(()=>{
          const app=document.querySelector('ytmusic-app');
          let items=[]; try{items=app.queue.getItems()}catch(e){return []}
          let cur=-1; try{cur=app.queue.getCurrentItemIndex()}catch(e){}
          const text=(n)=>n?(n.runs?n.runs.map((x)=>x.text).join(''):(n.simpleText||'')):'';
          const out=[];
          items.forEach((it,i)=>{
            // A slot is either a video renderer or a wrapper around a primary
            // item plus counterparts (alternate versions YouTube groups).
            const w=it.playlistPanelVideoWrapperRenderer;
            const entries=w?[w.primaryRenderer,...(w.counterpart||[])]:[it];
            for(const entry of entries){
              const r=entry&&entry.playlistPanelVideoRenderer;
              if(!r) continue;
              out.push({index:i,title:text(r.title),
                byline:text(r.longBylineText||r.shortBylineText),
                length:r.lengthText?r.lengthText.simpleText:null,
                current:i===cur, videoId:r.videoId??null});
            }
          });
          return out;
        })()`,
      )) ?? []
    );
  }

  /** Video id of the queue entry `delta` steps from the current one, if any. */
  async queueAdjacentVideoId(delta: 1 | -1): Promise<string | null> {
    return (
      (await this.tab.js<string | null>(
        `(()=>{
          const app=document.querySelector('ytmusic-app');
          let items=[]; try{items=app.queue.getItems()}catch(e){return null}
          let cur=-1; try{cur=app.queue.getCurrentItemIndex()}catch(e){return null}
          const videoId=(it)=>{
            const w=it&&it.playlistPanelVideoWrapperRenderer;
            const entries=w?[w.primaryRenderer,...(w.counterpart||[])]:[it];
            for(const entry of entries){
              const r=entry&&entry.playlistPanelVideoRenderer;
              if(r&&r.videoId) return r.videoId;
            }
            return null;
          };
          for(let i=cur+${delta}; i>=0 && i<items.length; i+=${delta}){
            const id=videoId(items[i]);
            if(id) return id;
          }
          return null;
        })()`,
      )) ?? null
    );
  }

  async downloadProgress(): Promise<string | null> {
    return await this.tab.js<string | null>(
      "(()=>{const els=Array.from(document.querySelectorAll(" +
        "'tp-yt-paper-toast, ytmusic-video-download-toast-renderer'));" +
        "const t=els.map(e=>(e.innerText||'').trim())" +
        ".find(s=>/Downloading|Downloaded/.test(s)); return t||null;})()",
    );
  }
}
