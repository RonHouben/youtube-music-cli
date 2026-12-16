import test from 'node:test';
import assert from 'node:assert/strict';
import { Canvas } from './tui/canvas.js';
import { Dots } from './tui/braille.js';
import { BrailleArt, gridFromPixels } from './tui/art.js';
import { createMouseFilter } from './tui/mouse.js';
import { crossfadeGains } from './tui/crossfade.js';
import { MODES, Visualizer } from './tui/scene.js';
import {
  Tui,
  clampQueueSelection,
  moveQueueSelection,
  nextDownloaded,
  queueStartIndex,
  seekPosition,
} from './tui/app.js';
import {
  detectColorMode,
  lerpHex,
  parseHex,
  stripAnsi,
  stylePrefix,
  textWidth,
  truncate,
  rgbTo256,
} from './tui/term.js';

test('braille packs dots into the right code points', () => {
  const draw = (fill: (d: Dots) => void) => {
    const d = new Dots(1, 1);
    fill(d);
    const cv = new Canvas(1, 1);
    d.drawTo(cv, 0, 0, {});
    return cv.cells[0].ch.codePointAt(0);
  };

  assert.equal(draw((d) => d.set(0, 0)), 0x2801);
  assert.equal(draw((d) => d.set(1, 0)), 0x2808);
  assert.equal(draw((d) => d.set(1, 3)), 0x2880);
  assert.equal(draw((d) => d.set(0, 3)), 0x2840);
  assert.equal(
    draw((d) => {
      d.set(0, 0);
      d.set(1, 3);
    }),
    0x2881,
  );
});

test('canvas clips text and reserves a column for wide glyphs', () => {
  const cv = new Canvas(10, 1);
  cv.text(0, 0, 'hello world');
  assert.equal(stripAnsi(cv.render(null, 'none').lines[0]), 'hello worl');

  const wide = new Canvas(4, 1);
  wide.text(0, 0, '音a');
  assert.equal(wide.cells[0].ch, '音');
  assert.equal(wide.cells[1].ch, '');
  assert.equal(wide.cells[2].ch, 'a');
});

test('canvas repaints only changed rows', () => {
  const cv = new Canvas(8, 3);
  cv.text(0, 0, 'one');
  const first = cv.render(null, 'none');
  assert.equal(first.lines.length, 3);
  assert.ok(first.data.includes('one'));

  const second = cv.render(first.lines, 'none');
  assert.equal(second.data, '');

  cv.text(0, 1, 'two');
  const third = cv.render(first.lines, 'none');
  assert.ok(third.data.includes('two'));
  assert.ok(!third.data.includes('one'));
});

test('colour downgrade never returns out-of-range indexes', () => {
  assert.equal(detectColorMode({ TERM: 'xterm-256color' }), '256');
  assert.equal(detectColorMode({ TERM: 'xterm-256color', COLORTERM: 'truecolor' }), 'truecolor');
  assert.equal(detectColorMode({ TERM: 'dumb' }), 'none');
  const n = rgbTo256([255, 183, 107]);
  assert.ok(n >= 16 && n <= 255);
  assert.equal(lerpHex('#000000', '#ffffff', 0), '#000000');
  assert.equal(lerpHex('#000000', '#ffffff', 1), '#ffffff');
});

test('style prefixes reset a previous background before the next run', () => {
  const withBg = stylePrefix({ fg: '#ffffff', bg: '#ff0000' }, 'truecolor');
  const noBg = stylePrefix({ fg: '#ffffff' }, 'truecolor');
  assert.ok(withBg.startsWith('\x1b[0;'));
  assert.ok(noBg.startsWith('\x1b[0;'));
  assert.ok(!noBg.includes('48;'));

  const cv = new Canvas(2, 1);
  cv.set(0, 0, 'a', { fg: '#ffffff', bg: '#ff0000' });
  cv.set(1, 0, 'b', { fg: '#ffffff' });
  const row = cv.render(null, 'truecolor').data;
  assert.ok(row.includes(`${withBg}a`));
  assert.ok(row.includes(`${noBg}b`));
});

