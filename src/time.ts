/** Parse "90", "1:30", "1:02:03", "+15", "-15" into a signed second count. */
export function parseClock(value: string): number {
  const token = value.trim();
  const sign = token.startsWith('-') ? -1 : 1;
  const body = token.replace(/^[-+]/, '');
  if (!/^\d+(:\d{1,2}){0,2}(\.\d+)?$/.test(body)) {
    throw new Error(`Invalid time "${value}": use seconds, m:ss, h:mm:ss, +N, -N or N%`);
  }
  const parts = body.split(':').map(Number);
  for (let i = 1; i < parts.length; i++) {
    if (parts[i] >= 60) {
      throw new Error(`Invalid time "${value}": minutes and seconds must be below 60`);
    }
  }
  let seconds = 0;
  for (const part of parts) seconds = seconds * 60 + part;
  return sign * seconds;
}

/**
 * Resolve a seek argument against the current position. Absolute values are
 * used as-is, `+N`/`-N` are relative, and `N%` needs the track duration.
 */
export function parseSeek(input: string, current: number, duration: number | null): number {
  const token = input.trim();
  if (token.endsWith('%')) {
    const pct = Number(token.slice(0, -1));
    if (!Number.isFinite(pct)) throw new Error(`Invalid percentage "${input}"`);
    if (!duration) throw new Error('Cannot seek by percentage before a track has loaded');
    return (Math.max(0, Math.min(100, pct)) / 100) * duration;
  }
  const relative = token.startsWith('+') || token.startsWith('-');
  const value = parseClock(token);
  return relative ? Math.max(0, current + value) : value;
}
