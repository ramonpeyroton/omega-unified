import { describe, it, expect } from 'vitest';
import { coItems, coPriceMode, itemsTotal, isCoVoid, summarizeCo, coPaymentPlan } from '../src/shared/lib/changeOrders';

describe('change orders', () => {
  it('an old change order (description + amount) reads as one line with a single price', () => {
    const old = { description: 'Extra outlet', amount: '450' };
    expect(coItems(old)).toEqual([{ title: 'Extra outlet', details: '', price: 450 }]);
    expect(coPriceMode(old)).toBe('single');
  });

  it('a new change order keeps its items and drops empty lines', () => {
    const co = { items: [{ title: 'A', price: 100 }, { title: '', details: '' }, null, { details: 'only details', price: '50.5' }], price_mode: 'itemized' };
    expect(coItems(co)).toHaveLength(2);
    expect(coPriceMode(co)).toBe('itemized');
    expect(coPriceMode({ ...co, price_mode: 'single' })).toBe('single');
    expect(itemsTotal(coItems(co))).toBeCloseTo(150.5);
  });

  it('void is only the void status', () => {
    expect(isCoVoid({ status: 'void' })).toBe(true);
    expect(isCoVoid({ status: 'signed' })).toBe(false);
    expect(isCoVoid(null)).toBe(false);
  });

  it('summary: the title, or the item titles', () => {
    expect(summarizeCo('  Kitchen extras ', [{ title: 'x' }])).toBe('Kitchen extras');
    expect(summarizeCo('', [{ title: 'A' }, { title: '' }, { title: 'B' }])).toBe('A; B');
  });

  it('a change order is due in full on signing', () => {
    expect(coPaymentPlan({ items: [{ title: 'A' }] })).toEqual([{ label: 'Due upon signing', percent: 100 }]);
  });
});
