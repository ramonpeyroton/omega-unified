import { describe, it, expect } from 'vitest';
import {
  canEditScope, fmtFtIn, parseFtIn, openBlockers, areaNeedsReview, tradeReviewReasons, approvalBlockers,
  generalQuestions, tradeQuestions,
  applyPatch, describeChanges, tradeHash, tradeInLang, needsTranslation, normalizeTrade, normalizeArea,
  usageCost, sumUsage, trailLine, extractJson,
} from '../src/shared/lib/sow/model';

const trade = (id, extra = {}) => normalizeTrade({
  id, name: id.toUpperCase(), when: 'After demo', stop: [], forget: [], confirm: [], not: [], done: [],
  sections: [{ title: 'Work', tasks: [`Do the ${id} work`] }], area_ids: ['a1'], ...extra,
}, null);

const scope = (extra = {}) => ({
  v: 1, brief: '', lost: [], corrections: [],
  areas: [normalizeArea({ id: 'a1', name: 'Bathroom', w: 120, h: 96, modules: [{ type: 'toilet', x: 10, y: 2, w: 18, h: 28 }], issues: ['Toilet position guessed'] })],
  trades: [trade('demo'), trade('dry'), trade('tile')],
  questions: [
    { id: 'q1', text: 'Whole floor or half?', blocker: true, trade_ids: ['tile'], area_ids: ['a1'], answer: null, skipped: false },
    { id: 'q2', text: 'Which fan?', blocker: false, trade_ids: ['demo'], area_ids: [], answer: null, skipped: false },
  ],
  ...extra,
});
const NOW = '2026-12-16T15:00:00.000Z';

describe('who can edit and approve a scope of work', () => {
  it('only sales, owner and admin', () => {
    expect(canEditScope({ role: 'sales' })).toBe(true);
    expect(canEditScope({ role: 'salesperson' })).toBe(true);
    expect(canEditScope({ role: 'owner' })).toBe(true);
    expect(canEditScope({ role: 'admin' })).toBe(true);
    for (const role of ['operations', 'manager', 'receptionist', 'marketing', 'screen', undefined]) expect(canEditScope({ role })).toBe(false);
    expect(canEditScope(null)).toBe(false);
  });
});

describe('feet and inches', () => {
  it('writes inches the way a tape reads', () => {
    expect(fmtFtIn(184)).toBe('15\'4"');
    expect(fmtFtIn(36)).toBe("3'");
    expect(fmtFtIn(9)).toBe('9"');
  });
  it('reads what people type', () => {
    expect(parseFtIn("15'4")).toBe(184);
    expect(parseFtIn('15\'4"')).toBe(184);
    expect(parseFtIn('5 11')).toBe(71);
    expect(parseFtIn('71"')).toBe(71);
    expect(parseFtIn('5.5')).toBe(66);
    expect(parseFtIn('abc')).toBeNull();
    expect(parseFtIn('')).toBeNull();
  });
});