test('text helpers measure and trim by display width', () => {
  assert.equal(textWidth('abc'), 3);
  assert.equal(textWidth('音a'), 3);
  assert.equal(truncate('abcdef', 4), 'abc…');
  assert.equal(textWidth(truncate('abcdef', 4)), 4);
  assert.equal(truncate('abc', 3), 'abc');
});

test('visualizer stays finite and paints idle and reactive frames', () => {
  const scene = new Visualizer();
  for (let i = 0; i < 20; i++) scene.update(0.05, null, false);
  assert.equal(scene.bands.energy, 0);

  const idle = new Canvas(40, 12);
  scene.draw(idle, 0, 0, 40, 12);
  const idlePainted = idle.cells.filter((c) => c.ch !== ' ').length;
  assert.ok(idlePainted > 0, 'the artwork draws even without audio');

  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 220 - i * 2));
  for (let i = 0; i < 30; i++) scene.update(0.05, freq, true);
  for (const v of Object.values(scene.bands)) {
    assert.ok(Number.isFinite(v) && v >= 0 && v <= 1);
  }
  assert.ok(scene.bands.energy > 0.1);

  const live = new Canvas(60, 16);
  scene.draw(live, 0, 0, 60, 16);
  const livePainted = live.cells.filter((c) => c.ch !== ' ').length;
  assert.ok(livePainted > 0, 'the artwork paints with audio');
});

test('pixel grids become coloured art cells', () => {
  const grid = gridFromPixels({
    cols: 2,
    rows: 1,
    chars: '# ',
    colors: [0xff8000, 0],
  });
  assert.equal(grid.cells[0].ch, '#');
  assert.equal(grid.cells[0].fg, '#ff8000');
  assert.equal(grid.cells[1].ch, ' ');
});

test('braille renderer packs dots and uses the lit colour', () => {
  const art = new BrailleArt();
  art.setGrid({
    cols: 2,
    rows: 1,
    cells: [
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#ffffff' },
    ],
  });
  const cv = new Canvas(2, 1);
  art.draw(cv, 0, 0, 2, 1);
  assert.equal(cv.cells[0].ch, '⣿');
  assert.equal(cv.cells[0].style?.fg, '#ffffff');
  assert.equal(cv.cells[0].style?.bg, undefined);
  assert.deepEqual(art.averageColor()?.map(Math.round), [255, 255, 255]);
  assert.deepEqual(art.dominantColor()?.map(Math.round), [255, 255, 255]);
});

test('mouse scatter pushes visualizer voxels above the band', () => {
  const scene = new Visualizer();
  const freq = new Array(128).fill(200);
  for (let i = 0; i < 20; i++) scene.update(0.05, freq, true);

  const h = 24;
  const bandH = Math.max(3, Math.min(12, Math.round(h * 0.3), h - 1));
  const bandTop = h - bandH;
  const before = new Canvas(60, h);
  scene.draw(before, 0, 0, 60, h);

  scene.setPointer(30, bandTop + 1);
  for (let i = 0; i < 8; i++) {
    scene.update(0.05, freq, true);
    scene.draw(new Canvas(60, h), 0, 0, 60, h);
  }
  const after = new Canvas(60, h);
  scene.draw(after, 0, 0, 60, h);

  let changedAbove = 0;
  for (let y = 0; y < bandTop; y++) {
    for (let x = 0; x < 60; x++) {
      const a = before.cells[y * 60 + x];
      const b = after.cells[y * 60 + x];
      if (a.ch !== b.ch || a.style?.fg !== b.style?.fg) changedAbove++;
    }
  }
  assert.ok(changedAbove > 0, 'scattered voxels should reach above the band');
});

