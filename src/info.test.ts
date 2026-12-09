import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Credit } from './credits.js';
import { parseRelease } from './discogs.js';
import { deriveFacts, resolveTrack } from './info.js';
import { parseRecording } from './musicbrainz.js';

const credits: Credit[] = [
  { role: 'Composer', name: 'Miles Davis', source: 'discogs' },
  { role: 'Producer', name: 'Irving Townsend', source: 'discogs' },
];

test('facts read like things a listener repeats', () => {
  const facts = deriveFacts(
    { label: 'Columbia', year: '1959', sources: ['discogs'] },
    { date: '1959-03-02', studio: 'Columbia 30th Street Studio', sources: ['musicbrainz'] },
    credits,
  );
  assert.ok(facts.includes('Written by Miles Davis'));
  assert.ok(facts.includes('Produced by Irving Townsend'));
  assert.ok(facts.includes('Recorded at Columbia 30th Street Studio'));
  assert.ok(facts.includes('Released on Columbia in 1959'));
});

test('a gap between recording and release becomes a fact', () => {
  const facts = deriveFacts({ year: '1961', sources: [] }, { date: '1959-03-02', sources: [] }, []);
  assert.ok(facts.includes('Recorded in 1959, released in 1961'));
});

test('a resolved track never hits the network when the title is known', async () => {
  const track = await resolveTrack({
    videoId: 'abc123',
    title: 'So What',
    artist: 'Miles Davis',
    album: 'Kind Of Blue',
  });
  assert.deepEqual(track, {
    title: 'So What',
    artist: 'Miles Davis',
    album: 'Kind Of Blue',
    duration: undefined,
    videoId: 'abc123',
  });
});

test('MusicBrainz performer attributes become instrument credits', () => {
  const parsed = parseRecording({
    id: 'mbid-1',
    title: 'So What',
    'first-release-date': '1959-08-17',
    relations: [
      { type: 'performer', artist: { name: 'Miles Davis' }, attributes: ['trumpet'] },
      {
        type: 'performer',
        artist: { name: 'John Coltrane' },
        attributes: ['tenor saxophone', 'solo'],
      },
      { type: 'producer', artist: { name: 'Irving Townsend' } },
      {
        type: 'recorded at',
        place: { name: 'Columbia 30th Street Studio' },
        begin: '1959-03-02',
      },
    ],
    releases: [
      { title: 'Kind of Blue', date: '1959-08-17', 'label-info': [{ label: { name: 'Columbia' } }] },
    ],
  });

  assert.equal(parsed.credits.length, 3);
  const trumpet = parsed.credits.find((c) => c.name === 'Miles Davis');
  assert.equal(trumpet?.role, 'Trumpet');
  const sax = parsed.credits.find((c) => c.name === 'John Coltrane');
  assert.equal(sax?.role, 'Saxophone');
  assert.match(sax?.detail ?? '', /Tenor/);
  assert.match(sax?.detail ?? '', /Solo/);
  assert.equal(parsed.recording?.date, '1959-03-02');
  assert.equal(parsed.recording?.studio, 'Columbia 30th Street Studio');
  assert.equal(parsed.album?.label, 'Columbia');
  assert.equal(parsed.album?.releaseDate, '1959-08-17');
});

test('a first-release date is not mistaken for a recording date', () => {
  const parsed = parseRecording({
    id: 'mbid-2',
    title: 'So What',
    'first-release-date': '1959-08-17',
    relations: [],
    releases: [],
  });
  assert.equal(parsed.recording, undefined);
});

test('Discogs credits are scoped to the track we asked about', () => {
  const parsed = parseRelease(
    {
      id: 123,
      title: 'Kind Of Blue',
      year: 1959,
      released: '1959-08-17',
      notes: 'Recorded March 2, 1959.',
      labels: [{ name: 'Columbia', catno: 'CL 1355' }],
      extraartists: [{ name: 'Irving Townsend', role: 'Producer' }],
      credits: [{ name: 'Bill Evans', role: 'Piano', tracks: 'A1' }],
      tracklist: [
        {
          position: 'A1',
          title: 'So What',
          extraartists: [{ name: 'Miles Davis', role: 'Trumpet' }],
        },
        {
          position: 'A2',
          title: 'Freddie Freeloader',
          extraartists: [{ name: 'Wynton Kelly', role: 'Piano' }],
        },
      ],
    },
    'So What',
  );

  const names = parsed.credits.map((c) => c.name);
  assert.ok(names.includes('Miles Davis'));
  assert.ok(names.includes('Bill Evans'));
  assert.ok(names.includes('Irving Townsend'));
  assert.ok(!names.includes('Wynton Kelly'));
  assert.equal(parsed.album.label, 'Columbia');
  assert.equal(parsed.album.catalog, 'CL 1355');
  assert.equal(parsed.notes.length, 1);
  assert.equal(parsed.notes[0].kind, 'liner');
});

test('Discogs disambiguation suffixes are stripped from names', () => {
  const parsed = parseRelease(
    {
      id: 1,
      title: 'X',
      extraartists: [{ name: 'Miles Davis (2)', role: 'Trumpet' }],
      tracklist: [],
    },
    'Y',
  );
  assert.equal(parsed.credits[0].name, 'Miles Davis');
});
