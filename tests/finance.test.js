import { describe, it, expect } from 'vitest';
import { dueDay, effectiveStatus, milestoneAmount, localDayISO } from '../src/shared/lib/finance';

const day = (y, m, d) => new Date(y, m - 1, d, 15, 30); // local afternoon

describe('payment installments', () => {
  it('a YYYY-MM-DD due date is that local day (not the day before)', () => {
    const d = dueDay('2026-10-15');
    expect([d.getFullYear(), d.getMonth() + 1, d.getDate()]).toEqual([2026, 10, 15]);
    expect(dueDay('')).toBeNull();
    expect(dueDay('not a date')).toBeNull();
  });

  it('paid and partial keep their status whatever the date', () => {
    expect(effectiveStatus({ status: 'paid', due_date: '2020-01-01' }, day(2026, 11, 1))).toBe('paid');
    expect(effectiveStatus({ status: 'partial', due_date: '2020-01-01' }, day(2026, 11, 1))).toBe('partial');
  });

  it('pending before the due date, due soon for 3 days of grace, then overdue', () => {
    const m = { status: 'pending', due_date: '2026-11-10' };
    expect(effectiveStatus(m, day(2026, 11, 9))).toBe('pending');
    expect(effectiveStatus(m, day(2026, 11, 10))).toBe('due_soon');
    expect(effectiveStatus(m, day(2026, 11, 13))).toBe('due_soon');
    expect(effectiveStatus(m, day(2026, 11, 14))).toBe('overdue');
  });

  it('no due date is never overdue', () => {
    expect(effectiveStatus({ status: 'pending', due_date: null }, day(2026, 11, 14))).toBe('pending');
    expect(effectiveStatus(null)).toBe('pending');
  });

  it('installment amount: explicit amount wins, else percent of the total', () => {
    expect(milestoneAmount({ amount: 73500, percent: 10 }, 245000)).toBe(73500);
    expect(milestoneAmount({ percent: 30 }, 245000)).toBe(73500);
    expect(milestoneAmount({ amount: '', percent: 10 }, 24500)).toBe(2450);
    expect(milestoneAmount({}, 1000)).toBe(0);
    expect(milestoneAmount(null, 1000)).toBe(0);
  });

  it('a 30/20/10x5 plan adds up to the contract total', () => {
    const plan = [30, 20, 10, 10, 10, 10, 10].map((percent) => ({ percent }));
    const sum = plan.reduce((s, p) => s + milestoneAmount(p, 245000), 0);
    expect(sum).toBeCloseTo(245000);
  });

  it('localDayISO pads month and day', () => {
    expect(localDayISO(new Date(2026, 0, 5, 23, 59))).toBe('2026-01-05');
  });
});
