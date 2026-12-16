/**
 * The header's playhead timeline as a row of typed cells, so the A–B loop
 * markers can be laid out (and tested) apart from colours and the canvas.
 */

export type TimelineKind =
  /** played, outside any loop */
  | 'played'
  /** not yet played, outside any loop */
  | 'rest'
  /** inside the loop section, behind the playhead */
  | 'loopPlayed'
  /** inside the loop section, ahead of the playhead */
  | 'loopRest'
  /** loop start (A) or end (B) */
  | 'markA'
  | 'markB'
  | 'head'
  /** the playhead on top of the loop start or end marker */
  | 'headA'
  | 'headB';

export interface TimelineCell {
  ch: string;
  kind: TimelineKind;
}

export const TIMELINE_GLYPH: Record<TimelineKind, string> = {
  played: '━',
  rest: '─',
  loopPlayed: '━',
  loopRest: '─',
  markA: '┃',
  markB: '┃',
  head: '◆',
  // Same thin bar as a marker; the colour (the playhead's) shows it is there.
  headA: '┃',
  headB: '┃',
};

/**
 * Lay out a timeline `width` cells wide. With only a loop start (`loopB`
 * null, the pedal waiting for the second tap) the section runs from A to the
 * playhead, so you can see what the loop will cover.
 */
export function timelineCells(
  width: number,
  elapsed: number,
  total: number,
  loopA: number | null = null,
  loopB: number | null = null,
): TimelineCell[] {
  const w = Math.max(1, Math.floor(width));
  const col = (t: number) => Math.min(w - 1, Math.max(0, Math.round((t / total) * (w - 1))));
  const head = col(Math.max(0, Math.min(total, elapsed)));
  const kinds: TimelineKind[] = Array.from({ length: w }, (_, x) =>
    x < head ? 'played' : 'rest',
  );

  if (loopA != null && total > 0) {
    const ax = col(loopA);
    // A loop shorter than one cell still gets two distinct markers.
    let bx = loopB != null ? col(loopB) : head;
    if (loopB != null && bx <= ax) bx = Math.min(w - 1, ax + 1);
    for (let x = ax + 1; x < bx; x++) kinds[x] = x < head ? 'loopPlayed' : 'loopRest';
    kinds[ax] = 'markA';
    if (loopB != null && bx !== ax) kinds[bx] = 'markB';
  }

  // The playhead is never hidden. On a marker it becomes a combined cell, so
  // the moment it crosses the loop start or end stays visible.
  kinds[head] = kinds[head] === 'markA' ? 'headA' : kinds[head] === 'markB' ? 'headB' : 'head';
  return kinds.map((kind) => ({ ch: TIMELINE_GLYPH[kind], kind }));
}

/** Song position for a mouse column on the timeline row. */
export function timelinePosition(column: number, width: number, duration: number): number {
  if (!(duration > 0)) return 0;
  const span = Math.max(1, Math.floor(width) - 1);
  const x = Math.min(span, Math.max(0, column));
  const target = duration * (x / span);
  return Math.min(target, Math.max(0, duration - 0.25));
}

/** Header badge for the loop: "LOOP 1:02→1:15", or "LOOP 1:02→…" while armed. */
export function loopBadge(
  loopA: number | null,
  loopB: number | null,
  clock: (s: number) => string,
): string | null {
  if (loopA == null) return null;
  return `LOOP ${clock(loopA)}→${loopB == null ? '…' : clock(loopB)}`;
}
