/** Page probes and the WebAudio tap. */

export interface TabLike {
  js<T = unknown>(expression: string): Promise<T | null>;
}

export interface PlayerProbe {
  title: string | null;
  byline: string | null;
  time: string | null;
  playing: boolean;
  liked: boolean;
  muted: boolean;
  /** Elapsed/duration as shown by the player bar (authoritative UI clock). */
  barT: number | null;
  barD: number | null;
  /** 1 playing, 2 paused, 3 buffering. */
  state: number | null;
  /** True when the <video> element's clock matches the player bar. */
  aligned: boolean;
  /** Precise media position in seconds. */
  t: number | null;
  /** Media duration; null for live/unknown. */
  d: number | null;
  paused: boolean | null;
  hasVideo: boolean;
  /** 0-255 FFT magnitudes (128 bins) when the tap is live, else null. */
  freq: number[] | null;
  shuffle: string | null;
  repeat: string | null;
  /** 0-4: HAVE_NOTHING … HAVE_ENOUGH_DATA. */
  readyState: number | null;
  /** NETWORK_EMPTY/IDLE/LOADING/NO_SOURCE. */
  networkState: number | null;
  /** Seconds buffered ahead of the play head. */
  buffered: number | null;
}

const PROBE = `(()=>{
  const bar=document.querySelector('ytmusic-player-bar');
  const v=document.querySelector('video');
  const buttons=[...document.querySelectorAll('ytmusic-player-bar button')];
  const label=(p)=>{const b=buttons.find(x=>(x.getAttribute('aria-label')||'').startsWith(p));return b?b.getAttribute('aria-label'):null};
  const has=(l)=>buttons.some(x=>x.getAttribute('aria-label')===l);
  const text=(sel)=>{const e=bar&&bar.querySelector(sel);return e?e.textContent.trim():null};
  const tm=text('.time-info');
  const mm=tm&&tm.match(/(\\d+):(\\d+)\\s*\\/\\s*(\\d+):(\\d+)/);
  const barT=mm?(+mm[1])*60+(+mm[2]):null;
  const barD=mm?(+mm[3])*60+(+mm[4]):null;
  let state=null;
  try{const pl=document.querySelector('ytmusic-player');if(pl&&pl.getPlayer)state=pl.getPlayer().getPlayerState()}catch(e){}
  const aligned=barT!=null&&v&&!v.paused&&Math.abs(v.currentTime-barT)<=4;
  let freq=null;
  try{const s=window.__ytmVis; if(s&&s.an&&v&&!v.paused&&aligned){s.an.getByteFrequencyData(s.buf);freq=Array.from(s.buf)}}catch(e){}
  let buffered=null;
  try{
    if(v&&v.buffered&&v.buffered.length) buffered=Math.max(0,v.buffered.end(v.buffered.length-1)-v.currentTime);
  }catch(e){}
  return {
    title:text('.title'), byline:text('.byline'), time:tm,
    playing:has('Pause'), liked:has('Unlike'),
    muted:v?v.muted:false,
    barT, barD, state, aligned,
    t:v?Math.round(v.currentTime*100)/100:null,
    d:v&&isFinite(v.duration)?v.duration:null,
    paused:v?v.paused:null, hasVideo:!!v,
    shuffle:label('Shuffle'), repeat:label('Repeat'),
    readyState:v?v.readyState:null, networkState:v?v.networkState:null,
    buffered, freq
  };
})()`;

export async function probePlayer(tab: TabLike): Promise<PlayerProbe> {
  const r = await tab.js<PlayerProbe>(PROBE);
  if (!r) throw new Error('no player');
  return r;
}

const INSTALL = `(async()=>{
  const v=document.querySelector('video');
  if(!v) return {ok:false,error:'no video element'};
  const AC=window.AudioContext||window.webkitAudioContext;
  if(!AC) return {ok:false,error:'no WebAudio'};
  try{
    const s=window.__ytmVis||(window.__ytmVis={});
    if(!s.ctx||s.ctx.state==='closed'){
      s.ctx=new AC();
      s.an=s.ctx.createAnalyser();
      s.an.fftSize=256;
      s.an.smoothingTimeConstant=0.75;
      s.buf=new Uint8Array(s.an.frequencyBinCount);
      s.el=null;
    }
    if(s.el!==v){
      if(s.src){try{s.src.disconnect()}catch(e){}}
      s.src=s.ctx.createMediaElementSource(v);
      s.src.connect(s.an);
      s.an.connect(s.ctx.destination);
      s.el=v;
    }
    if(s.ctx.state==='suspended') await s.ctx.resume().catch(()=>{});
    return {ok:true,state:s.ctx.state};
  }catch(e){ return {ok:false,error:String(e)} }
})()`;

export async function installAudioTap(
  tab: TabLike,
): Promise<{ ok: boolean; state?: string; error?: string }> {
  return (await tab.js<{ ok: boolean; state?: string; error?: string }>(INSTALL)) ?? {
    ok: false,
    error: 'no response',
  };
}

/** Jump the player to a queue slot. `index` is the player queue index (0-based). */
export async function jumpToQueueItem(tab: TabLike, index: number): Promise<boolean> {
  const r = await tab.js<boolean>(`(()=>{
    const q=document.querySelector('ytmusic-app').queue;
    const it=q.getItems()[${Math.max(0, Math.floor(index))}];
    if(!it) return false;
    q.selectQueueItem(it);
    return true;
  })()`);
  return Boolean(r);
}
