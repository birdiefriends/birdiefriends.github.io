// The real 2026 Black Friday 1Man: the frost delay moved shotgun groups from holes 1-8 to the back nine (10-17). The groups' real start holes
// must reach the engine: a Turkey run that wraps 18 -> 1, and the MiserBall list ordered by holes PLAYED, not by hole number.
import fs from 'fs';
import { loadEngine } from './extract.mjs';
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; if (!c) console.log('FAIL', m); };
const E = loadEngine();
const PARS = [4, 4, 3, 5, 4, 4, 3, 4, 5, 4, 4, 3, 5, 4, 4, 3, 4, 5];
const NAMES = ['Jordan K', 'Ann', 'Bob', 'Cy'];
const card = (p, f) => ({ player: p, input_type: 'strokes', hole_count: 18, holes: Array.from({ length: 18 }, (_, i) => f(i)) });
// Jordan starts on 10 and birdies 6 in a row: 16, 17, 18, 1, 2, 3 (that run only exists in play order). Everyone else pars out.
const birdie = new Set([16, 17, 18, 1, 2, 3]);
const cards = [card('Jordan K', i => PARS[i] - (birdie.has(i + 1) ? 1 : 0)), ...['Ann', 'Bob', 'Cy'].map(n => card(n, i => PARS[i]))];
const row = { games: ['skins', 'turkeys', 'birdieball'], dollar_per_player: 20, birdieball_config: { dollar_per_player: 1 },
  game_configs: { turkeys: { as_skin: true, dollar_per_player: 0, streak: 3, pars: PARS, prize: 'Turkey dinner' } } };
const run = sh => E.computeGatheringGamesPayout(JSON.parse(JSON.stringify(row)), cards, {}, [], sh ? { startHoles: sh } : undefined);
const turk = r => (r.turkeys && (r.turkeys.won || r.turkeys.winners || r.turkeys.runs || [])).length;
const planned = run({ 'jordan k': 1, ann: 2, bob: 3, cy: 4 }), real = run({ 'jordan k': 10, ann: 11, bob: 12, cy: 13 });
console.log('  turkeys with the plan:', JSON.stringify(planned.turkeys).slice(0, 160));
console.log('  turkeys with real starts:', JSON.stringify(real.turkeys).slice(0, 160));
ok(real.turkeys.count === 2, 'six birdies in a row pay two Turkeys, got ' + real.turkeys.count);
// a run that ONLY exists when the group starts on 10: 17, 18, 1 (wraps). With the plan (start 1) it is invisible.
{ const b3 = new Set([17, 18, 1]); const c3 = [card('Jordan K', i => PARS[i] - (b3.has(i + 1) ? 1 : 0)), ...['Ann', 'Bob', 'Cy'].map(n => card(n, i => PARS[i]))];
  const r3 = sh => E.computeGatheringGamesPayout(JSON.parse(JSON.stringify(row)), c3, {}, [], sh ? { startHoles: sh } : undefined);
  ok(r3({ 'jordan k': 1 }).turkeys.count === 0 && r3({ 'jordan k': 10 }).turkeys.count === 1, 'a wrapping run is a Turkey only when the real start hole (10) is known'); }

// Jordan Knappenberger's real card (Black Friday 1Man, started on #17). Birdie-or-better on 1,4,7,11,14,15,16,17,18. In play order from #17 the
// round reads 17,18,1 ... 14,15,16: two separate Turkeys. Counting 1..18 linearly sees 14-18 as ONE run of five (one Turkey) and misses the wrap.
{ const sc = [3, 4, 3, 3, 5, 5, 4, 3, 4, 3, 4, 4, 5, 3, 2, 3, 3, 2], bi = new Set([1, 4, 7, 11, 14, 15, 16, 17, 18]);
  const jp = sc.map((v, i) => (bi.has(i + 1) ? v + 1 : v));
  const jc = [card('Jordan K', i => sc[i]), ...['Ann', 'Bob', 'Cy'].map(n => card(n, i => jp[i]))];
  const rowJ = { games: ['skins', 'turkeys'], dollar_per_player: 20, game_configs: { turkeys: { as_skin: true, dollar_per_player: 0, streak: 3, pars: jp } } };
  const rj = sh => E.computeGatheringGamesPayout(JSON.parse(JSON.stringify(rowJ)), jc, {}, [], sh ? { startHoles: { 'jordan k': sh } } : undefined);
  const real17 = rj(17), lin = rj(1);
  const runs = r => r.turkeys.turkeys.filter(t => t.player === 'Jordan K').map(t => t.holes.join('-'));
  ok(real17.turkeys.count === 2 && runs(real17).join(' | ') === '17-18-1 | 14-15-16', 'started on 17: two Turkeys, 17-18-1 and 14-15-16 (' + runs(real17).join(' | ') + ')');
  ok(lin.turkeys.count === 1, 'counted linearly from #1 it is only ONE Turkey (14-18 is one run, the wrap is missed): ' + runs(lin).join(' | '));
  // the end of the round does not join the start: 16 is his LAST hole and 17 his first, so a run cannot span them
  ok(!runs(real17).some(r => r.split('-').length > 3), 'a run never spans the end of the round into the first hole');
  // started on 14 instead: 14,15,16,17,18,1 is one unbroken run of six = two Turkeys (14-15-16, 17-18-1)
  ok(rj(14).turkeys.count === 2, 'started on 14 the same birdies are one run of six: two Turkeys, got ' + rj(14).turkeys.count);
  // started on 15: 15,16,17,18,1 is a run of five (one Turkey), and 14 is the LAST hole, alone
  ok(rj(15).turkeys.count === 1, 'started on 15: a run of five (one Turkey) and 14 alone, got ' + rj(15).turkeys.count);
}

