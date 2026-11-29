// v1.67.2: a player placed in a flight by hand ('@<flight id>') is flighted even with no tee in the Groups.
import { loadEngine } from './extract.mjs';
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; if (!c) console.log('FAIL', m); };
const E = loadEngine(); const ALL = n => Array(18).fill(n);
const mk = (player, per) => ({ player, holes: ALL(per), hole_count: 18 });
const cards = [mk('A', 4), mk('B', 5), mk('C', 4), mk('D', 5)];
const flights = [{ id: 'green', name: 'Green', tees: ['Green'] }, { id: 'combo', name: 'Combo+', tees: ['Combo', 'Gold'] }];
const prizes = [{ scope: 'green', place: 1, amount: 20 }, { scope: 'combo', place: 1, amount: 30 }];
const run = t => E.computeRoundPayout({ payout: { entry_per_player: 20 }, addons: [{ id: 'podium', entity: 'individual', dollar_per_player: 20, basis: 'gross', rank_by: 'round', table: { flights, prizes } }] }, { scorecards: cards, teeByPlayer: t });
const by = r => Object.fromEntries(r.payouts.map(p => [p.player, p.podium || 0]));

let r = run(new Map());
ok((r.podium.unflighted||[]).length === 4, 'no tees anywhere: all four unflighted (the Combo+ $0 bug)');
r = run(new Map([['a', 'Green'], ['b', 'Green'], ['c', '@combo'], ['d', '@COMBO']]));
ok((r.podium.unflighted||[]).length === 0, 'hand placements flight everyone');
let b = by(r);
ok(b.A === 20 && b.C === 30, 'A wins Green, C wins Combo+ ($30 paid, not sent back)');
const cs = r.podium.scopes.find(x => x.id === 'combo');
ok(cs.field === 2 && cs.finished === 2, 'Combo+ shows 2 of 2 finished');
r = run(new Map([['a', 'Green'], ['b', 'Green'], ['c', '@nope'], ['d', 'Combo']]));
ok((r.podium.unflighted||[]).join() === 'C', 'unknown flight id leaves that player unflighted; others still use tees');
console.log(`${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
