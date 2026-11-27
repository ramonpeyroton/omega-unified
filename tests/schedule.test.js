import { describe, it, expect } from 'vitest';
import { followUpBucket } from '../src/shared/lib/followUps';
import { planRows, withPlanRows } from '../src/shared/lib/phasePlan';
import { isAck } from '../api/_lib/teamAlerts.js';

// Wed Nov 4 2026, 10:00 in New York (EST = UTC-5).
const NOW = new Date('2026-11-04T15:00:00Z');
const at = (iso, extra = {}) => ({ starts_at: iso, visit_status: 'to_do', ...extra });

describe('follow-up colors', () => {
  it('red only from the day after; today stays in this week', () => {
    expect(followUpBucket(at('2026-11-03T15:00:00Z'), NOW)).toBe('overdue');
    expect(followUpBucket(at('2026-11-04T13:00:00Z'), NOW)).toBe('week'); // earlier today
    expect(followUpBucket(at('2026-11-04T23:00:00Z'), NOW)).toBe('week');
  });

  it('this week ends on Sunday; next Monday is "later"', () => {
    expect(followUpBucket(at('2026-11-08T15:00:00Z'), NOW)).toBe('week'); // Sunday
    expect(followUpBucket(at('2026-11-09T15:00:00Z'), NOW)).toBe('later'); // Monday
  });

  it('done is done, whatever the date', () => {
    expect(followUpBucket(at('2026-10-01T15:00:00Z', { visit_status: 'completed' }), NOW)).toBe('done');
  });

  it('a late-evening NY follow-up is not pushed to the next day', () => {
    // 9pm NY on Nov 3 = Nov 4 02:00 UTC → still yesterday → overdue.
    expect(followUpBucket(at('2026-11-04T02:00:00Z'), NOW)).toBe('overdue');
  });
});

describe('phase plan', () => {
  it('a phase saved before "schedule" reads as one row', () => {
    expect(planRows({ id: 'p1', sub_name: 'Silva Tile', start_date: '2026-11-02', end_date: '2026-11-05' }))
      .toEqual([{ id: 'p1_r1', sub_id: null, sub_name: 'Silva Tile', start_date: '2026-11-02', end_date: '2026-11-05' }]);
    expect(planRows({ id: 'p2' })).toEqual([]);
  });

  it('summary dates are the earliest start and the latest end', () => {
    const ph = withPlanRows({ id: 'p1' }, [
      { id: 'a', sub_name: 'Excavator', start_date: '2026-09-04', end_date: '2026-09-10' },
      { id: 'b', sub_name: 'Foundation', start_date: '2026-09-01', end_date: '2026-09-03' },
    ]);
    expect(ph.start_date).toBe('2026-09-01');
    expect(ph.end_date).toBe('2026-09-10');
    expect(ph.schedule).toHaveLength(2);
  });
});

describe('client group watcher: thanks/ok are not questions', () => {
  it('acks are skipped, real questions are not', () => {
    for (const t of ['ok', 'Thanks!', 'thank you Attila', 'sounds good']) expect(isAck(t, ['attila'])).toBe(true);
    for (const t of ['When does the crew come back?', 'ok but what about the tile?']) expect(isAck(t, ['attila'])).toBe(false);
  });
});