describe('what still needs a person (the red "?")', () => {
  it('a fresh scope is blocked by its blocker questions only', () => {
    expect(openBlockers(scope()).map((q) => q.id)).toEqual(['q1']);
  });
  it('a drawing needs review until its issues are resolved AND it is checked', () => {
    const s = scope();
    expect(areaNeedsReview(s.areas[0])).toBe(true);
    s.areas[0].issues[0].status = 'ok';
    expect(areaNeedsReview(s.areas[0])).toBe(true);
    s.areas[0].reviewed_at = NOW;
    expect(areaNeedsReview(s.areas[0])).toBe(false);
  });
  it('a sub lists every reason, and "don\'t know yet" closes a question', () => {
    const s = scope();
    expect(tradeReviewReasons(s, s.trades[2])).toEqual(['1 open question', '1 drawing issue', '1 drawing not checked', 'not reviewed']);
    s.questions[0].skipped = true;
    expect(tradeReviewReasons(s, s.trades[2])).toEqual(['1 drawing issue', '1 drawing not checked', 'not reviewed']);
  });
  it('approval stays blocked until everything was looked at', () => {
    const s = scope();
    // one line per sub, saying everything that sub still needs
    expect(approvalBlockers(s)).toEqual([
      'DEMO: 1 open question, 1 drawing issue, 1 drawing not checked, not reviewed',
      'DRY: 1 drawing issue, 1 drawing not checked, not reviewed',
      'TILE: 1 open question, 1 drawing issue, 1 drawing not checked, not reviewed',
    ]);
    s.questions[0].answer = 'Whole floor'; s.questions[1].skipped = true;
    s.areas[0].issues[0].status = 'fixed';
    expect(approvalBlockers(s)[1]).toBe('DRY: 1 drawing not checked, not reviewed');
    s.areas[0].reviewed_at = NOW;
    s.trades.forEach((t) => { t.reviewed_at = NOW; });
    expect(approvalBlockers(s)).toEqual([]);
  });
  it('a question belongs to its sub, or to the whole job when it has none', () => {
    const s = scope();
    expect(tradeQuestions(s, s.trades[2]).map((q) => q.id)).toEqual(['q1']);
    expect(generalQuestions(s)).toEqual([]);
    s.questions.push({ id: 'q3', text: 'Is there a permit?', blocker: false, trade_ids: [], area_ids: [], answer: null, skipped: false });
    s.questions[1].trade_ids = ['gone']; // its sub was merged away
    expect(generalQuestions(s).map((q) => q.id)).toEqual(['q2', 'q3']);
    s.areas[0].issues[0].status = 'ok'; s.areas[0].reviewed_at = NOW;
    s.questions[0].answer = 'Whole floor';
    s.trades.forEach((t) => { t.reviewed_at = NOW; });
    expect(approvalBlockers(s)).toEqual(['2 questions about the whole job not answered']);
  });
  it('a drawing that no sheet uses does not hold the approval', () => {
    const s = scope();
    s.areas.push(normalizeArea({ id: 'a2', name: 'Hallway', w: 60, h: 200, modules: [], issues: ['Width guessed'] }));
    s.questions.forEach((q) => { q.skipped = true; });
    s.areas[0].issues[0].status = 'ok'; s.areas[0].reviewed_at = NOW;
    s.trades.forEach((t) => { t.reviewed_at = NOW; });
    expect(approvalBlockers(s)).toEqual([]);
    s.trades[0].area_ids = ['a1', 'a2'];
    expect(approvalBlockers(s)).toEqual(['DEMO: 1 drawing issue, 1 drawing not checked']);
  });
});

describe('corrections and answers rewrite the scope', () => {
  const who = { name: 'Attila', at: NOW };
  it('merges two subs into one, keeps the order asked and drops the removed one from questions', () => {
    const s = scope();
    s.trades.forEach((t) => { t.reviewed_at = NOW; t.reviewed_by = 'Attila'; });
    const next = applyPatch(s, {
      trades_upsert: [{ ...s.trades[1], name: 'Drywall & Tile', sections: [{ title: 'Drywall', tasks: ['Hang board'] }, { title: 'Tile', tasks: ['Set tile'] }] }],
      trades_remove: ['tile'], order: ['dry', 'demo'], questions_close: ['q2'],
      area_issues: [{ area_id: 'a1', text: 'Tile limit changed' }],
    }, who);
    expect(next.trades.map((t) => t.id)).toEqual(['dry', 'demo']);
    expect(next.trades[0].name).toBe('Drywall & Tile');
    // the rewritten sheet has to be reviewed again; the untouched one keeps its review
    expect(next.trades[0].reviewed_at).toBeFalsy();
    expect(next.trades[1].reviewed_at).toBe(NOW);
    expect(next.questions.find((q) => q.id === 'q1').trade_ids).toEqual([]);
    expect(next.questions.find((q) => q.id === 'q2').answer).toBeTruthy();
    expect(next.areas[0].issues).toHaveLength(2);
    expect(next.areas[0].issues[1].status).toBe('open');
    // the original is not touched
    expect(s.trades).toHaveLength(3);
  });
  it('a merge never leaves a drawing without a sheet', () => {
    const s = scope();
    s.areas.push(normalizeArea({ id: 'a2', name: 'Shower wall', kind: 'elevation', w: 60, h: 96, modules: [], issues: [] }));
    s.trades[2].area_ids = ['a1', 'a2']; // only the tile sub used the shower wall
    const next = applyPatch(s, {
      trades_upsert: [{ ...s.trades[1], name: 'Drywall & Tile', area_ids: ['a1'] }], trades_remove: ['tile'],
    }, who);
    expect(next.trades.find((t) => t.id === 'dry').area_ids).toEqual(['a1', 'a2']);
    expect(next.trades.find((t) => t.id === 'demo').area_ids).toEqual(['a1']);
    // without a merge, taking a drawing off a sheet is respected
    const off = applyPatch(s, { trades_upsert: [{ ...s.trades[2], area_ids: ['a1'] }] }, who);
    expect(off.trades.find((t) => t.id === 'tile').area_ids).toEqual(['a1']);
  });
  it('a new question from the AI is added open', () => {
    const next = applyPatch(scope(), { questions_add: [{ text: 'Grout color?', blocker: false, trade_ids: ['tile', 'ghost'] }] }, who);
    const q = next.questions.at(-1);
    expect(q.text).toBe('Grout color?');
    expect(q.trade_ids).toEqual(['tile']);
    expect(q.answer).toBeFalsy();
  });
});

