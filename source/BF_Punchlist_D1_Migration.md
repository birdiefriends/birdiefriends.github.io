# Punchlist: known gaps to fix as we move off Jotform to D1

Written 2026-11-30 (after the Black Friday 1Man, gathering #111). Decision (Brian): do not patch these against Jotform; fix them properly when membership moves to D1. Items marked NOW are already shipped and listed so nobody redoes them.

## A. Membership and identity (the big one)

**Symptom:** players appear twice in Jotform; players who just played the 1Man are missing from the picker.

**Root causes found (code, 2026-11-30):**
1. Join never checked the roster. Host "new member" box checked cell only. Add-player at the course matched exact name or cell only. **NOW: v4.114.0** adds `bfDupCandidates` (same cell, same name, nickname, Mike/Michael style variants, typos, swapped names; inactive members included) to Join, host new-member and add-player; Join offers "That's me" instead of creating a second profile. Client-side only: two joins at the same instant can still slip through.
2. The picker lists only members whose Active field is not `InActive`, so inactive members are hidden behind a collapsed row. A returning player cannot find their own name and taps Join.
3. The daily inactivity sweep (`runInactivityCheck`, 60 days) runs in whichever browser opens first each day, unguarded:
   - runs for Guests (no Gatherings loaded, so Gathering-only players look idle);
   - runs after a failed or timed-out Gatherings load (empty list);
   - a device whose day/time filters hide an open Gathering drops it, so its registrations can't be matched to an event;
   - never uses the join date, so a member added with no registration is InActive after the next sweep;
   - ignores scorecards and played rounds; only Yes/Sub registrations count;
   - reads only the newest 1,000 registrations and 500 members.
4. Reactivation is best-effort and silent: `restoreActiveIfNeeded` / `activateMemberByName` log to the console on failure and never retry. Self-registering does not guarantee Active.
5. Everything is keyed by the name string, not an ID: scorecards, registrations, plans, CTP, BirdieBall answers, start holes, round groups, flights, group sets, crews, host_id. Deleting or renaming a profile strands history under the old spelling. The push subscription ID lives on the Jotform member record.

**Evidence:** 11 of the 24 players who scored in the 1Man were missing from the Active picker (Tim Wargo, Ron Kurtz, Michael Hefflefinger, Kevin Brey, Gerald Kresge, Cooper Kresge, Mike Robertson, AJ Isidoro, Kadri Gashi, Dave Hrabal, Jon Hernandez). Several had registered themselves. Not yet confirmed whether the sweep demoted them or the restore never ran (Jotform keeps no flag history).

**D1 design to carry out:**
- `members` table with a stable `member_id`; every other table references the id, not the name. Display name is editable without orphaning history.
- Unique constraints on normalized cell and on normalized first+last; reuse `bfDupCandidates` as the "That's me" step server-side.
- Status derived on the server, once, from authoritative data (registrations + scorecards + results), with a grace period from `joined_at`. Never demote anyone with a Yes/Sub or a scorecard in the last 60 days. No client-run sweep. Guests never trigger writes.
- Activation writes retry and surface failure; hosts adding a player always activate.
- Picker: show inactive members with a clear "(inactive, tap to restore)" label or search all members by default.
- Merge tool: combine two member records and re-point all name-keyed rows (scorecards, registrations, plans, CTP, answers, start holes, flights, groups, crews, push id).
- Migration: build the duplicate finder first (needs Jotform API host allowlisted, or an export) so the import starts clean. Brian is cleaning known duplicates by hand in Jotform before then (Kadri, AJ, Mike Hefflefinger and others).
- Keep personal data to Name and Cell (decision). Do not add birthdates.

## B. Flights, tees and handicaps (follow-ups to v4.113.0)

NOW: v4.113.0 shipped flights as a rule + roster (tee box, age, hand-pick), a host Assign flights sheet, placements saved on the server (`POST /bfe/gathering-games/:id/flights`), local placements migrated once. Ages are typed by the host and never stored.

Open:
1. Handicap strokes: should they follow the tee actually played or the tee assigned? Decision needed.
2. Show each player's tee prominently in their group banner and on "Which hole are you starting on?" (one player played the wrong tee in the 1Man).
3. Close/Publish guards: everyone has a flight or is explicitly in none; flag a flight with only one player.
4. Live Edit "add player" should ask for flight and tee.
5. More flight rule types beyond tee and age (handicap range, gender, etc.), added to the same `rule` model.
6. Whether to rewrite the 1Man's saved config so Combo+ means Combo and Gold. Changes a saved, already paid game setup: only with Brian's approval.

## C. Shotgun starts and as-played data (shipped, residue)

NOW: real start holes saved on the server (`/bfe/start-holes`), used by Turkeys, MiserBall order, CTP coin-marker reminders and Close; Close forces a fresh Groups read; fix dialogs auto-save; Turkeys count one per full run of `streak` (6 in a row = 2).

Open:
- "Where each group started" in My History still shows the Groups plan, not the real starts.
- Wording for no-winner games still says "back to each player"; switch to earnings framing.
- Scorecards are upserted per (event, player) with no history, so a start hole cannot be inferred from a finished card. Consider storing the start hole on the scorecard.

## D. Housekeeping

- Notes for v4.109.1 to v4.114.0 are not yet written into `BF_NextSession_Dev101.md`.
- Groups publish lacks `if_version` protection (low priority).
- Four tests fail at baseline and are known: test_at_course, test_dupe_removal, test_plans_worker, test_rail_drag.