// MiserBall list: ordered by holes played. Ann started on 10 and lost on 17 (8th hole); Bob started on 1 and lost on 12 (12th hole): Bob lasted longer.
const bb = [{ player_name: 'Ann', kept: false, lost_hole: 17, lost_stroke: 1 }, { player_name: 'Bob', kept: false, lost_hole: 12, lost_stroke: 1 }, { player_name: 'Cy', kept: false, lost_hole: 5, lost_stroke: 1 }, { player_name: 'Jordan K', kept: false, lost_hole: 9, lost_stroke: 1 }];
const rb = E.computeGatheringGamesPayout(JSON.parse(JSON.stringify(row)), cards, {}, bb, { startHoles: { ann: 10, bob: 1, cy: 1, 'jordan k': 10 } });
const bp = Object.fromEntries(rb.birdieball.players.map(p => [p.player, p.played]));
ok(bp.Ann === 8 && bp.Bob === 12 && bp.Cy === 5 && bp['Jordan K'] === 18, 'each lost ball carries the holes PLAYED: ' + JSON.stringify(bp));
ok(rb.birdieball.mode === 'longest' && rb.birdieball.winners.join() === 'Jordan K', 'longest survivor is the one who played the most holes, not the highest hole number: ' + rb.birdieball.winners);

const src = fs.readFileSync(new URL('../portal.html', import.meta.url), 'utf8'), wk = fs.readFileSync(new URL('../bf_experiences_worker.js', import.meta.url), 'utf8');
ok(src.includes("skPostStart(g, h)") && src.includes('/bfe/start-holes'), '"Change start" posts the real start hole to the server');
ok(src.includes('skServerStart(gp.reduce') && src.includes('const sv = skServerStart(g.players)'), 'the Live panel (and so the coin-marker duty) follows the real start holes');
ok(src.includes('real) Object.keys(real).forEach') && src.includes('await loadServerStarts(gamesScoreKeyForGid(gatheringId));'), 'Close loads the real start holes and they beat the plan');
ok(src.includes('async function gcSetStart(gatheringId, gi, sel)') && src.includes('Where each group started') && src.includes('${startFixHtml}') && src.includes('onchange="gcSetStart(${gatheringId}, ${gi}, this)"') && !src.includes('onclick="gcSetStart('), 'the Close sheet shows where each group started; picking a hole saves at once');
ok(src.includes('p.played != null ? p.played : p.hole') && src.includes('t.played != null ? t.played : t.hole'), 'MiserBall lists order by holes played');
ok(wk.includes("url.pathname === '/bfe/start-holes'") && wk.includes('CREATE TABLE IF NOT EXISTS bfe_start_holes'), 'Worker route exists and creates its own table');
ok(src.includes('(${bbOrd(p.played)} hole played)') && src.includes('(${bbOrd(t.played)} hole played)'), 'MiserBall rows show the place in the round: Lost it on #7 (9th hole played)');
ok(src.includes('async function ensureGroupSet(gid, force)') && src.includes('await ensureGroupSet(gatheringId, true);'), 'Close reads the Groups fresh from the server, so a Fix made after the page loaded (start holes, tees) is not ignored');
{ // behaviour: picking a start hole / a CTP winner saves at once (no Set button) and asks for a recalculation
  const { extractFn } = await import('./extract.mjs'); const vm = await import('vm');
  const posts = [], marks = {}, recalcs = [];
  const els = {}; const el = id => els[id] || (els[id] = { id, value: '', style: {}, textContent: '' });
  const ctx = { console, JSON, Number, String, Math, parseFloat, Object, Set, _groupSets: { 7: { published: { mode: 'shotgun', groups: [{ members: ['Evan L', 'Jordan K', 'Ann'], start_hole: 8 }] } } }, _srvStarts: {}, _ctpData: { 18: { player: 'Bill S', dist: 12 } },
    _gcCtpKey: new Map([[7, 'gathering:7']]), BFE_API: 'https://bfe', SCORECARD_API: 'https://bfe', document: { getElementById: el }, showToast: () => {}, gamesScoreKeyForGid: g => 'gathering:' + g,
    fetch: async (u, o) => { posts.push([u, JSON.parse(o.body)]); return { json: async () => ({ ok: true }) }; }, gcRecalcSoon: g => recalcs.push(g) };
  vm.createContext(ctx);
  vm.runInContext(['gcFixMark', 'gcSetStart', 'gcSetCtp'].map(n => extractFn(src, n)).join('\n') + '\nthis.ss = gcSetStart; this.sc = gcSetCtp;', ctx);
  await ctx.ss(7, 0, { value: '17' });
  ok(posts.length === 1 && posts[0][0] === 'https://bfe/bfe/start-holes' && posts[0][1].hole === 17 && posts[0][1].players.join() === 'Evan L,Jordan K,Ann', 'picking #17 for the group saves for all three players: ' + JSON.stringify(posts[0]));
  ok(ctx._srvStarts['gathering:7']['evan l'] === 17 && recalcs.length === 1, 'this page uses it at once and one recalculation is scheduled');
  el('gc-ctp-who-18').value = 'Tim Wargo'; el('gc-ctp-dist-18').value = '';
  await ctx.sc(7, 18);
  ok(posts.length === 2 && posts[1][0] === 'https://bfe/cttp' && posts[1][1].player === 'Tim Wargo' && posts[1][1].hole === 18, 'picking Tim Wargo for #18 saves at once: ' + JSON.stringify(posts[1]));
  el('gc-ctp-who-18').value = 'Bill S'; el('gc-ctp-dist-18').value = '12';
  await ctx.sc(7, 18);
  ok(posts.length === 2, 'no change (same leader, same distance) posts nothing');
}
console.log(`real_start_holes: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