test('visualizer cycles audio styles and reacts to the pointer', () => {
  const scene = new Visualizer();
  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 140 - i));
  const wave = new Array(128)
    .fill(0)
    .map((_, i) => Math.round(128 + Math.sin(i / 6) * 90));
  const right = new Array(128)
    .fill(0)
    .map((_, i) => Math.round(128 + Math.sin(i / 4) * 70));
  for (let i = 0; i < 20; i++) scene.update(0.05, freq, true, wave, wave, right);

  const render = () => {
    const cv = new Canvas(60, 24);
    scene.draw(cv, 0, 0, 60, 24);
    return cv.render(null, 'none').lines.join('\n');
  };

  // Pointer scatter is easiest to see in the default bars mode.
  const before = render();
  scene.setPointer(30, 22);
  scene.update(0.05, freq, true, wave, wave, right);
  const after = render();
  assert.notEqual(after, before);

  const names = new Set<string>([scene.modeName]);
  for (let i = 0; i < MODES.length; i++) {
    names.add(scene.cycleMode());
    scene.update(0.05, freq, true, wave, wave, right);
    assert.ok(render().length > 0);
  }
  assert.equal(names.size, MODES.length);
});

test('every visualizer style paints over a blank cover', () => {
  const scene = new Visualizer();
  scene.setGrid({ cols: 1, rows: 1, cells: [{ ch: ' ', fg: '#000000' }] });
  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 180 - i));
  const wave = new Array(128)
    .fill(0)
    .map((_, i) => Math.round(128 + Math.sin(i / 5) * 80));

  for (let m = 0; m < MODES.length; m++) {
    if (m > 0) scene.cycleMode();
    for (let i = 0; i < 6; i++) scene.update(0.05, freq, true, wave, wave, wave);
    const cv = new Canvas(60, 24);
    for (let i = 0; i < 5; i++) scene.draw(cv, 0, 0, 60, 24);
    const painted = cv.cells.filter((cell) => cell.ch !== ' ' && cell.ch !== '').length;
    assert.ok(painted > 0, `${MODES[m].name} should paint`);
  }
});

test('visualizer modes cross-fade into each other', () => {
  const scene = new Visualizer();
  scene.setGrid({ cols: 1, rows: 1, cells: [{ ch: ' ', fg: '#000000' }] });
  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 200 - i * 2));
  const wave = new Array(128).fill(0).map((_, i) => Math.round(128 + Math.sin(i / 4) * 90));

  // The visualizer advances its particle systems from inside draw(), as the
  // app does each frame. Draw every tick so the fade sees live, moving dots
  // rather than a single frame of a system that has not been stepped yet.
  const frame = () => scene.draw(new Canvas(60, 24), 0, 0, 60, 24);

  scene.setMode('bars', { morph: false });
  for (let i = 0; i < 10; i++) {
    scene.update(0.05, freq, true, wave, wave, wave);
    frame();
  }

  scene.setMode('dots', { duration: 1 });
  assert.ok(scene.morphing);
  for (let i = 0; i < 12; i++) {
    scene.update(0.05, freq, true, wave, wave, wave);
    frame();
  }
  const mid = new Canvas(60, 24);
  scene.draw(mid, 0, 0, 60, 24);
  const blocks = mid.cells.filter((cell) =>
    '▁▂▃▄▅▆▇█▔'.includes(cell.ch),
  ).length;
  const braille = mid.cells.filter((cell) => {
    const code = cell.ch.charCodeAt(0);
    return code >= 0x2800 && code <= 0x28ff;
  }).length;
  assert.ok(blocks > 0, 'the outgoing bars are still visible');
  assert.ok(braille > 0, 'the incoming dots have started to appear');

  for (let i = 0; i < 20; i++) scene.update(0.05, freq, true, wave, wave, wave);
  assert.equal(scene.morphing, false);
  assert.equal(scene.modeId, 'dots');
});