describe('history line of a manual edit', () => {
  it('says what changed', () => {
    const before = scope();
    const after = JSON.parse(JSON.stringify(before));
    after.trades[0].sections[0].tasks.push('Haul debris');
    after.trades[1].reviewed_at = NOW;
    after.trades[2].sub_id = 's1'; after.trades[2].sub_name = 'JM Tile';
    after.areas[0].modules[0].x = 40;
    after.areas[0].issues[0].status = 'fixed';
    const line = describeChanges(before, after);
    expect(line).toContain('Text: DEMO');
    expect(line).toContain('Drawings: Bathroom');
    expect(line).toContain('1 drawing issue resolved');
    expect(line).toContain('Reviewed: DRY');
    expect(line).toContain('Sub: TILE → JM Tile');
  });
  it('nothing important changed', () => {
    const s = scope();
    expect(describeChanges(s, JSON.parse(JSON.stringify(s)))).toBe('Small edits');
  });
});

describe('translations', () => {
  it('a translation is used only while the English text is the same', () => {
    const s = scope();
    const t = s.trades[0];
    expect(needsTranslation(s, t, 'en')).toBe(false);
    expect(needsTranslation(s, t, 'pt')).toBe(true);
    t.tr = { pt: { hash: tradeHash(t), name: 'DEMOLIÇÃO', when: 'Depois', stop: [], forget: [], sections: [{ title: 'Serviço', tasks: ['Fazer'] }], confirm: [], not: [], done: [] } };
    s.areas[0].tr = undefined;
    expect(tradeInLang(t, 'pt').text.name).toBe('DEMOLIÇÃO');
    expect(tradeInLang(t, 'pt').stale).toBe(false);
    t.sections[0].tasks.push('One more task');
    expect(tradeInLang(t, 'pt').stale).toBe(true);
    expect(needsTranslation(s, t, 'pt')).toBe(true);
  });
});

describe('AI cost shown in the history', () => {
  it('prices a request by model', () => {
    expect(usageCost('claude-fable-5-2', { input_tokens: 1_000_000, output_tokens: 100_000 })).toBeCloseTo(12, 5);
    expect(usageCost('claude-opus-5-5', { input_tokens: 500_000, output_tokens: 50_000 })).toBeCloseTo(3, 5);
    expect(usageCost('unknown-model', { input_tokens: 10 })).toBe(0);
  });
  it('adds up the requests of one action', () => {
    const total = sumUsage([
      { model: 'claude-fable-5-2', usage: { input_tokens: 50_000, output_tokens: 10_000 } },
      { model: 'claude-haiku-5-5', usage: { input_tokens: 10_000, output_tokens: 10_000 } },
    ]);
    expect(total.calls).toBe(2);
    expect(total.usd).toBe(0.81);
  });
});

describe('small helpers', () => {
  it('the trail line names version, action and person', () => {
    const line = trailLine({ version: 2, action: 'approved', user_name: 'Inacio', created_at: '2026-12-16T20:10:00Z' });
    expect(line).toContain('Version 2');
    expect(line).toContain('approved by Inacio');
    expect(line).toContain('12/16/26');
  });
  it('finds the JSON inside an AI answer', () => {
    expect(extractJson('Here it is:\n```json\n{"a": [1, 2]}\n```')).toEqual({ a: [1, 2] });
    expect(extractJson('{"a": "x}"} trailing words')).toEqual({ a: 'x}' });
    expect(() => extractJson('no json here')).toThrow();
  });
});
