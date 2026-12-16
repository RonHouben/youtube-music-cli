/** Page probes, the WebAudio tap and album-art sampling. */
import { ASCII_CHARSET, type ArtPixelGrid } from './art.js';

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
  /** AudioContext state behind the visualizer tap, when installed. */
  tapState: string | null;
  /** True when the tap provides waveform and stereo buffers too. */
  tapReady: boolean;
  /** Precise media position in seconds. */
  t: number | null;
  /** Media duration; null for live/unknown. */
  d: number | null;
  /** Position/duration from the YouTube player API (track timeline). */
  playerT: number | null;
  playerD: number | null;
  paused: boolean | null;
  hasVideo: boolean;
  /** 0-255 FFT magnitudes (128 bins) when the tap is live, else null. */
  freq: number[] | null;
  /** Time-domain samples (0-255, 128 values) for waveform modes. */
  wave: number[] | null;
  /** Separate left/right time-domain samples for the Lissajous scope. */
  left: number[] | null;
  right: number[] | null;
  shuffle: string | null;
  repeat: string | null;
  /** Cover-art URL currently shown by the player bar, if any. */
  art: string | null;
  /** 0-4: HAVE_NOTHING … HAVE_ENOUGH_DATA. */
  readyState: number | null;
  /** NETWORK_EMPTY/IDLE/LOADING/NO_SOURCE. */
  networkState: number | null;
  /** Seconds buffered ahead of the play head. */
  buffered: number | null;
  /** A–B section loop (see src/loop.ts): start, and end once it is set. */
  loopA: number | null;
  loopB: number | null;
  /** Video id behind the player bar, for metadata lookups. */
  videoId: string | null;
}

const PROBE = `(()=>{
  const bar=document.querySelector('ytmusic-player-bar');
  const v=document.querySelector('video');
  const buttons=[...document.querySelectorAll('ytmusic-player-bar button')];
  const label=(p)=>{const b=buttons.find(x=>(x.getAttribute('aria-label')||'').startsWith(p));return b?b.getAttribute('aria-label'):null};
  const has=(l)=>buttons.some(x=>x.getAttribute('aria-label')===l);
  const text=(sel)=>{const e=bar&&bar.querySelector(sel);return e?e.textContent.trim():null};
  const artImg=bar&&(bar.querySelector('#song-image img')||bar.querySelector('img#img')||bar.querySelector('img'));
  const artSrc=artImg?(artImg.currentSrc||artImg.src||null):null;
  // The player bar uses a 60px thumbnail; ask the same host for its largest size.
  const art=artSrc?artSrc.replace(/=w\\d+-h\\d+/,'=w2000-h2000').replace(/=s\\d+/,'=s2000'):null;
  const tm=text('.time-info');
  const mm=tm&&tm.match(/(\\d+):(\\d+)\\s*\\/\\s*(\\d+):(\\d+)/);
  const barT=mm?(+mm[1])*60+(+mm[2]):null;
  const barD=mm?(+mm[3])*60+(+mm[4]):null;
  let state=null;
  let playerT=null;
  let playerD=null;
  try{
    const pl=document.querySelector('ytmusic-player');
    const player=pl&&pl.getPlayer?pl.getPlayer():null;
    if(player){
      state=player.getPlayerState();
      const pt=Number(player.getCurrentTime());
      if(Number.isFinite(pt)) playerT=pt;
      const pd=Number(player.getDuration());
      if(Number.isFinite(pd)&&pd>0) playerD=pd;
    }
  }catch(e){}
  let freq=null;
  let wave=null;
  let left=null;
  let right=null;
  let tapState=null;
  let tapReady=false;
  const down=(buf)=>{const out=[];for(let i=0;i<buf.length;i+=2)out.push(buf[i]);return out};
  try{
    const s=window.__ytmVis;
    if(s&&s.ctx) tapState=s.ctx.state;
    if(s) tapReady=!!(s.wbuf&&s.lan&&s.ran);
    // The player bar and the media element can run on different clocks, so
    // never gate the analyser on them matching; just use the attached element.
    if(s&&s.an&&s.el===v&&v&&!v.paused){
      s.an.getByteFrequencyData(s.buf);freq=Array.from(s.buf);
      if(s.wbuf){s.an.getByteTimeDomainData(s.wbuf);wave=down(s.wbuf)}
      if(s.lan&&s.lbuf){s.lan.getByteTimeDomainData(s.lbuf);left=down(s.lbuf)}
      if(s.ran&&s.rbuf){s.ran.getByteTimeDomainData(s.rbuf);right=down(s.rbuf)}
    }
  }catch(e){}
  // The pedal's section loop lives in window.__ytmLoop; ignore one left over
  // from another track (the watcher clears it on its next tick anyway).
  let loopA=null,loopB=null;
  try{
    const L=window.__ytmLoop;
    if(L&&L.a!=null){
      let vid=null;
      try{vid=document.querySelector('ytmusic-player').getPlayer().getVideoData().video_id}catch(e){}
      if(!L.vid||!vid||L.vid===vid){loopA=L.a;loopB=L.b}
    }
  }catch(e){}
  let buffered=null;
  let videoId=null;
  try{
    const d=document.querySelector('ytmusic-player').getPlayer().getVideoData();
    videoId=(d&&d.video_id)||null;
  }catch(e){}
  try{
    if(v&&v.buffered&&v.buffered.length) buffered=Math.max(0,v.buffered.end(v.buffered.length-1)-v.currentTime);
  }catch(e){}
  return {
    title:text('.title'), byline:text('.byline'), time:tm,
    playing:has('Pause'), liked:has('Unlike'),
    muted:v?v.muted:false,
    barT, barD, state, tapState, tapReady, wave, left, right,
    t:v?Math.round(v.currentTime*100)/100:null,
    d:v&&isFinite(v.duration)?v.duration:null,
    playerT, playerD,
    paused:v?v.paused:null, hasVideo:!!v,
    shuffle:label('Shuffle'), repeat:label('Repeat'),
    art:art,
    readyState:v?v.readyState:null, networkState:v?v.networkState:null,
    buffered, freq, loopA, loopB, videoId
  };
})()`;

