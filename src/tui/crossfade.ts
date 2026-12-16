/**
 * Audio crossfades between tracks.
 *
 * The YouTube Music page only owns one <video>, so the next track is preloaded
 * (muted) in a lightweight embed player in a second headless tab. During the
 * overlap the main track fades down while the embed fades up; when the queue
 * advances, the native player is muted, seeked to the embed's position and
 * unmuted before the embed stops. If the embed cannot load, the transition
 * falls back to a straight switch without leaving either player silent.
 */
import { Cdp, HEADLESS_PORT } from '../cdp.js';
import type { Client } from '../client.js';

const PRELOAD_LEAD = 4;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Equal-power gains for overlap fraction p (0..1): out fades down, in fades up. */
export function crossfadeGains(p: number): { out: number; inn: number } {
  const t = Math.min(1, Math.max(0, p));
  return { out: Math.cos((t * Math.PI) / 2), inn: Math.sin((t * Math.PI) / 2) };
}

export interface CrossfadeNudge {
  videoId: string | null;
  nextVideoId: string | null;
  remaining: number | null;
  playing: boolean;
  muted: boolean;
}

interface MainState {
  id: string | null;
  t: number;
  d: number | null;
  st: number | null;
  ready: number;
  paused: boolean;
  vol: number;
  muted: boolean;
}

interface AuxState {
  t: number;
  d: number | null;
  paused: boolean;
  ready: number;
  vol: number;
  muted: boolean;
  /** RMS of the actual audio signal (0..1) when the analyser is attached. */
  rms: number;
  ctx: string | null;
}

const MAIN_STATE = `(()=>{
  const el=document.querySelector('ytmusic-player');
  const pl=el&&el.getPlayer?el.getPlayer():null;
  const v=document.querySelector('video');
  if(!pl||!v) return null;
  const d=pl.getDuration();
  return {id:pl.getVideoData?pl.getVideoData().video_id:null,
    t:Number(pl.getCurrentTime())||0, d:Number.isFinite(d)&&d>0?d:null,
    st:pl.getPlayerState(), ready:v.readyState, paused:v.paused,
    vol:v.volume, muted:v.muted};
})()`;

const AUX_RMS = `(()=>{
  let rms=0, state=null;
  try{
    const s=window.__ytmXfadeAudio;
    if(s&&s.an){
      state=s.ctx&&s.ctx.state||null;
      s.an.getByteTimeDomainData(s.buf);
      let sum=0;
      for(let i=0;i<s.buf.length;i++){const x=(s.buf[i]-128)/128; sum+=x*x;}
      rms=Math.sqrt(sum/s.buf.length);
    }
  }catch(e){}
  return {rms,state};
})()`;

const AUX_STATE = `(()=>{
  const v=document.querySelector('video');
  if(!v) return null;
  const a=${AUX_RMS};
  return {t:v.currentTime, d:Number.isFinite(v.duration)?v.duration:null,
    paused:v.paused, ready:v.readyState, vol:v.volume, muted:v.muted,
    rms:a.rms, ctx:a.state};
})()`;

export class Crossfader {
  private aux: Cdp | null = null;
  private targetId: string | null = null;
  private busy = false;
  private disposed = false;
  private attemptedFor: string | null = null;
  private lastVideoId: string | null = null;
  private baseVol = 1;

  constructor(
    private readonly client: Client,
    public readonly seconds = 3,
  ) {}

  get enabled(): boolean {
    return !this.disposed && this.seconds > 0;
  }

  get active(): boolean {
    return this.busy;
  }

  private async mainState(): Promise<MainState | null> {
    return (await this.client.tab.js<MainState | null>(MAIN_STATE).catch(() => null)) ?? null;
  }

