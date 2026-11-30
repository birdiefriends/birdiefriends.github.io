# BirdieFriends test suites (`source/tests/`)

Started in Dev-87. These test the **real functions inside `source/portal.html`**: `extract.mjs`
parses the page's inline scripts with acorn and pulls named function declarations out by name,
so every test runs against the shipped source, not a copy.

**Run:** `cd source/tests && npm install && node run_all.mjs` (Node 18+).
`test_rail_drag.mjs` drives a real Chromium through Playwright. Set `BF_CHROMIUM` to a
Chromium binary if it isn't at `/opt/pw-browsers/chromium`, or it's reported as skipped.

| File | Covers |
|---|---|
| `syntax_check.mjs` | Every inline `<script>` in portal.html parses |
| `test_gathering_payout.mjs` | `computeGatheringGamesPayout`: Skins (gross, outright, ≥2 scores), CTP (unclaimed → Skins), BirdieBall (kept / held longest / give-back), round-down, conservation |
| `test_gathering_close_ui.mjs` | Close & Calculate sheet, save payload, host gate, My History results + Reopen, aged-out Gatherings |
| `test_birdie_payouts.mjs` | Birdie Payouts add-on: birdie-or-better count vs par, flat $ from the pot before Skins, cap, 9-hole back nine, no-par-data, conservation fuzz, old snapshots unchanged, Host Panel form/save payload, results + event-card details, Worker wiring |
| `test_game_registry.mjs` | Dev-93 conformance loop over every registered game: required members, config schema, fixtures reproduce exact payouts, validator, generic pot-fit guard wording, 400-round conservation fuzz |
| `test_worker_game_configs.mjs` | Dev-93 R3: BFE Worker validates/stores game configs through the schemas generated from bf_engine.js; legacy column shapes unchanged; generic `game_configs`; works before the migration; fails if the generated block is stale (`node sync_worker_schemas.mjs` regenerates it) |
| `test_fourball_form.mjs` | Dev-93 Fourball step 3: Games-form section (pair editor, Gross/Net + Own/Off-the-low, ✨ Suggest pairs, pot preview, over-commit, save payload incl. `game_configs.fourball`) and `recommendPairs` unit tests |
| `test_scramble_odd_teams.mjs` | Dev-101: scramble scores solo and 3-some teams; pot counts players in; team prize splits among the players on the team; handicap at the team's own size |
| `test_live_edit_engine.mjs` | Dev-101: BFLiveEdit as-played copy, orphan choices (no default), no-show vs left early, errors vs warnings, Planned/Playing line |
| `test_asplayed_readers.mjs` | Dev-101: Close, live boards and payouts read the as-played teams and Out players from the published Groups document |
| `test_live_edit_save.mjs` | Dev-101: one version-checked publish; stale editor refused; no-show registrations set to No |
| `test_live_edit_ui.mjs` | Dev-101: the Fix groups sheet (Not here / Move / Start hole, preview line, Apply) |
| `test_noshow_guards.mjs` | Dev-101: players marked out cannot be scored; a no-show registration is set to No with retries and a pending list |
| `test_host_card_primary.mjs` | Dev-101: host card has one dark primary button by state (live: Fix teams) and a More fold while live |
| `test_live_edit_card_button.mjs` | Dev-101: the host Fix teams icon on the event card (host/commissioner, not past/closed/canceled) |
| `test_host_set_teams.mjs` | v4.109.0: registrations are the only source of Scramble teams; an old host-built list (teams_by host) is ignored on the card, panel, Close |
| `test_effective_start.mjs` | Dev-101: Turkeys + MiserBall survivor use the start hole the scores show, plan only as fallback |
| `test_podium.mjs` | Individual Low Score prizes: overall + flights (by tee or name), several places, ties share, scale-to-pot, validation |
| `test_prize_board.mjs` | Prizes live board: Overall + each flight from partial cards, prize each place pays today, chips / You line / sort on the leaderboard sheet |
| `test_tiebreak_worker.mjs` | Worker POST /bfe/gathering-games/:id/tiebreak: host only, merges per scope, clears, refuses closed rounds |
| `test_team_of_one.mjs` | 1-man scramble: teams follow the current Yes players (dropouts off, new players on, empty list works), as-played wins |
| `test_flights_model.mjs` | Flights as rule + roster: tee box, AGE (ages typed by the host, never stored) or hand-picked; a player placed by name beats a tee match; the 1Man "Combo+" mismatch and its repair; Assign flights saves by name |
| `test_member_dedup.mjs` | No second profile: Join, the host's new-member box and add-player check the roster (inactive included) for same cell, same name, nickname, Mike/Michael, typos, swapped names; "That's me" signs in instead of creating |
| `test_real_start_holes.mjs` | A shotgun that started off-plan (frost delay): real start holes reach the Turkey run (wraps 18 to 1, 6 in a row = 2 Turkeys) and the MiserBall list orders by holes played; Close, Live panel and Worker wiring |
| `test_podium_form.mjs` | The Games prize editor: flights by tee, places, $ or % of pot, pot check, removing a flight |
| `test_rail_cancel.mjs` | Dev-93: At-the-course rail off switch sticks past tee time; cancelled events never launch the rail or the Live Panel (test rounds excepted) |
| `test_fourball_live.mjs` | Dev-93: Fourball live board (partial cards, to-par ranking, net, agrees with the Close winner) and the Live Panel section |
| `test_fourball_segments.mjs` | Dev-93: Fourball pot variants: segments, strokes vs holes won, foursome vs field, pushes, match view |
| `test_live_scoring.mjs` | Dev-93: live scoring (Score mode): foursome groups, initials, merge, save per tap, offline retry, BF Series untouched |
| `test_live_panel_sections.mjs` | Dev-93: Live Panel sections follow the round's games; a non-gamed round (BF Series) keeps the classic panel |
| `test_score_mode.mjs` | `evtScoreMode`: any gamed Gathering captures strokes |
| `test_ctp_d1.mjs` | Gathering CTP on D1 (load/submit/undo) vs Series on Jotform |
| `test_at_course.mjs` | At-the-course rail: location gate, beta gate, test mode (expiry, tap-off), auto-tuck with Live Panel |
| `test_rail_drag.mjs` | Rail drag/snap/persist in real Chromium |
| `test_venue_admin.mjs` | Shared tee summary: admin stored tees + player venue viewer |
| `test_venue_dialog.mjs` | v4.24.0 Venue Manager: course list (search, Needs setup), one dialog per course, tee / hole-handicap editor (duplicate-handicap check, manual save payload, add by hand) |
| `test_tee_par.mjs` | v4.25.0 par from the tee: default-tee pick, tee-first `csResolvePars`, Vs Par fill rules, ⭐ save keeps catalog, Par editor modes, Birdie Payouts `pars_by_player` (engine, schema, form) |
| `test_gc_search.mjs` | GC-API search status persistence, name-variant retry, 429 quota message |
| `test_side_games.mjs` | v4.26.0 Match Play + Alternate Shot: `matchSegmentResult` (early 3&2, halved, live), pots, play-on, $0, off-the-low vs full, A-S one score per pair, live mirroring, results tabs |
| `test_hilo.mjs` | v4.28.0 Hi-Lo: 2 points a hole (low + high), ties give nobody the point, push on level, periods, net off the low, match view / headline, form blank/load, wizard steps |
| `test_roll.mjs` | v4.29.0 dice roll engine: fits the crew, equal odds over formats and 0-3 side games, Net only with handicaps, CTP / Birdie Payouts need par data, amounts balance, every roll validates; v4.30.0 `rollDraw` (every player once, lopsided flag at 6 / 5 strokes, no handicaps never flagged) |
| `test_roll_form.mjs` | v4.29.0 dice roll on the real Games form: 40 rolls fill the form, tick/untick a side game, land on Review and save (Net and `--gross`); v4.30.1 pre-roll handicap ask; v4.31.1 a Net roll saves a handicap for every player and its payload yields stroke dots; v4.31.3 a new handicap row defaults to the course tee |
| `test_side_results.mjs` | v4.26.5 A-S / Match Play results: story (lead changes, biggest lead), hero card text (3&2, strokes, $0 buys, halved), hole strip, no individual ranking for one-ball rounds |
| `test_game_traits.mjs` | v4.27.0 registry traits are consistent; live/results/strokes screens never hard-code Alternate Shot / Match Play; multi-side-game chooser; engine match story |

`moselem_tees.json` is a snapshot of Moselem's four real tees (2026-09-24), used as fixture data.

**When a test starts failing after a portal change:** check whether the behavior changed on
purpose (then update the test and say so in the session log) or by accident (then fix the code).
| `test_solo_groups.mjs` | v4.109.1: unpublished Groups: solos go three to a group in the Live panel |
| `test_1man_scenarios.mjs` | 1Man remodel: 25 solos, Prizes (Overall + flights), CTP, MiserBall, Skins+Turkey; 300-field fuzz: money always balances, no crash, no-shows, ties, wrap Turkey, missing tees |
