import test from 'node:test';
import assert from 'node:assert/strict';
import {
  artPrior,
  chooseMode,
  classifyFamily,
  classifySection,
  parseVisualizerChoice,
  SectionTracker,
  VisualDirector,
  type TrackFeatures,
} from './tui/mood.js';
import { AUTO_MODES } from './tui/mood.js';
import type { ArtGrid } from './tui/art.js';

const features = (over: Partial<TrackFeatures> = {}): TrackFeatures => ({
  seconds: 20,
  energy: 0.1,
  relativeEnergy: 1,
  bass: 0.1,
  mid: 0.2,
  treble: 0.1,
  brightness: 0.25,
  dynamics: 0.05,
  beatRate: 0,
  ...over,
});

const bands = (energy: number) => ({
  energy,
  bass: energy * 0.6,
  mid: energy * 0.8,
  treble: energy * 0.4,
});

test('section states follow the energy arch', () => {
  assert.equal(classifySection(features()), 'calm');
  assert.equal(classifySection(features({ energy: 0.12, dynamics: 0.02 })), 'calm');
  assert.equal(
    classifySection(features({ energy: 0.34, relativeEnergy: 0.9 })),
    'drift',
  );
  assert.equal(
    classifySection(features({ energy: 0.42, relativeEnergy: 1.0 })),
    'drift',
  );
  assert.equal(
    classifySection(features({ energy: 0.55, relativeEnergy: 1.2, beatRate: 0.6 })),
    'groove',
  );
  assert.equal(
    classifySection(features({ energy: 0.62, relativeEnergy: 1.4, beatRate: 2.2 })),
    'drive',
  );
  assert.equal(
    classifySection(
      features({ energy: 0.62, relativeEnergy: 1.4, beatRate: 2.2, brightness: 0.5 }),
    ),
    'bright',
  );
});

test('auto modes keep the artwork visible and cover every state', () => {
  assert.ok(!AUTO_MODES.includes('radial'));
  assert.ok(!AUTO_MODES.includes('orbit'));
  assert.ok(!AUTO_MODES.includes('rain'));
  assert.ok(!AUTO_MODES.includes('lissajous'));
  const states = ['calm', 'sustain', 'drift', 'groove', 'drive', 'bright'] as const;
  for (const family of ['dark', 'warm', 'bright'] as const) {
    for (const state of states) {
      assert.ok(AUTO_MODES.includes(chooseMode(state, family)));
    }
  }
});

test('families separate dark, warm and bright tracks', () => {
  assert.equal(classifyFamily(features({ brightness: 0.25, energy: 0.15 })), 'dark');
  assert.equal(classifyFamily(features({ brightness: 0.35, energy: 0.4 })), 'warm');
  assert.equal(classifyFamily(features({ brightness: 0.5, energy: 0.5 })), 'bright');
});

test('art prior uses cover brightness and saturation', () => {
  const grid = (colors: string[]): ArtGrid => ({
    cols: colors.length,
    rows: 1,
    cells: colors.map((fg) => ({ ch: '⣿', fg })),
  });
  assert.equal(artPrior(grid(['#101010', '#141414'])), 'dots');
  assert.equal(artPrior(grid(['#ffdd22', '#ff4422'])), 'bars');
  assert.equal(artPrior(grid(['#777777', '#888888'])), 'scope');
  assert.equal(artPrior(grid(['#b06040', '#a05030'])), 'mirror');
  assert.equal(artPrior(null), 'mirror');
});

test('tracker reads quiet and loud passages', () => {
  const tracker = new SectionTracker();
  for (let t = 0; t < 12; t += 0.1) tracker.observe(bands(0.08), 0.1);
  const quiet = tracker.snapshot();
  assert.ok(quiet.energy < 0.2);
  assert.equal(quiet.beatRate, 0);
  assert.ok(quiet.relativeEnergy >= 0.7);

  const loud = new SectionTracker();
  for (let t = 0; t < 12; t += 0.1) {
    const pulse = Math.round(t * 10) % 5 === 0;
    loud.observe(bands(pulse ? 0.9 : 0.45), 0.1);
  }
  const peak = loud.snapshot();
  assert.ok(peak.energy > 0.45);
  assert.ok(peak.beatRate > 1);
});

test('visualizer choices parse mode ids', () => {
  assert.equal(parseVisualizerChoice('auto'), 'auto');
  assert.equal(parseVisualizerChoice('BARS'), 'bars');
  assert.equal(parseVisualizerChoice('nope'), null);
});

test('director switches once the arch changes', () => {
  const director = new VisualDirector();
  director.reset('mirror', 0);
  let now = 0;
  const decisions: Array<{ at: number; mode: string; reason: string }> = [];
  const tick = (seconds: number, energy: number, pulse = false) => {
    for (let t = 0; t < seconds - 1e-9; t += 0.1) {
      const e = pulse && Math.round(t * 10) % 5 === 0 ? 0.9 : pulse ? 0.45 : energy;
      director.observe(bands(e), 0.1);
      now += 0.1;
      const decision = director.decide(now, { position: now, duration: 240 });
      if (decision) decisions.push({ at: now, mode: decision.mode, reason: decision.reason });
    }
  };

  tick(12, 0.08);
  assert.ok(director.decided, 'audio takes over after the intro');
  const cold = decisions.find((d) => d.reason === 'cold');
  assert.ok(cold);

  const before = decisions.length;
  tick(12, 0, true);
  const after = decisions.slice(before);
  assert.ok(after.length >= 1, 'the loud section causes a switch');
  assert.equal(after[0].reason, 'section');
  assert.ok(after[0].at - 12 >= 1.5, 'a switch waits for confirmation');
  assert.ok(AUTO_MODES.includes(after[0].mode as never));
});
