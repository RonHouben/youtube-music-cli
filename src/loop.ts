/**
 * A–B section loop, the way the Vidami Loop switch works: the first tap marks
 * the start, the second marks the end (and jumps back to the start), the third
 * clears it. The state lives in the player page (see Client.setLoop), so the
 * loop keeps going after the CLI exits and is shared by every `ytm` process.
 */

export interface LoopState {
  /** Loop start in seconds, or null when no loop is set. */
  a: number | null;
  /** Loop end in seconds; null while only the start is marked. */
  b: number | null;
  /** Track the loop belongs to; a different track clears it. */
  videoId: string | null;
}

export type LoopPhase = 'off' | 'armed' | 'on';

export const NO_LOOP: LoopState = { a: null, b: null, videoId: null };

/** Shortest loop worth having; a quicker second tap is treated as a mistake. */
export const MIN_LOOP_SECONDS = 0.5;

export function loopPhase(s: LoopState): LoopPhase {
  if (s.a == null) return 'off';
  return s.b == null ? 'armed' : 'on';
}

export interface MarkResult {
  state: LoopState;
  /** What the tap did, for logs and JSON output. */
  did: 'start' | 'end' | 'clear' | 'ignored';
  /** Where to seek afterwards, if anywhere. */
  seekTo: number | null;
}

/** One tap of the Loop switch at playback position `t` on track `videoId`. */
export function markLoop(s: LoopState, t: number, videoId: string | null): MarkResult {
  // A loop left over from another track does not count.
  const current = s.videoId && videoId && s.videoId !== videoId ? NO_LOOP : s;
  switch (loopPhase(current)) {
    case 'off':
      return { state: { a: t, b: null, videoId }, did: 'start', seekTo: null };
    case 'armed': {
      const a = current.a!;
      if (Math.abs(t - a) < MIN_LOOP_SECONDS) return { state: current, did: 'ignored', seekTo: null };
      // Marking the end before the start (after seeking back) just swaps them.
      const [start, end] = t > a ? [a, t] : [t, a];
      return { state: { a: start, b: end, videoId: current.videoId ?? videoId }, did: 'end', seekTo: start };
    }
    default:
      return { state: NO_LOOP, did: 'clear', seekTo: null };
  }
}

/** A loop from explicit times (`ytm loop set 1:00 1:30`). */
export function loopBetween(a: number, b: number, videoId: string | null): LoopState {
  if (!(Number.isFinite(a) && Number.isFinite(b))) throw new Error('Loop times must be numbers');
  const [start, end] = a < b ? [a, b] : [b, a];
  if (end - start < MIN_LOOP_SECONDS) throw new Error(`A loop must be at least ${MIN_LOOP_SECONDS}s long`);
  return { a: Math.max(0, start), b: end, videoId };
}

/**
 * Page script that installs (once) the watcher enforcing window.__ytmLoop and
 * optionally replaces its state, then reports the state plus the current
 * position and track. It reads the player API rather than the <video> element,
 * which can belong to a preload stream.
 */
export function loopScript(next?: LoopState): string {
  const assign = next
    ? `L.a=${JSON.stringify(next.a)};L.b=${JSON.stringify(next.b)};L.vid=${JSON.stringify(next.videoId)};`
    : '';
  return `(()=>{
const P=()=>{const pl=document.querySelector('ytmusic-player');return pl&&pl.getPlayer&&pl.getPlayer();};
const vidOf=(p)=>{try{return p.getVideoData().video_id||null}catch(e){return null}};
const L=window.__ytmLoop=window.__ytmLoop||{a:null,b:null,vid:null,watching:false};
${assign}
if(!L.watching){L.watching=true;
  const tick=()=>{
    if(L.a==null||L.b==null) return;
    const p=P(); if(!p||typeof p.getCurrentTime!=='function') return;
    const vid=vidOf(p);
    if(L.vid&&vid&&vid!==L.vid){L.a=null;L.b=null;L.vid=null;return;}
    if(p.getCurrentTime()>=L.b-0.05) p.seekTo(L.a);
  };
  setInterval(tick,100);
  document.addEventListener('timeupdate',tick,true);
}
const p=P();
const t=p&&typeof p.getCurrentTime==='function'?p.getCurrentTime():null;
return {a:L.a,b:L.b,videoId:L.vid,t,currentVideoId:p?vidOf(p):null};
})()`;
}
