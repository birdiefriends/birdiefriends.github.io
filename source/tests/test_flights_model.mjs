// Flights are a rule + a roster, not a tee-name match: a flight can be by tee box, by AGE (the host types ages; only the flight is kept) or hand-picked,
// and a player placed by name always wins over a tee match. Built after the 1Man's "Combo+" flight matched no tee ("Combo", "Gold").
import fs from 'fs';
import vm from 'vm';
import { loadEngine, extractFn } from './extract.mjs';
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; if (!c) console.log('FAIL', m); };
const E = loadEngine();
const table = fl => ({ flights: fl, prizes: [{ scope: 'overall', place: 1, amount: 40 }, ...fl.map(f => ({ scope: f.id, place: 1, amount: 20 }))] });
const cfg = fl => ({ dollar_per_player: 20, rank_by: 'round', basis: 'gross', table: table(fl) });
const V = (fl) => E.validateGameConfig('podium', cfg(fl));

// 1. validation
ok(V([{ id: 'f1', name: 'Under 40', rule: { type: 'age', max: 39 } }, { id: 'f2', name: '40 and over', rule: { type: 'age', min: 40 } }]).ok, 'age flights with no tees or players are valid');
ok(V([{ id: 'f1', name: 'Mine', rule: { type: 'pick' } }]).ok, 'a hand-picked flight is valid on its own');
ok(!V([{ id: 'f1', name: 'Age?', rule: { type: 'age' } }]).ok, 'an age flight needs a from or a to age');
ok(!V([{ id: 'f1', name: 'Bad', rule: { type: 'zodiac' } }]).ok, 'unknown rule types are refused');
ok(!V([{ id: 'f1', name: 'Empty' }]).ok, 'a flight with no tees, players or rule is still refused');
ok(!V([{ id: 'f1', name: 'Silly', rule: { type: 'age', min: 0 } }]).ok && !V([{ id: 'f1', name: 'Silly', rule: { type: 'age', max: 200 } }]).ok, 'ages must be 1 to 120');
// 2. clean keeps the rule and the placed players
const c2 = E.cleanGameConfig('podium', cfg([{ id: 'f1', name: 'Under 40', rule: { type: 'age', max: 39 }, players: ['Ann'] }, { id: 'f2', name: 'Tees', tees: ['Gold'] }]));
ok(c2.table.flights[0].rule.type === 'age' && c2.table.flights[0].rule.max === 39 && c2.table.flights[0].players[0] === 'Ann' && !c2.table.flights[1].rule, 'clean keeps an age rule and its players, and a tee flight has no rule');

// 3. a player named into a flight wins over any tee match, whichever flight comes first
const fl3 = [{ id: 'f1', name: 'Green', tees: ['Green'] }, { id: 'f2', name: 'Combo+', tees: ['Combo', 'Gold'], players: ['Gus'] }];
const tee3 = new Map([['gus', 'Green'], ['ann', 'Green'], ['bo', 'Gold']]);
ok(E.flightOfPlayer(fl3, 'Gus', tee3) === 'f2', 'Gus is on a Green tee but was placed in Combo+: the placement wins');
ok(E.flightOfPlayer(fl3, 'Ann', tee3) === 'f1' && E.flightOfPlayer(fl3, 'Bo', tee3) === 'f2', 'everyone else still follows the tee box');
ok(E.flightOfPlayer([{ id: 'f1', name: 'X', tees: ['Combo+'] }], 'Bo', tee3) === null, 'the 1Man mismatch: a flight named for tee "Combo+" catches nobody on Combo or Gold');
// 4. age lookup
const fa = [{ id: 'young', name: 'Under 40', rule: { type: 'age', max: 39 } }, { id: 'old', name: '40+', rule: { type: 'age', min: 40 } }];
ok(E.flightForAge(fa, 39) === 'young' && E.flightForAge(fa, 40) === 'old' && E.flightForAge(fa, 72) === 'old' && E.flightForAge(fa, 18) === 'young', 'ages land in the right flight, 40 is the first of the older flight');
ok(E.flightForAge(fa, '') === null && E.flightForAge(fa, 0) === null && E.flightForAge(fa, 'abc') === null, 'no age, zero or junk picks nothing');
ok(E.flightForAge([{ id: 'a', rule: { type: 'age', max: 50 } }, { id: 'b', rule: { type: 'age', min: 40 } }], 45) === null, 'an age in two overlapping flights picks nothing (the host decides)');

// 5. end to end: an AGE flight event with no tee boxes anywhere. Ages were typed at the roster; only the placed names are saved.
const PARS = [4, 4, 3, 5, 4, 4, 3, 4, 5, 4, 4, 3, 5, 4, 4, 3, 4, 5];
const card = (p, add) => ({ player: p, input_type: 'strokes', hole_count: 18, holes: PARS.map((x, i) => x + (add + (i % 3 === 0 ? 1 : 0))) });
const NAMES = ['Al', 'Bea', 'Cy', 'Di', 'Ed', 'Flo'], cards = NAMES.map((n, i) => card(n, i % 3));   // Al, Di best (add 0), then Bea/Ed, then Cy/Flo
const yng = ['Al', 'Bea', 'Cy'], old = ['Di', 'Ed', 'Flo'];
const rowAge = { games: ['podium'], dollar_per_player: 20, game_configs: { podium: { dollar_per_player: 7.5, rank_by: 'round', basis: 'gross', table: table([{ id: 'young', name: 'Under 40', rule: { type: 'age', max: 39 }, players: yng }, { id: 'old', name: '40+', rule: { type: 'age', min: 40 }, players: old }]) } } };
const pr = E.computeGatheringGamesPayout(JSON.parse(JSON.stringify(rowAge)), cards, {}, [], undefined);
const sc = Object.fromEntries(pr.podium.scopes.map(s => [s.id, s.field]));
ok(sc.young === 3 && sc.old === 3 && (pr.podium.unflighted || []).length === 0, 'age flights built from placed names: 3 and 3, nobody left out: ' + JSON.stringify(sc) + ' unflighted ' + JSON.stringify(pr.podium.unflighted || []));
const winners = Object.fromEntries(pr.podium.prizes.map(p => [p.scope, (p.winners || []).map(w => w.player).join()]));
ok(winners.young === 'Al' && winners.old === 'Di', 'each age flight pays its own best score: ' + JSON.stringify(winners));
const paid = pr.payouts.reduce((t, p) => t + p.total, 0); ok(Math.abs(paid + pr.unallocated - pr.total_pot) < 1e-6, 'money balances');

