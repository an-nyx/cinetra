import { test } from 'node:test';
import assert from 'node:assert/strict';
import { activityTime, createActivityLog, filterAndSortShows, personalStatus, personalStatusColors } from '../src/lib/show-library.ts';
const make = (name, status, completed, favorite, date) => ({ id: name, name, status, completed, favorite, createdAt: date, updatedAt: date });
const shows = [make('Waiting', 'watching', true, true, '2021-01-01'), make('Done', null, true, true, '2022-01-01'), make('Stopped', 'dropped', false, false, '2023-01-01'), make('Planned', 'planned', false, false, '2024-01-01'), make('Paused', 'paused', false, false, '2025-01-01'), make('Legacy', null, false, true, '2020-01-01')];
test('S2E0 waiting with 100% progress stays Watching and blue', () => {
  Object.assign(shows[0], { seasonsWatched: 2, episodesWatched: 0, progressPercent: 100, viewingState: 'caught_up' });
  assert.equal(personalStatus(shows[0]), 'watching');
  assert.equal(personalStatusColors[personalStatus(shows[0])], '#557da8');
  assert.equal(personalStatusColors[personalStatus(shows[1])], '#5c9775');
  assert.equal(personalStatusColors[personalStatus(shows[2])], '#a75d60');
  assert.equal(personalStatus(shows[5]), 'none');
});
test('status, completion, favorite, search and sorting combine', () => {
  for (const s of ['watching', 'completed', 'dropped', 'planned', 'paused', 'none']) assert.equal(filterAndSortShows(shows, '', { statusFilter: s }).length, 1);
  assert.deepEqual(filterAndSortShows(shows, 'a', { favoriteFilter: 'favorite', completeFilter: 'notCompleted', sortBy: 'dateOldest' }).map(s => s.name), ['Legacy', 'Waiting']);
  assert.deepEqual(filterAndSortShows(shows, '', { favoriteFilter: 'favorite', completeFilter: 'completed', statusFilter: 'completed' }).map(s => s.name), ['Done']);
  assert.deepEqual(filterAndSortShows(shows, '', { statusFilter: 'watching', completeFilter: 'completed' }), []);
  assert.deepEqual(filterAndSortShows(shows, '', { sortBy: 'nameDesc' }).map(s => s.name), ['Waiting', 'Stopped', 'Planned', 'Paused', 'Legacy', 'Done']);
});

test('date added newest uses creation time, independently of update time', () => {
  const items = [
    { ...make('Older', 'watching', false, false, '2020-01-01'), updatedAt: '2026-01-01', lastActivityAt: '2026-01-01' },
    { ...make('Newest', 'watching', false, false, '2024-01-01'), updatedAt: '2024-01-01', lastActivityAt: '2024-01-01' },
    { ...make('Middle', 'watching', false, false, '2022-01-01'), updatedAt: '2025-01-01', lastActivityAt: '2025-01-01' },
  ];
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'dateNewest' }).map(s => s.name), ['Newest', 'Middle', 'Older']);
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'updatedNewest' }).map(s => s.name), ['Older', 'Middle', 'Newest']);
});

test('Updated sorts by personal activity, never by background row changes (updatedAt)', () => {
  const items = [
    // An automatic status change or provider refresh touched this row today; the user last acted on it in 2024.
    { ...make('Background', 'completed', true, false, '2023-01-01'), updatedAt: '2026-12-05T10:00:00Z', lastActivityAt: '2024-01-01T00:00:00Z' },
    { ...make('Watched today', 'watching', false, false, '2022-01-01'), updatedAt: '2025-01-01T00:00:00Z', lastActivityAt: '2026-12-05T09:00:00Z' },
    { ...make('Last month', 'watching', false, false, '2021-01-01'), updatedAt: '2021-01-01T00:00:00Z', lastActivityAt: '2026-11-05T00:00:00Z' },
  ];
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'updatedNewest' }).map(s => s.name), ['Watched today', 'Last month', 'Background']);
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'updatedOldest' }).map(s => s.name), ['Background', 'Last month', 'Watched today']);
});