test('braille visualizers keep the artwork visible behind them', () => {
  const scene = new Visualizer();
  const cols = 40;
  const rows = 20;
  // White pixels saturate every braille sub-dot, so any cell the art covers
  // starts as a full ⣿ glyph.
  const cells = Array.from({ length: cols * rows }, () => ({ ch: '#', fg: '#ffffff' }));
  scene.setGrid({ cols, rows, cells });

  const freq = new Array(128).fill(0).map((_, i) => Math.max(0, 180 - i));
  const wave = new Array(128)
    .fill(0)
    .map((_, i) => Math.round(128 + Math.sin(i / 5) * 80));

  for (let m = 0; m < MODES.length; m++) {
    const mode = MODES[m];
    scene.setMode(mode.id, { morph: false });
    // Solid block bars intentionally cover the band they occupy.
    if (mode.id === 'bars' || mode.id === 'mirror') continue;

    for (let i = 0; i < 6; i++) scene.update(0.05, freq, true, wave, wave, wave);
    const cv = new Canvas(80, 30);
    for (let i = 0; i < 4; i++) scene.draw(cv, 0, 0, 80, 30);

    // The art is 60x30 centred in the stage. Every cell it covers must keep
    // all eight dots: overlays may add dots or recolour, never erase.
    for (let y = 0; y < 30; y++) {
      for (let x = 10; x < 70; x++) {
        assert.equal(
          cv.cells[y * 80 + x].ch,
          '⣿',
          `${mode.name} erased the art at ${x},${y}`,
        );
      }
    }
  }
});

test('visualizer palette follows the artwork dominant colour', () => {
  const scene = new Visualizer();
  scene.setGrid({
    cols: 2,
    rows: 1,
    cells: [
      { ch: '#', fg: '#0000ff' },
      { ch: '#', fg: '#0000ff' },
    ],
  });
  const freq = new Array(128).fill(200);
  for (let i = 0; i < 20; i++) scene.update(0.05, freq, true);

  const cv = new Canvas(20, 20);
  scene.draw(cv, 0, 0, 20, 20);

  let warm = 0;
  let cool = 0;
  for (const cell of cv.cells) {
    if (!cell.style?.fg || !/^[█▁▂▃▄▅▆▇▔]$/.test(cell.ch)) continue;
    const [r, , b] = parseHex(cell.style.fg);
    if (r > b) warm++;
    else cool++;
  }
  assert.ok(cool > 0, 'bars should use the artwork palette');
  assert.ok(cool > warm, 'blue artwork should get a blue visualizer palette');
});

test('dominant colour is the most common cover colour', () => {
  const art = new BrailleArt();
  art.setGrid({
    cols: 3,
    rows: 1,
    cells: [
      { ch: '#', fg: '#0033ff' },
      { ch: '#', fg: '#0033ff' },
      { ch: '#', fg: '#ff3300' },
    ],
  });
  art.draw(new Canvas(30, 12), 0, 0, 30, 12);

  const dominant = art.dominantColor();
  assert.ok(dominant);
  const [r, , b] = dominant;
  assert.ok(b > r, 'the large blue area should beat the red sliver');
});

test('dominant colour prefers an accent over a neutral background', () => {
  const art = new BrailleArt();
  art.setGrid({
    cols: 5,
    rows: 1,
    cells: [
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#ff3010' },
    ],
  });
  art.draw(new Canvas(50, 12), 0, 0, 50, 12);

  const dominant = art.dominantColor();
  assert.ok(dominant);
  const [r, g, b] = dominant;
  assert.ok(r > 200 && g < 100 && b < 100, 'the red accent should win over white');
});

test('prominent colours are distinct and start with the dominant', () => {
  const art = new BrailleArt();
  art.setGrid({
    cols: 5,
    rows: 1,
    cells: [
      { ch: '#', fg: '#ff3010' },
      { ch: '#', fg: '#ff3010' },
      { ch: '#', fg: '#ff3010' },
      { ch: '#', fg: '#ffffff' },
      { ch: '#', fg: '#0033ff' },
    ],
  });
  art.draw(new Canvas(50, 12), 0, 0, 50, 12);

  const colors = art.prominentColors();
  assert.ok(colors.length >= 2);
  const [r, , b] = colors[0];
  assert.ok(r > b, 'the dominant red should come first');

  for (let i = 0; i < colors.length; i++) {
    for (let j = i + 1; j < colors.length; j++) {
      const dr = colors[i][0] - colors[j][0];
      const dg = colors[i][1] - colors[j][1];
      const db = colors[i][2] - colors[j][2];
      assert.ok(
        dr * dr + dg * dg + db * db >= 80 * 80,
        'prominent colours should be visibly distinct',
      );
    }
  }
});

