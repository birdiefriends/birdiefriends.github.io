// A member can't be created twice: Join, the host's "new member" box and add-player all check the roster (inactive members included) first.
// Cases come from real life: players who forgot they were members, and one added by a friend then joining themselves.
import fs from 'fs'; import vm from 'vm';
import { extractFn } from './extract.mjs';
const src = fs.readFileSync(new URL('../portal.html', import.meta.url), 'utf8');
let pass = 0, fail = 0; const ok = (c, m) => { c ? pass++ : fail++; if (!c) console.log('FAIL', m); };
const nicks = src.match(/const BF_NICKS = (\[\[.*?\]\]);/s)[1];
const M = (f, l, cell, extra = {}) => ({ display: f + ' ' + l, firstName: f, lastName: l, nickName: '', cell, active: 'Active', ...extra });
const members = [M('Michael', 'Hefflefinger', '(412) 555-0101'), M('Anthony', 'Jones', '(412) 555-0102', { nickName: 'AJ' }), M('Kadri', 'Demir', '(412) 555-0103', { active: 'InActive' }), M('Ann', 'Lee', '(412) 555-0104'), M('Bill', 'Steirer', '(412) 555-0105')];
const ctx = { console, JSON, String, Array, Math, Number, Object };
vm.createContext(ctx);
vm.runInContext(`const BF_NICKS = ${nicks};\n` + ['bfDupCandidates', 'bfTidyName', 'bfCleanCell', 'bfFindMemberMatch', 'bfAddPlayerPlan'].map(n => extractFn(src, n)).join('\n') + '\nthis.dup = bfDupCandidates; this.plan = bfAddPlayerPlan;', ctx);
const top = (f, l, c) => { const r = ctx.dup(members, f, l, c)[0]; return r ? r.kind + ':' + r.member.display : null; };

ok(top('Mike', 'Hefflefinger', '') === 'similar:Michael Hefflefinger', 'Mike is Michael: ' + top('Mike', 'Hefflefinger', ''));
ok(top('Mike', 'Heffelfinger', '') === 'similar:Michael Hefflefinger', 'Mike with the last name misspelled is still found');
ok(top('AJ', 'Jones', '') === 'similar:Anthony Jones', 'AJ matches the nickname on file');
ok(top('A', 'Jones', '') === 'similar:Anthony Jones', 'a first initial matches');
ok(top('Kadri', 'Demir', '') === 'name:Kadri Demir', 'an INACTIVE member is still found by exact name');
ok(top('Kadri', 'Demirr', '4125550103') === 'cell:Kadri Demir', 'same cell number wins over a misspelled name');
ok(top('Ann', 'Lee', '') === 'name:Ann Lee' && top('ann', 'LEE', '') === 'name:Ann Lee', 'exact name ignores case');
ok(top('Lee', 'Ann', '') === 'similar:Ann Lee', 'swapped first and last');
ok(top('Bill', 'Steirer', '(1) 412-555-0105') === 'cell:Bill Steirer', 'a +1 / formatted cell still matches');
ok(top('William', 'Steirer', '') === 'similar:Bill Steirer', 'Bill is William');
ok(top('Tim', 'Wargo', '4125559999') === null && top('Ann', 'Leeds', '') === null, 'strangers are not flagged (different last name / no match)');
ok(top('Anna', 'Smith', '') === null, 'same first name alone is not enough');
ok(ctx.dup(members, 'Ann', 'Lee', '').length === 1, 'a member is listed once');

// add-player at the course now asks about a near name instead of creating a second profile
const p1 = ctx.plan(members, 'Mike', 'Hefflefinger', '412-555-7777');
ok(p1.action === 'confirm' && p1.kind === 'similar' && p1.member.display === 'Michael Hefflefinger', 'add-player: Mike H. asks "is that Michael?"');
const p2 = ctx.plan(members, 'Mike', 'Hefflefinger', '412-555-7777', null, true);
ok(p2.action === 'create', 'add-player: answering "someone else" lets it create');
ok(ctx.plan(members, 'Ann', 'Lee', '412-555-7777').kind === 'name', 'add-player: exact name still asks');

// Join flow: the dup box opens instead of posting; "That's me" signs in as the existing member and never posts
{
  const posts = [], els = {}, el = id => els[id] || (els[id] = { id, value: '', style: {}, classList: { add() {}, remove() {} }, textContent: '', innerHTML: '' });
  const c2 = { console, JSON, String, Array, Math, Number, Object, URLSearchParams, setTimeout: () => 0, document: { getElementById: el }, memberData: members, selected: null, toasts: [],
    jfGet: async () => { throw new Error('offline'); }, MEMBER_FORM_ID: 'm', JF_API: 'x', JOTFORM_API_KEY: 'k', parseMemberSubmissions: v => v,
    escapeHtmlAttr: v => String(v), showToast: m => c2.toasts.push(m), selectPlayer: n => (c2.selected = n), hideJoinForm: () => {}, activateMemberByName: async n => { c2.activated = n; },
    fetch: async (u, o) => { posts.push(u); return { json: async () => ({ responseCode: 200, content: {} }) }; }, _pendingGuestEvtId: null };
  vm.createContext(c2);
  vm.runInContext(`const BF_NICKS = ${nicks};\n` + ['bfDupCandidates', 'bfFreshMembers', 'joinShowDups', 'joinNotThem', 'joinUseExisting', 'submitJoinBF'].map(n => extractFn(src, n)).join('\n') + '\nlet _joinNotThem = false;\nthis.join = submitJoinBF; this.use = joinUseExisting; this.not = joinNotThem; this.getNot = () => _joinNotThem;', c2);
  el('join-first').value = 'Kadri'; el('join-last').value = 'Demir'; el('join-cell').value = '412-555-8888';
  await c2.join();
  ok(posts.length === 0 && el('join-dup-box').style.display === 'block' && el('join-dup-box').innerHTML.includes("That's me: Kadri Demir"), 'Join: an existing (inactive) member is shown "That\'s me", nothing is created');
  ok(!el('join-dup-box').innerHTML.includes("someone different"), 'Join: an exact-name match has no "I\'m someone different" escape');
  await c2.use('Kadri Demir');
  ok(c2.selected === 'Kadri Demir' && c2.activated === 'Kadri Demir' && posts.length === 0, 'That\'s me signs in as the existing profile and reactivates it');
  // a near match can be dismissed, and then the join goes ahead
  el('join-first').value = 'Mike'; el('join-last').value = 'Hefflefinger'; el('join-cell').value = '412-555-9000';
  await c2.join(); ok(posts.length === 0 && el('join-dup-box').innerHTML.includes('someone different'), 'Join: a near match asks, and offers "someone different"');
  await c2.not(); ok(posts.length === 1 && posts[0].includes('/form/m/submissions'), 'Join: "someone different" then creates the profile');
  // genuinely new
  posts.length = 0; el('join-first').value = 'Zed'; el('join-last').value = 'Quill'; el('join-cell').value = '412-555-9111';
  await c2.join(); ok(posts.length === 1, 'Join: a new person is created without any question');
}
// source pins
ok(src.includes('await bfFreshMembers();\n  const dupC = bfDupCandidates(memberData, first, last, cell);'), 'host new-member box checks name as well as cell, on a fresh roster');
ok(src.includes('async function bfFreshMembers()'), 'the roster is re-read before a join is decided');
console.log(`member_dedup: ${pass} passed, ${fail} failed`); process.exit(fail ? 1 : 0);