  private async mainSet(
    volume: number,
    muted = false,
  ): Promise<MainState | null> {
    const expr = `(()=>{
      const el=document.querySelector('ytmusic-player');
      const pl=el&&el.getPlayer?el.getPlayer():null;
      const v=document.querySelector('video');
      if(!pl||!v) return null;
      v.volume=${Math.max(0, Math.min(1, volume))};
      v.muted=${muted ? 'true' : 'false'};
      const d=pl.getDuration();
      return {id:pl.getVideoData?pl.getVideoData().video_id:null,
        t:Number(pl.getCurrentTime())||0, d:Number.isFinite(d)&&d>0?d:null,
        st:pl.getPlayerState(), ready:v.readyState, paused:v.paused,
        vol:v.volume, muted:v.muted};
    })()`;
    return (await this.client.tab.js<MainState | null>(expr).catch(() => null)) ?? null;
  }

  private async mainSeek(t: number): Promise<void> {
    await this.client.tab
      .js(
        `(()=>{const el=document.querySelector('ytmusic-player');` +
          `const pl=el&&el.getPlayer?el.getPlayer():null; if(pl) pl.seekTo(${Math.max(0, t)}); return true;})()`,
      )
      .catch(() => undefined);
  }

  private async auxState(): Promise<AuxState | null> {
    if (!this.aux) return null;
    return (await this.aux.evaluate<AuxState | null>(AUX_STATE).catch(() => null)) ?? null;
  }

  private async auxSet(
    volume: number,
    opts: { play?: boolean; muted?: boolean } = {},
  ): Promise<AuxState | null> {
    if (!this.aux) return null;
    const muted = opts.muted ?? false;
    const play = opts.play ?? true;
    const expr = `(()=>{
      const v=document.querySelector('video'); if(!v) return null;
      v.volume=${Math.max(0, Math.min(1, volume))};
      v.muted=${muted ? 'true' : 'false'};
      ${play ? 'if(v.paused) v.play().catch(()=>{});' : ''}
      const a=${AUX_RMS};
      return {t:v.currentTime, d:Number.isFinite(v.duration)?v.duration:null,
        paused:v.paused, ready:v.readyState, vol:v.volume, muted:v.muted,
        rms:a.rms, ctx:a.state};
    })()`;
    return (await this.aux.evaluate<AuxState | null>(expr).catch(() => null)) ?? null;
  }

  private async closeAux(): Promise<void> {
    const cdp = this.aux;
    const id = this.targetId;
    this.aux = null;
    this.targetId = null;
    if (cdp) {
      try {
        await cdp.evaluate(
          `(()=>{const v=document.querySelector('video'); if(v){v.pause(); v.volume=0; v.muted=true;} return true;})()`,
        );
      } catch {
        /* page already gone */
      }
      cdp.close();
    }
    if (id) {
      await fetch(`http://127.0.0.1:${HEADLESS_PORT}/json/close/${id}`, {
        signal: AbortSignal.timeout(2000),
      }).catch(() => undefined);
    }
  }

