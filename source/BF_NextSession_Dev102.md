# Next session: Dev-102 (written 2026-11-30, end of Dev-101)

## State at the end of Dev-101 ("The 1Man: Live Edit, Podium and hardening for real life", 2026-11-16 to 11-30)
- `main` = see git log (last portal commit v4.114.0); portal **v4.114.0**, `bf_engine.js` **1.69.0**. BFE Worker (`bf_experiences_worker.js`) was changed this session (start-holes route, flights route, schemas) and Brian deployed it 2026-11-30. Main Worker `worker.js` unchanged since the v4.82.0 `if_version` deploy.
- Tests: per-file `node test_*.mjs`; `run_all.mjs` about 4 minutes. **Four known failures only: test_at_course, test_dupe_removal, test_plans_worker, test_rail_drag.** New this session: test_real_start_holes, test_solo_groups, test_flights_model, test_member_dedup.
- The Black Friday 1Man (Gathering 111, Sun 11/29, Blue Shamrock, 24 players, Scramble teams of 1, Skins + Turkeys, CTP, MiserBall, Podium with Overall + Green Flight + Combo+) was played, closed and paid. **It was the last BF gaming event of the 2026 season.**
- Read `BF_Punchlist_D1_Migration.md` first. It is the list of known gaps and the D1 design notes Brian chose to fix at the Jotform to D1 switch.

## Dev-102 main item: start the Jotform to D1 migration (membership first)
Brian: Jotform is being retired over the winter. Membership is the part with real damage (duplicate profiles, the inactivity sweep, name-keyed history). Suggested order, design with Brian before building:
1. Decide the `members` model (stable `member_id`, name + cell only, unique normalized cell and name, `joined_at`, status derived on the server, `push_subscription_id`). Name every table that stores a player name today and how it will point at the id (list in the punchlist, section A).
2. Build the **duplicate finder** (read-only report of likely duplicate pairs from the Jotform roster, reusing `bfDupCandidates`) so the import starts clean. Needs a Jotform export or Brian to allowlist the Jotform API host; **do not try to read Jotform from the sandbox, it is blocked (only the two Workers are allowlisted).**
3. Merge tool (re-point all name-keyed rows), then import, then switch Join / picker / add-player to D1.
4. Replace the client-run inactivity sweep with a server rule (grace from join date, scorecards count, never demote anyone with a Yes/Sub or scorecard in 60 days, no Guest or failed-load runs).

## Other candidates
1. Flights follow-ups (punchlist B): handicap strokes follow the tee played or assigned (decision needed); tee in the group banner and the start-hole screen; Close/Publish guards; Live Edit add-player asks flight and tee; more rule types.
2. Whether to rewrite the 1Man's saved config so Combo+ = Combo and Gold (changes a paid game's setup, needs Brian's approval).
3. Phone-verify flights and Assign flights on the next real event (Brian will run a test example later; sandbox-tested only).
4. Leftovers: My History "Where each group started" shows the plan, not real starts; "back to each player" wording for no-winner games; store the start hole on the scorecard.
5. Dev-101 leftovers: player-side items dropped on purpose (no "Host is adjusting groups" banner, no shared-hole warning). Do not rebuild.
6. Earlier candidates still standing: Plans beyond Gatherings, progressive Gatherings-first paint, registration change log, net scramble ranking, KV budget watch (BL-20).

## Brian's steps still open at Dev-101 close
- Clean up duplicate profiles in Jotform by hand (Kadri, AJ, Mike Hefflefinger, others). Tip given: keep the profile with the push ID and the history; marking one InActive is safer than deleting; history is keyed by the name spelling. Offer to check which spelling holds the history (read-only via the two Workers).
- Confirm the 11 players missing from the picker are under "Show inactive players" (see punchlist evidence).
- Later: run a flights test event.

## Standing instructions
- Auto-merge and push to `main` without asking (Brian, 2026-11-13) unless he says not to. Still design first with Brian for anything non-trivial; investigate-only requests mean change nothing.
- Worker changes are delivered as the Worker file (`SendUserFile`); he deploys it, Worker first, then reload the portal. Always deliver the file itself.
- Commit trailers: `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>` and `Claude-Session: <session url>`.
- Every portal change: bump `source/portal_version.txt`, mirror `portal.html` and `portal_version.txt` to `docs/`. Engine change: bump ENGINE_VERSION and the `?v=` query in every html file and the test pins; run `node tests/sync_worker_schemas.mjs` (also carries engine validate/clean into the Worker).
- **Run the full suite before pushing** (`run_all.mjs`; expect only the four known failures). Harnesses extract functions by name: new functions/consts must be added to each harness's FN list and ctx stubs.
- Read-only live data is available through the two allowlisted Workers (`birdiefriends-push` and `bf-experiences`, GET routes listed in the Dev-101 notes and punchlist). Never POST to them to test.
- Minimal words in player-facing UI; plainspoken, cause-and-effect explanations; never state a rule Brian did not give; winnings are always framed as earnings. Brian's player identity is "Brian Hager". Keep personal data to Name and Cell.
