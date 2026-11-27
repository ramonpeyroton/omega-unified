import { describe, it, expect } from 'vitest';
import {
  priceMode, sectionPrice, sectionsTotal, discountAmount, estimateDiscount, estimateTotal,
} from '../src/shared/lib/estimatePricing';

const sections = [
  { title: 'Demo', price: 1000, items: [{ price: 200 }, { price: '300.50' }] },
  { title: 'Tile', price: 2500, items: [{ price: 1200 }, { price: null }, { price: 'abc' }] },
];

describe('estimate price formats', () => {
  it('unknown mode falls back to breakdown', () => {
    expect(priceMode(undefined)).toBe('breakdown');
    expect(priceMode('weird')).toBe('breakdown');
    expect(priceMode('section')).toBe('section');
    expect(priceMode('single')).toBe('single');
  });

  it('breakdown and single add the items; section uses the typed section price', () => {
    expect(sectionsTotal(sections, 'breakdown')).toBeCloseTo(1700.5);
    expect(sectionsTotal(sections, 'single')).toBeCloseTo(1700.5);
    expect(sectionsTotal(sections, 'section')).toBe(3500);
    expect(sectionPrice(sections[0], 'section')).toBe(1000);
  });

  it('a merged contract keeps each section in its own estimate format', () => {
    const merged = [{ ...sections[0], price_mode: 'section' }, { ...sections[1], price_mode: 'breakdown' }];
    expect(sectionsTotal(merged, 'breakdown')).toBe(1000 + 1200);
  });

  it('empty input is zero, never NaN', () => {
    expect(sectionsTotal(null, 'breakdown')).toBe(0);
    expect(sectionsTotal([{}], 'section')).toBe(0);
  });
});

describe('estimate discount', () => {
  it('percent and fixed amount', () => {
    expect(discountAmount(10000, 'percent', 10)).toBe(1000);
    expect(discountAmount(10000, 'amount', 750)).toBe(750);
    expect(discountAmount(999.99, 'percent', 33)).toBe(330);
  });

  it('never more than the subtotal, never negative, never over 100%', () => {
    expect(discountAmount(500, 'amount', 900)).toBe(500);
    expect(discountAmount(500, 'percent', 250)).toBe(500);
    expect(discountAmount(500, 'amount', -50)).toBe(0);
    expect(discountAmount(500, 'other', 50)).toBe(0);
    expect(discountAmount(0, 'percent', 10)).toBe(0);
  });

  it('estimateDiscount returns subtotal, amount and the total after discount', () => {
    const d = estimateDiscount({ sections, display_mode: 'section', discount_type: 'percent', discount_value: 10, discount_label: 'Neighbor' });
    expect(d).toEqual({ subtotal: 3500, amount: 350, label: 'Neighbor (10%)', total: 3150 });
    expect(estimateDiscount({ sections, discount_type: null, discount_value: 10 })).toBeNull();
  });

  it('the saved total wins over the section math', () => {
    expect(estimateTotal({ total_amount: '4321.10', sections, display_mode: 'section' })).toBe(4321.1);
    expect(estimateTotal({ sections, display_mode: 'section' })).toBe(3500);
    expect(estimateTotal(null)).toBe(0);
  });
});