  private async openAux(videoId: string, timeoutMs: number): Promise<void> {
    let cdp: Cdp | null = null;
    let targetId: string | null = null;
    try {
      const res = await fetch(
        `http://127.0.0.1:${HEADLESS_PORT}/json/new?${encodeURIComponent('about:blank')}`,
        { method: 'PUT', signal: AbortSignal.timeout(5000) },
      );
      if (!res.ok) throw new Error(`could not open auxiliary player: ${res.status}`);
      const created = (await res.json()) as { id?: string; webSocketDebuggerUrl?: string };
      if (!created.id || !created.webSocketDebuggerUrl) {
        throw new Error('auxiliary player returned no target');
      }
      targetId = created.id;
      cdp = await Cdp.connect(created.webSocketDebuggerUrl);
      await cdp.send('Page.enable', {}, 3000);
      await cdp.send('Network.enable', {}, 3000);
      await cdp.send(
        'Network.setExtraHTTPHeaders',
        { headers: { Referer: 'https://music.youtube.com/' } },
        3000,
      );
      // Keep the preloaded player silent without using YouTube's `mute=1`
      // parameter: the embed otherwise restores that muted state later, right
      // in the middle of the handoff. We mute the media element ourselves and
      // release it when the overlap starts.
      await cdp.send(
        'Page.addScriptToEvaluateOnNewDocument',
        {
          source: `(()=>{
            window.__ytmXfadeAux='hold';
            const mute=(e)=>{
              if(window.__ytmXfadeAux!=='hold') return;
              const v=e&&e.target&&e.target.tagName==='VIDEO'?e.target:document.querySelector('video');
              if(!v) return;
              if(!v.muted||v.volume!==0){ v.muted=true; v.volume=0; }
            };
            const mo=new MutationObserver(()=>mute());
            mo.observe(document.documentElement,{childList:true,subtree:true});
            for(const ev of ['loadedmetadata','play','playing','canplay'])
              document.addEventListener(ev,mute,true);
            mute();
          })()`,
        },
        3000,
      );
      const url =
        `https://www.youtube.com/embed/${encodeURIComponent(videoId)}` +
        `?autoplay=1&controls=0&playsinline=1&enablejsapi=1&origin=` +
        encodeURIComponent('https://music.youtube.com');
      await cdp.send(
        'Page.navigate',
        { url, referrer: 'https://music.youtube.com/' },
        5000,
      );
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !this.disposed) {
        await sleep(90);
        const s = await cdp.evaluate<AuxState | null>(AUX_STATE).catch(() => null);
        if (s && s.ready >= 2 && s.t > 0.05 && s.d != null && s.d > 5) {
          await cdp.evaluate(
            `(async()=>{
              window.__ytmXfadeAux='go';
              const v=document.querySelector('video'); if(!v) return null;
              v.muted=true; v.volume=0; v.pause(); try{v.currentTime=0;}catch(e){}
              try{
                if(!window.__ytmXfadeAudio){
                  const AC=window.AudioContext||window.webkitAudioContext;
                  if(AC){
                    const ctx=new AC();
                    const src=ctx.createMediaElementSource(v);
                    const an=ctx.createAnalyser();
                    an.fftSize=256;
                    src.connect(an); an.connect(ctx.destination);
                    window.__ytmXfadeAudio={ctx,an,buf:new Uint8Array(an.fftSize)};
                  }
                }
                const s=window.__ytmXfadeAudio;
                if(s&&s.ctx.state==='suspended') await s.ctx.resume().catch(()=>{});
              }catch(e){}
              return true;
            })()`,
          );
          this.aux = cdp;
          this.targetId = targetId;
          return;
        }
      }
      throw new Error('auxiliary player did not become ready');
    } catch (e) {
      cdp?.close();
      if (targetId) {
        await fetch(`http://127.0.0.1:${HEADLESS_PORT}/json/close/${targetId}`, {
          signal: AbortSignal.timeout(2000),
        }).catch(() => undefined);
      }
      throw e;
    }
  }

  /**
   * While a crossfade is in progress, keep any newly loaded native video muted
   * so the incoming track cannot blip before the handoff seeks and unmutes it.
   */
  private async mainGuard(on: boolean, hold = on): Promise<void> {
    await this.client.tab
      .js(
        `(()=>{
          const g=window.__ytmXfadeGuard||(window.__ytmXfadeGuard={on:false,hold:false,handler:null});
          g.on=${on ? 'true' : 'false'};
          g.hold=${hold ? 'true' : 'false'};
          if(!g.handler){
            g.handler=(e)=>{
              if(!g.on||!e.target||e.target.tagName!=='VIDEO') return;
              if(e.type==='volumechange'&&!g.hold) return;
              if(!e.target.muted||e.target.volume!==0){ e.target.muted=true; e.target.volume=0; }
            };
            for(const ev of ['loadstart','emptied','loadedmetadata','play','playing','volumechange'])
              document.addEventListener(ev,g.handler,true);
          }
          const v=document.querySelector('video');
          if(g.on && v && (g.hold || !v.muted || v.volume!==0)){ v.muted=true; v.volume=0; }
          return true;
        })()`,
      )
      .catch(() => undefined);
  }

  private async restoreMain(volume: number): Promise<void> {
    await this.mainGuard(false);
    await this.mainSet(volume, false);
  }

  /** Fade main out while the auxiliary player fades in. */
  private async fadeToAux(
    oldId: string,
    nextId: string,
    duration: number,
  ): Promise<'done' | 'advanced' | 'aborted'> {
    const start = Date.now();
    await this.mainGuard(true, false);
    await this.auxSet(0, { play: true, muted: false });
    let silentMs = 0;
    for (;;) {
      if (this.disposed) return 'aborted';
      const p = Math.min(1, (Date.now() - start) / Math.max(0.05, duration * 1000));
      const gains = crossfadeGains(p);
      const main = await this.mainSet(this.baseVol * gains.out, false);
      const aux = await this.auxSet(this.baseVol * gains.inn, { play: true, muted: false });
      if (!main || !aux) return 'aborted';
      // Read the actual signal: if the incoming player is muted or producing
      // digital silence once the overlap is underway, bring the old track back
      // instead of fading it into a hole.
      if (p >= 0.1 && aux.rms < 0.0001) {
        silentMs += 90;
        if (silentMs >= 650) {
          await this.restoreMain(this.baseVol);
          return 'aborted';
        }
      } else {
        silentMs = 0;
      }
      if (main.id !== oldId) {
        if (main.id === nextId) {
          // The natural end arrived a beat before the fade hit zero. Keep the
          // auxiliary track going and hand the native player over to it.
          await this.mainGuard(true, true);
          await this.mainSet(0, true);
          return 'advanced';
        }
        await this.restoreMain(this.baseVol);
        return 'aborted';
      }
      if (main.paused || main.st === 2) {
        await this.restoreMain(this.baseVol);
        return 'aborted';
      }
      if (p >= 1) {
        await this.mainGuard(true, true);
        await this.mainSet(0, true);
        return 'done';
      }
      await sleep(45);
    }
  }

  /** Wait for the native player to advance, then move it to the aux position. */
  private async handoff(oldId: string, nextId: string): Promise<boolean> {
    await this.mainGuard(true, true);
    const advanceBy = Date.now() + 9000;
    let current: MainState | null = null;
    while (Date.now() < advanceBy) {
      current = await this.mainState();
      if (!current) return false;
      // Keep the preloaded track audible while the native player prepares next.
      await this.auxSet(this.baseVol, { play: true, muted: false });
      if (current.id !== oldId) break;
      await sleep(60);
    }
    if (!current || current.id === oldId) {
      await this.restoreMain(this.baseVol);
      return false;
    }
    // Another source (user skip, autoplay) changed the track: leave it alone.
    if (current.id !== nextId) {
      await this.restoreMain(this.baseVol);
      return false;
    }

    const readyBy = Date.now() + 6000;
    let sought = false;
    let lastSeekAt = 0;
    while (Date.now() < readyBy) {
      if (this.disposed) return false;
      const main = await this.mainState();
      if (main) await this.mainSet(0, true);
      const aux = await this.auxSet(this.baseVol, { play: true, muted: false });
      if (!main || !aux) break;
      if (main.id !== nextId) {
        await this.restoreMain(this.baseVol);
        return false;
      }
      if (main.ready >= 2 && main.st === 1) {
        if (!sought || (Math.abs(main.t - aux.t) > 1.5 && Date.now() - lastSeekAt > 400)) {
          await this.mainSeek(aux.t + 0.12);
          sought = true;
          lastSeekAt = Date.now();
        } else if (Math.abs(main.t - aux.t) <= 0.7 && main.t > 0.05) {
          // Swap in this order so audio never drops to silence.
          await this.mainGuard(false);
          await this.mainSet(this.baseVol, false);
          await this.auxSet(0, { play: false, muted: true });
          return true;
        }
      }
      await sleep(55);
    }
    await this.restoreMain(this.baseVol);
    return false;
  }

  /** Called each TUI tick to catch natural track endings. */
  nudge(state: CrossfadeNudge): void {
    if (!this.enabled || this.busy || this.disposed) return;
    if (!state.playing || state.muted) {
      this.lastVideoId = state.videoId;
      return;
    }
    if (!state.videoId) return;
    if (this.lastVideoId !== state.videoId) {
      this.lastVideoId = state.videoId;
      this.attemptedFor = null;
    }
    if (this.attemptedFor === state.videoId) return;
    if (!state.nextVideoId || state.nextVideoId === state.videoId) return;
    if (state.remaining == null) return;
    if (state.remaining <= 0.35 || state.remaining > this.seconds + PRELOAD_LEAD) return;
    this.attemptedFor = state.videoId;
    void this.runNatural(state.videoId, state.nextVideoId);
  }

  private async runNatural(oldId: string, nextId: string): Promise<void> {
    this.busy = true;
    try {
      const before = await this.mainState();
      if (!before || before.id !== oldId || before.muted || before.paused) return;
      this.baseVol = before.vol;
      if (this.baseVol <= 0) return;
      await this.openAux(nextId, 8000);
      if (!this.aux) return;

      // The embed can arrive early; wait for the overlap window.
      const waitUntil = Date.now() + 15000;
      for (;;) {
        if (this.disposed || !this.aux) return;
        if (Date.now() > waitUntil) return;
        const main = await this.mainState();
        if (!main || main.id !== oldId || main.paused || main.st === 2) return;
        const remaining = main.d == null ? null : main.d - main.t;
        if (remaining == null) return;
        if (remaining <= 0.35) return;
        if (remaining <= this.seconds) break;
        await sleep(90);
      }
      const atStart = await this.mainState();
      if (!atStart || atStart.id !== oldId || atStart.d == null) return;
      const remaining = atStart.d - atStart.t;
      const duration = Math.max(0.2, Math.min(this.seconds, remaining - 0.05));
      const result = await this.fadeToAux(oldId, nextId, duration);
      if (result === 'aborted') {
        await this.restoreMain(this.baseVol);
        return;
      }
      await this.handoff(oldId, nextId);
    } catch {
      await this.restoreMain(this.baseVol);
    } finally {
      await this.closeAux();
      this.busy = false;
    }
  }

  /**
   * Crossfade a deliberate switch (search Enter, next). `switchNative` performs
   * the actual queue skip. Falls back to calling it directly when crossfading
   * is unavailable, so playback still starts promptly.
   */
  async manual(nextVideoId: string | null, switchNative: () => Promise<unknown>): Promise<void> {
    if (!this.enabled || this.busy || !nextVideoId) {
      await switchNative();
      return;
    }
    const before = await this.mainState();
    if (!before || !before.id || before.muted || before.paused || before.id === nextVideoId) {
      await switchNative();
      return;
    }
    this.busy = true;
    this.baseVol = before.vol;
    let switched = false;
    try {
      await this.openAux(nextVideoId, 3500);
      const result = await this.fadeToAux(before.id, nextVideoId, this.seconds);
      if (result === 'aborted') {
        await this.restoreMain(this.baseVol);
        await switchNative();
        switched = true;
        return;
      }
      if (result === 'done') {
        const current = await this.mainState();
        if (current?.id === before.id) {
          await switchNative();
          switched = true;
        }
      }
      await this.handoff(before.id, nextVideoId);
    } catch {
      if (!switched) {
        await this.restoreMain(this.baseVol);
        await switchNative().catch(() => undefined);
      } else {
        await this.restoreMain(this.baseVol);
      }
    } finally {
      await this.closeAux();
      this.busy = false;
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    if (this.busy) await this.restoreMain(this.baseVol);
    await this.closeAux();
  }
}