test('visualizer fades between the prominent cover colours', () => {
  const scene = new Visualizer();
  scene.setGrid({
    cols: 3,
    rows: 1,
    cells: [
      { ch: '#', fg: '#ff3010' },
      { ch: '#', fg: '#ff3010' },
      { ch: '#', fg: '#0033ff' },
    ],
  });
  const freq = new Array(128).fill(180);
  const advance = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds / 0.05); i++) {
      scene.update(0.05, freq, true);
    }
  };
  const render = () => {
    const cv = new Canvas(40, 20);
    scene.draw(cv, 0, 0, 40, 20);
    return cv.render(null, 'truecolor').data;
  };

  advance(1);
  const first = render();
  advance(1); // loud audio advances to the next prominent colour quickly
  const second = render();
  assert.notEqual(second, first);
});

test('louder audio advances the colour palette faster', () => {
  const makeScene = (level: number) => {
    const scene = new Visualizer();
    scene.setGrid({
      cols: 3,
      rows: 1,
      cells: [
        { ch: '#', fg: '#ff3010' },
        { ch: '#', fg: '#ff3010' },
        { ch: '#', fg: '#0033ff' },
      ],
    });
    const freq = new Array(128).fill(level);
    for (let i = 0; i < 40; i++) scene.update(0.05, freq, true);
    const cv = new Canvas(40, 20);
    scene.draw(cv, 0, 0, 40, 20);
    return cv;
  };
  const bottomColor = (cv: Canvas) => {
    for (let y = cv.h - 1; y >= 0; y--) {
      for (let x = 0; x < cv.w; x++) {
        const cell = cv.cells[y * cv.w + x];
        if (/^[█▁▂▃▄▅▆▇▔]$/.test(cell.ch)) return cell.style?.fg;
      }
    }
    return undefined;
  };

  const quiet = bottomColor(makeScene(18));
  const loud = bottomColor(makeScene(230));
  assert.ok(quiet);
  assert.ok(loud);
  assert.notEqual(loud, quiet);
});

test('mouse filter strips SGR reports and leaves keys alone', () => {
  const events: Array<{
    x: number;
    y: number;
    motion: boolean;
    release: boolean;
    button?: number;
    wheel?: 'up' | 'down';
  }> = [];
  const filter = createMouseFilter((event) => events.push(event));

  assert.equal(filter('a\x1b[<35;12;7Mbc'), 'abc');
  assert.deepEqual(events[0], { x: 11, y: 6, motion: true, release: false, button: 3 });

  assert.equal(filter('\x1b['), '');
  assert.equal(filter('<0;13;8'), '');
  assert.equal(filter('M'), '');
  assert.deepEqual(events[1], { x: 12, y: 7, motion: false, release: false, button: 0 });

  assert.equal(filter('\x1b'), '\x1b');

  assert.equal(filter('\x1b[<0;13;8m'), '');
  assert.deepEqual(events[2], { x: 12, y: 7, motion: false, release: true, button: 0 });

  assert.equal(filter('\x1b[<32;15;7M'), '');
  assert.deepEqual(events[3], { x: 14, y: 6, motion: true, release: false, button: 0 });

  assert.equal(filter('\x1b[<64;13;8M'), '');
  assert.deepEqual(events[4], { x: 12, y: 7, motion: false, release: false, wheel: 'up' });
  assert.equal(filter('\x1b[<65;13;8M'), '');
  assert.deepEqual(events[5], { x: 12, y: 7, motion: false, release: false, wheel: 'down' });

  assert.equal(filter('\x1b[A'), '\x1b[A');

  const music = Buffer.from('🎵', 'utf8');
  assert.equal(filter(music.subarray(0, 2)), '');
  assert.equal(filter(music.subarray(2)), '🎵');
});