test('Updated: older servers without activity fall back to the date added', () => {
  const items = [{ ...make('A', 'watching', false, false, '2020-01-01'), updatedAt: '2026-01-01' }, { ...make('B', 'watching', false, false, '2022-01-01'), updatedAt: '2020-01-01' }];
  assert.equal(activityTime(items[0]), Date.parse('2020-01-01'));
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'updatedNewest' }).map(s => s.name), ['B', 'A']);
  assert.equal(activityTime({ createdAt: '2020-01-01', lastActivityAt: 'not a date' }), Date.parse('2020-01-01'));
});

test('Updated: deterministic ties (added date, then id) and Oldest is the exact reverse, for any input order', () => {
  const same = '2026-12-01T00:00:00Z';
  const items = [
    { ...make('b', 'watching', false, false, '2024-01-01'), id: 'id-b', lastActivityAt: same },
    { ...make('a', 'watching', false, false, '2024-01-01'), id: 'id-a', lastActivityAt: same },
    { ...make('c', 'watching', false, false, '2025-01-01'), id: 'id-c', lastActivityAt: same },
    { ...make('d', 'watching', false, false, '2020-01-01'), id: 'id-d', lastActivityAt: '2026-12-02T00:00:00Z' },
  ];
  const newest = ['d', 'c', 'a', 'b'];
  for (let i = 0; i < 24; i++) {
    const shuffled = [...items].sort(() => Math.sin(i * 7 + items.length) - 0.1);
    assert.deepEqual(filterAndSortShows([...shuffled].reverse(), '', { sortBy: 'updatedNewest' }).map(s => s.name), newest);
    assert.deepEqual(filterAndSortShows(shuffled, '', { sortBy: 'updatedOldest' }).map(s => s.name), [...newest].reverse());
  }
});

test('Updated combines with search and filters', () => {
  const items = [
    { ...make('Alpha', 'watching', false, true, '2020-01-01'), lastActivityAt: '2026-01-03' },
    { ...make('Beta', 'dropped', false, true, '2020-01-01'), lastActivityAt: '2026-01-04' },
    { ...make('Alpine', 'watching', false, false, '2020-01-01'), lastActivityAt: '2026-01-05' },
  ];
  assert.deepEqual(filterAndSortShows(items, 'al', { sortBy: 'updatedNewest', statusFilter: 'watching' }).map(s => s.name), ['Alpine', 'Alpha']);
  assert.deepEqual(filterAndSortShows(items, '', { sortBy: 'updatedOldest', favoriteFilter: 'favorite' }).map(s => s.name), ['Alpha', 'Beta']);
});

test('activity log: a confirmed save moves the card at once; older responses can never move it back', () => {
  const log = createActivityLog();
  const library = [
    { ...make('Top', 'watching', false, false, '2020-01-01'), id: 'top', lastActivityAt: '2026-12-04T00:00:00Z' },
    { ...make('Marked', 'watching', false, false, '2020-01-01'), id: 'marked', lastActivityAt: '2026-01-01T00:00:00Z' },
  ];
  const sort = () => { log.observe(library, tracking); return filterAndSortShows(library, '', { sortBy: 'updatedNewest' }, log.time).map(s => s.id); };
  let tracking = [{ showId: 'marked', lastActivityAt: '2026-01-01T00:00:00Z' }];
  assert.deepEqual(sort(), ['top', 'marked']);
  // The confirmed save answer (tracking summary) arrives: the card moves to the top without reloading the library.
  tracking = [{ showId: 'marked', lastActivityAt: '2026-12-05T10:00:00Z' }];
  assert.deepEqual(sort(), ['marked', 'top']);
  // A library or tracking read that started before the save answers afterwards with the older time.
  tracking = [{ showId: 'marked', lastActivityAt: '2026-01-01T00:00:00Z' }];
  assert.deepEqual(sort(), ['marked', 'top'], 'stale tracking read ignored');
  library[1] = { ...library[1], lastActivityAt: '2026-01-01T00:00:00Z', updatedAt: '2026-12-05T11:00:00Z' };
  assert.deepEqual(sort(), ['marked', 'top'], 'stale library row ignored');
  // Rows without activity (older server, failed summary) change nothing.
  tracking = [{ showId: 'marked' }, { showId: 'top', lastActivityAt: null }];
  assert.deepEqual(sort(), ['marked', 'top']);
  // A later save on the other show moves that one up.
  tracking = [{ showId: 'top', lastActivityAt: '2026-12-05T12:00:00Z' }];
  assert.deepEqual(sort(), ['top', 'marked']);
});