// 6. the 1Man repaired: a "Combo+" flight that matches no tee gets its 14 players by name, and nobody is dropped
const names1 = Array.from({ length: 24 }, (_, i) => 'P' + (i + 1)), tee1 = new Map(names1.map((n, i) => [n.toLowerCase(), i < 10 ? 'Green' : i < 17 ? 'Combo' : 'Gold']));
const cards1 = names1.map((n, i) => card(n, i % 3));
const mk = fl => E.computeGatheringGamesPayout(JSON.parse(JSON.stringify({ games: ['podium'], dollar_per_player: 20, game_configs: { podium: { dollar_per_player: 7.5, rank_by: 'round', basis: 'gross', table: table(fl) } } })), cards1, {}, [], { teeByPlayer: tee1 });
const broken = mk([{ id: 'f1', name: 'Green', tees: ['Green'] }, { id: 'f2', name: 'Combo+', tees: ['Combo+'] }]);
ok((broken.podium.unflighted || []).length === 14, 'the 1Man as configured: 14 players had no flight, got ' + (broken.podium.unflighted || []).length);
const fixed = mk([{ id: 'f1', name: 'Green', tees: ['Green'] }, { id: 'f2', name: 'Combo+', tees: ['Combo+'], players: names1.slice(10) }]);
ok((fixed.podium.unflighted || []).length === 0 && fixed.podium.scopes.find(s => s.id === 'f2').field === 14, 'placing those 14 by name repairs it: Combo+ has 14, nobody left out');

// 7. portal behaviour: choosing a flight posts by name to the server; an age picks the flight and saves it
const src = fs.readFileSync(new URL('../portal.html', import.meta.url), 'utf8'), wk = fs.readFileSync(new URL('../bf_experiences_worker.js', import.meta.url), 'utf8');
{
  const posts = [], els = {}; const el = id => els[id] || (els[id] = { id, value: '', style: {}, textContent: '', classList: { contains: () => false } });
  const flights = [{ id: 'young', name: 'Under 40', rule: { type: 'age', max: 39 } }, { id: 'old', name: '40+', rule: { type: 'age', min: 40 } }];
  const ctx = { console, JSON, Number, String, Object, Array, Map, Set, BFEngine: E, BFE_API: 'https://bfe', currentPlayer: 'Host', document: { getElementById: el }, window: { _faNames: ['Di', 'Ed'] }, showToast: m => (ctx.toast = m), gcRecalcSoon: () => {},
    _gcFlights: new Map([[7, flights]]), fetch: async (u, o) => { posts.push([u, JSON.parse(o.body)]); return { json: async () => ({ ok: true, flights }) }; } };
  ctx.window = ctx; ctx._faNames = ['Di', 'Ed'];
  vm.createContext(ctx); vm.runInContext(['gcPostFlights', 'flightAssignPick', 'flightAssignAge'].map(n => extractFn(src, n)).join('\n') + '\nthis.pick = flightAssignPick; this.age = flightAssignAge;', ctx);
  el('fa-age-1').value = '52'; await ctx.age(7, 1);
  ok(el('fa-sel-1').value === 'old' && posts.length === 1 && posts[0][0] === 'https://bfe/bfe/gathering-games/7/flights' && posts[0][1].host_id === 'Host' && posts[0][1].assign.Ed === 'old', 'typing age 52 for Ed picks "40+" and saves him by name: ' + JSON.stringify(posts[0]));
  ok(!JSON.stringify(posts).includes('52'), 'the age itself is never sent');
  el('fa-age-0').value = '0'; await ctx.age(7, 0);
  ok(posts.length === 1, 'an age that fits no flight (0) posts nothing');
}
ok(src.includes('function openFlightAssignSheet(gid)') && src.includes('ages are never saved') && src.includes('onclick="openFlightAssignSheet(${gatheringId})"'), 'the Close sheet has Assign flights, and says ages are never saved');
ok(src.includes('async function gcMigrateLocalFlights') && src.includes('await gcMigrateLocalFlights(gatheringId, pzt.flights)'), 'flights placed on one phone move to the server when Close opens');
ok(src.includes("pzFlightRule(${i},'${k}')") && src.includes('function pzFlightAge(') && src.includes("...(f.players && f.players.length ? { players: f.players } : {}), ...(f.rule && f.rule.type !== 'tee' ? { rule: f.rule } : {})"), 'the flight form offers Tee box / Age / Hand-pick, and saving keeps placed players and the rule');
ok(wk.includes('/flights$/') && wk.includes("This round is closed. Reopen it to change the flights.") && wk.includes('Only the host can place players in flights'), 'Worker route: host only, not while closed');
console.log(`flights_model: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
