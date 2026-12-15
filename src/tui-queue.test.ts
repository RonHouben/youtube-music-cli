import test from 'node:test';
import assert from 'node:assert/strict';
import { detailKey, type SearchDetail } from './tui/details.js';
import { Tui } from './tui/app.js';
import type { SearchResult } from './tui/search.js';

function album(title: string, browseId: string): SearchResult {
  return {
    kind: 'album',
    title,
    byline: 'Artist',
    meta: '',
    browseId,
    downloaded: true,
    library: false,
    score: 0,
  };
}

interface QueueState {
  offlineTracks: Set<string>;
  search: {
    results: SearchResult[];
    selected: number;
  };
  detailCache: Map<string, SearchDetail>;
  pendingQueue: Array<{ id: number; rows: Array<{ title: string; pending?: boolean }> }>;
  items: Array<Record<string, unknown>>;
  queueSelected: () => void;
}

test('queue actions are queued instead of dropped and show optimistic rows', async () => {
  let releaseFirst!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  const calls: string[] = [];
  const live: Array<Record<string, unknown>> = [];
  const client = {
    queueAddPage: async (title: string) => {
      calls.push(`start:${title}`);
      if (calls.length === 1) await gate;
      live.push({
        index: live.length,
        title,
        byline: 'Artist',
        length: null,
        current: false,
        videoId: `id-${live.length}`,
      });
      calls.push(`end:${title}`);
      return { added: true, row: 'header' };
    },
    queueItems: async () => live,
    tab: { js: async () => null },
  };
  const tui = new Tui(client as never, { offline: true });
  const state = tui as unknown as QueueState;
  const first = album('First', 'MPREb_first');
  const second = album('Second', 'MPREb_second');
  state.offlineTracks = new Set();
  state.items = [];
  state.search.results = [first, second];
  state.search.selected = 0;
  state.detailCache.set(detailKey(first), {
    heading: [],
    tracks: [{ title: 'First Track', artist: 'Artist', duration: '3:00', videoId: 'a' }],
  });
  state.detailCache.set(detailKey(second), {
    heading: [],
    tracks: [{ title: 'Second Track', artist: 'Artist', duration: '4:00', videoId: 'b' }],
  });

  state.queueSelected();
  state.search.selected = 1;
  state.queueSelected();

  // Both albums appear in the queue pane immediately, including the second
  // one whose browser action has not started yet.
  assert.deepEqual(
    state.pendingQueue.flatMap((job) => job.rows.map((row) => row.title)),
    ['First Track', 'Second Track'],
  );
  assert.ok(state.pendingQueue.every((job) => job.rows.every((row) => row.pending)));

  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(calls, ['start:First']);

  releaseFirst();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  // The second album is queued after the first finishes, not dropped.
  assert.deepEqual(calls, ['start:First', 'end:First', 'start:Second', 'end:Second']);
  assert.equal(live.length, 2);
  assert.equal(state.pendingQueue.length, 0);
  assert.equal(state.items.length, 2);
});

test('marked queue rows are removed together, and unmarked removes the highlighted row', async () => {
  let live = [
    { index: 0, title: 'One', byline: '', length: null, current: true, videoId: 'a' },
    { index: 1, title: 'Two', byline: '', length: null, current: false, videoId: 'b' },
    { index: 2, title: 'Three', byline: '', length: null, current: false, videoId: 'c' },
    { index: 3, title: 'Four', byline: '', length: null, current: false, videoId: 'd' },
  ];
  const removed: number[][] = [];
  const client = {
    removeQueueItems: async (slots: number[]) => {
      removed.push(slots);
      const before = live.length;
      live = live
        .filter((item) => !slots.includes(item.index))
        .map((item, index) => ({ ...item, index }));
      return { removed: before - live.length, remaining: live.length };
    },
    queueItems: async () => live,
    tab: { js: async () => null },
  };
  const tui = new Tui(client as never, { offline: true });
  const state = tui as unknown as QueueState & {
    selected: number;
    marked: Set<number>;
    status: string;
    toggleQueueMark: () => void;
    removeQueueSelection: () => void;
  };
  state.offlineTracks = new Set();
  state.items = live;
  state.selected = 1;

  state.toggleQueueMark();
  assert.deepEqual([...state.marked], [1]);
  assert.equal(state.selected, 2);
  state.toggleQueueMark();
  assert.deepEqual([...state.marked], [1, 2]);

  state.removeQueueSelection();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(removed, [[2, 1]]);
  assert.equal(state.marked.size, 0);
  assert.deepEqual(
    state.items.map((item) => item.title),
    ['One', 'Four'],
  );
  assert.equal(state.status, 'removed 2 from queue');

  // With nothing marked, d removes the highlighted row only.
  state.selected = 1;
  state.removeQueueSelection();
  await new Promise((resolve) => setTimeout(resolve, 0));
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(removed, [
    [2, 1],
    [1],
  ]);
  assert.deepEqual(
    state.items.map((item) => item.title),
    ['One'],
  );
});