export async function probePlayer(tab: TabLike): Promise<PlayerProbe> {
  const r = await tab.js<PlayerProbe>(PROBE);
  if (!r) throw new Error('no player');
  return r;
}

/**
 * Sample the current cover art into a glyph/colour grid inside the player page.
 * Doing it there lets Chrome decode the image and honour its CORS rules; the
 * TUI never has to ship an image decoder. Returns null when the cover cannot be
 * read (offline, CORS or no artwork).
 */
export async function fetchArtGrid(
  tab: TabLike,
  url: string,
  cols = 480,
  maxRows = 240,
): Promise<ArtPixelGrid | null> {
  if (!url) return null;
  const width = Math.max(8, Math.floor(cols));
  const height = Math.max(4, Math.floor(maxRows));
  const expression = `(async()=>{
    const url=${JSON.stringify(url)};
    const maxCols=${width};
    const maxRows=${height};
    const charset=${JSON.stringify(ASCII_CHARSET)};
    const img=new Image();
    img.crossOrigin='anonymous';
    img.src=url;
    try {
      if(img.decode) await img.decode();
      else await new Promise((res,rej)=>{img.onload=res;img.onerror=rej});
    } catch(e) { return null; }
    const iw=img.naturalWidth||img.width, ih=img.naturalHeight||img.height;
    if(!iw||!ih) return null;
    let cw=maxCols;
    let ch=Math.max(1, Math.round(cw*(ih/iw)*0.5));
    if(ch>maxRows){ ch=maxRows; cw=Math.max(1, Math.round(ch/((ih/iw)*0.5))); }
    const cv=document.createElement('canvas');
    cv.width=cw; cv.height=ch;
    const ctx=cv.getContext('2d',{willReadFrequently:true});
    if(!ctx) return null;
    ctx.drawImage(img,0,0,cw,ch);
    let data;
    try { data=ctx.getImageData(0,0,cw,ch).data; } catch(e) { return null; }
    const chars=new Array(cw*ch);
    const colors=new Array(cw*ch);
    for(let i=0;i<cw*ch;i++){
      const j=i*4, r=data[j], g=data[j+1], b=data[j+2], a=data[j+3];
      if(a<16){ chars[i]=' '; colors[i]=0; continue; }
      const brightness=0.299*r+0.587*g+0.114*b;
      const idx=Math.min(charset.length-1, Math.floor(brightness/256*charset.length));
      chars[i]=charset[idx];
      const gray=0.2989*r+0.587*g+0.114*b;
      const sat=1.2;
      const rr=Math.max(0,Math.min(255,Math.round(gray+sat*(r-gray))));
      const gg=Math.max(0,Math.min(255,Math.round(gray+sat*(g-gray))));
      const bb=Math.max(0,Math.min(255,Math.round(gray+sat*(b-gray))));
      colors[i]=(rr<<16)|(gg<<8)|bb;
    }
    return {cols:cw,rows:ch,chars:chars.join(''),colors:colors};
  })()`;

  const out = await tab.js<ArtPixelGrid | null>(expression);
  if (
    !out ||
    typeof out.cols !== 'number' ||
    typeof out.rows !== 'number' ||
    typeof out.chars !== 'string' ||
    !Array.isArray(out.colors) ||
    out.cols <= 0 ||
    out.rows <= 0 ||
    out.chars.length !== out.cols * out.rows
  ) {
    return null;
  }
  return out;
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
      s.wbuf=new Uint8Array(s.an.fftSize);
      s.el=null;
      s.split=null; s.splitReady=false;
      s.lan=null; s.ran=null; s.lbuf=null; s.rbuf=null; s.splitSrc=null;
    }
    if(!s.wbuf) s.wbuf=new Uint8Array(s.an.fftSize);
    if(s.el!==v){
      if(s.src){try{s.src.disconnect()}catch(e){}}
      s.src=s.ctx.createMediaElementSource(v);
      s.src.connect(s.an);
      s.an.connect(s.ctx.destination);
      s.el=v;
    }
    if(!s.split||!s.lan||!s.ran){
      s.split=s.ctx.createChannelSplitter(2);
      s.lan=s.ctx.createAnalyser(); s.lan.fftSize=256; s.lan.smoothingTimeConstant=0.6;
      s.ran=s.ctx.createAnalyser(); s.ran.fftSize=256; s.ran.smoothingTimeConstant=0.6;
      s.lbuf=new Uint8Array(s.lan.fftSize);
      s.rbuf=new Uint8Array(s.ran.fftSize);
      s.splitReady=false;
    }
    if(!s.splitReady){
      try{s.split.connect(s.lan,0);s.split.connect(s.ran,1)}catch(e){}
      s.splitReady=true;
    }
    if(s.splitSrc!==s.src){
      try{s.src.connect(s.split)}catch(e){}
      s.splitSrc=s.src;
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