test('offline skipping lands on the next downloaded queue row', () => {
  const items = [{ videoId: 'a' }, { videoId: null }, { videoId: 'b' }, { videoId: 'c' }];
  const has = (id: string | null) => id === 'b' || id === 'c';
  assert.equal(nextDownloaded(items, 0, 1, has), 2);
  assert.equal(nextDownloaded(items, 2, 1, has), 3);
  assert.equal(nextDownloaded(items, 3, -1, has), 2);
  assert.equal(nextDownloaded(items, 3, 1, has), null);
  assert.equal(nextDownloaded(items, 0, -1, has), null);
  assert.equal(nextDownloaded(items, 0, 1, () => false), null);
});

test('offline album selection plays its local playlist directly', async () => {
  const calls: string[] = [];
  const client = {
    playPlaylist: async (id: string) => {
      calls.push(`playPlaylist:${id}`);
      return { title: id };
    },
    playVideo: async (id: string) => {
      calls.push(`playVideo:${id}`);
      return { title: id };
    },
    next: async () => {
      calls.push('next');
      return true;
    },
    searchPage: async () => {
      calls.push('searchPage');
      return true;
    },
    playNextPage: async () => {
      calls.push('playNextPage');
      return { added: true, row: null };
    },
    tab: { js: async () => null },
  };
  const tui = new Tui(client as never, { offline: true });
  const state = tui as unknown as {
    offlineTracks: Set<string>;
    offlineAlbums: Set<string>;
    items: Array<Record<string, unknown>>;
    playResult: (result: Record<string, unknown>) => void;
  };
  state.offlineTracks = new Set<string>();
  state.offlineAlbums = new Set(['OLAK5uy_bird']);
  state.items = [{ index: 0, title: 'old', byline: '', length: null, current: true, videoId: 'old' }];
  state.playResult({
    kind: 'album',
    title: 'Bird And Diz',
    byline: 'Dizzy Gillespie',
    meta: '',
    playlistId: 'OLAK5uy_bird',
    downloaded: true,
    library: false,
    score: 0,
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ['playPlaylist:OLAK5uy_bird']);
});

test('crossfade gains use equal-power curves', () => {
  assert.deepEqual(crossfadeGains(0), { out: 1, inn: 0 });
  const mid = crossfadeGains(0.5);
  assert.ok(Math.abs(mid.out - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(mid.inn - Math.SQRT1_2) < 1e-9);
  assert.ok(Math.abs(mid.out * mid.out + mid.inn * mid.inn - 1) < 1e-9);
  const end = crossfadeGains(1);
  assert.ok(Math.abs(end.out) < 1e-9);
  assert.ok(Math.abs(end.inn - 1) < 1e-9);
  assert.deepEqual(crossfadeGains(-1), { out: 1, inn: 0 });
});

test('relative seeks clamp to the track', () => {
  assert.equal(seekPosition(10, 5, 100), 15);
  assert.equal(seekPosition(2, -5, 100), 0);
  assert.equal(seekPosition(99, 5, 100), 99.75);
  assert.equal(seekPosition(10, 5, null), 15);
  assert.equal(seekPosition(10, 5, 0.1), 0);
});

test('queue hides rows that have already played', () => {
  const items = [
    { current: false },
    { current: false },
    { current: true },
    { current: false },
  ];
  assert.equal(queueStartIndex(items), 2);
  assert.equal(queueStartIndex([{ current: false }]), 0);
  assert.equal(queueStartIndex([]), 0);

  // A stale selection on history snaps forward to the current row.
  assert.equal(clampQueueSelection(items, 0), 2);
  assert.equal(clampQueueSelection(items, 3), 3);

  // Moving up from the current row stays put; moving down advances.
  assert.equal(moveQueueSelection(items, 2, -1), 2);
  assert.equal(moveQueueSelection(items, 2, 1), 3);
  assert.equal(moveQueueSelection(items, 3, 1), 3);
});
