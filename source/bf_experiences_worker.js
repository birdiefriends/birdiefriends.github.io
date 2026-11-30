// ══════════════════════════════════════════════════════════════════════════
// BF Experiences Worker — separate from the main worker.js on purpose
// ══════════════════════════════════════════════════════════════════════════
// The main worker.js is what BFSeries' Live Panel, registration, and
// Gatherings depend on every week, and it's a single-script, no-partial-
// deploy artifact (paste into Cloudflare, Save and Deploy — any mistake
// anywhere takes down every route at once). Same reasoning that keeps GS
// frozen for the rest of 2026 applies here: this new system deploys
// repeatedly all season (Wally Cup now, then BFCup/Turkey 2Man/BlackFriday),
// and none of that churn should ever be able to touch the file BFSeries
// depends on. This Worker owns all of it instead — its own script, its own
// deploy, zero shared blast radius with the main worker.
//
// Binds the SAME D1 database as the main worker (add this Worker as a
// second binding to that database in the Cloudflare dashboard) — no reason
// to split the data, only the deploy artifact.
//
// REVISED: originally planned to reuse the main worker's existing
// `scorecards` table as-is (it's already generic/format-agnostic — no
// technical reason it couldn't work). Reconsidered: "the new system never
// writes to a table the main worker owns" is a stronger, cleaner isolation
// guarantee than "this table happens to be safe to share" — same reasoning
// that already justified the separate Worker itself, just carried one level
// deeper. So this Worker owns its OWN scorecards table too, not just CttP.
//
// Consequence, noted rather than hidden: portal.html's My History feature
// reads scores from the main worker's /scorecards only today — once new-
// system events write here instead, My History needs to fetch from BOTH
// workers and merge, or a player's Wally Cup rounds won't show up in their
// own history. A real integration point for later, not a blocker now.
//
// All tables prefixed `bfe_` (BF Experiences) — deliberately NOT `wc_`,
// since these are meant to serve BFCup/Turkey 2Man/BlackFriday too, not
// just Wally Cup. Manual step before these routes work — run once in the
// D1 Console:
//   CREATE TABLE bfe_scorecards (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_name TEXT NOT NULL,
//     player TEXT NOT NULL,
//     holes TEXT NOT NULL,
//     marks TEXT,
//     tee_box TEXT,
//     front9 REAL, back9 REAL, total REAL,
//     hole_count INTEGER DEFAULT 18,
//     hole_half TEXT,
//     venue TEXT,
//     wb_status TEXT,      -- 'kept' | 'lost' | null (not yet reported)
//     wb_hole INTEGER,     -- only set when wb_status = 'lost'
//     wb_stroke INTEGER,   -- only set when wb_status = 'lost'
//     captured_at TEXT NOT NULL DEFAULT (datetime('now')),
//     UNIQUE(event_name, player)
//   );
//   CREATE TABLE bfe_cttp_entries (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_name TEXT NOT NULL,
//     hole INTEGER NOT NULL,
//     player TEXT NOT NULL,
//     dist REAL,
//     captured_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   CREATE TABLE bfe_event_config (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_name TEXT NOT NULL UNIQUE,
//     config TEXT NOT NULL,        -- full JSON: roster + rounds + venues +
//                                   -- payout, exactly what buildWallyCupEventConfig
//                                   -- (bf_setup.js) produces, plus a top-level
//                                   -- `status` a Host can flip ('draft'|'live'|'closed')
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//
// Added for the Setup screen's registration/venue/HCP overhaul:
//
//   CREATE TABLE bfe_venue_tee_catalog (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     venue_id INTEGER NOT NULL UNIQUE,   -- matches an id from the shared
//                                          -- `venues` table (main worker's
//                                          -- GET /venues) — NOT owned or
//                                          -- written by this Worker; this
//                                          -- table just attaches tee/slope
//                                          -- data to an existing venue by id
//     venue_name TEXT,                    -- denormalized copy, display/debug only
//     tee_catalog TEXT NOT NULL,          -- JSON: {mode:'same', tee:{name,slope}}
//                                          -- or {mode:'by_hcp_tier', tiers:[...]}
//                                          -- "last-known-good, adjustable default"
//                                          -- (spec §4a) — a saved event snapshots
//                                          -- its OWN resolved copy, this is just
//                                          -- the prefill Setup offers next time
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//
// Added for the Dev-86 multi-tee venue redesign (BF_BFE_NextGen_Spec.md §1 —
// GC-API-first, D1 as cache + fallback, non-destructive-override pattern).
// bfe_venue_tee_catalog (above) stays as-is — it's the lightweight "which
// tee does a player get" POLICY (same-for-all vs by-HCP-tier). This table is
// the actual per-tee DATA that policy and event config point at: real
// per-hole par/yardage/handicap for every tee a venue has in play (Green,
// Gold, Green/Gold Combo, etc.), not one flat par line per venue.
//
//   CREATE TABLE bfe_venue_tees (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     venue_id INTEGER NOT NULL,          -- matches an id from the shared
//                                          -- `venues` table (main worker) —
//                                          -- same cross-Worker-reference
//                                          -- pattern as bfe_venue_tee_catalog
//     venue_name TEXT,                    -- denormalized, display/debug only
//     tee_name TEXT NOT NULL,             -- e.g. "Green", "Green/Gold Combo"
//     gender TEXT,                        -- 'male' | 'female' | null
//     course_rating REAL,
//     slope_rating REAL,
//     total_yards INTEGER,
//     par_total INTEGER,
//     holes TEXT NOT NULL,                -- JSON array, 18x {par, yardage, handicap}
//                                          -- handicap = stroke-index rank (1-18)
//     gc_api_course_id TEXT,              -- GC-API course id this came from, if any
//     source TEXT NOT NULL DEFAULT 'gc_api', -- 'gc_api' | 'manual'
//     locked INTEGER NOT NULL DEFAULT 0,  -- 1 once a human has hand-edited this
//                                          -- tee (via manual entry, or editing a
//                                          -- gc_api-sourced row) — a later GC-API
//                                          -- refresh must NOT silently overwrite
//                                          -- a locked row (spec's override-
//                                          -- protection pattern); caller must
//                                          -- pass force:true to replace it anyway
//     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
//     UNIQUE(venue_id, tee_name, gender)
//   );
//
// Dev-86 addition — Phase 1 lightweight side games (Skins/CTP/BirdieBall),
// deliberately kept OUT of the bfe_events/bfe_event_rounds/bfe_round_results
// "assembly layer" above — that whole graph exists to serve the Wally Cup
// quota engine (HCP, tee policy, chained-round scoring) and a simple weekly
// side game needs none of it. This table is the entire "assembly" a side
// game needs: one row per Gathering that has gaming turned on. Skins/CTP
// payouts are computed from data that ALREADY exists (scorecards via
// GATHERINGS_API, CTP submissions via the existing CTP_FORM_ID Jotform form)
// — nothing new to capture there. BirdieBall is the one new capture, stored
// separately below since it's per-player, not per-gathering.
//
// Configured by whoever hosts the Gathering (Host Panel, "🎮 Games" on their
// own gathering card) — NOT commissioner-gated. Brian's own framing: "the
// point of these things [is] players get together and decide to have a
// thing... whoever generates the gathering is responsible for the gaming
// config." host_id is trusted from the client the same way every other
// non-commissioner action in this app trusts currentPlayer — no PIN, no
// server-side ownership re-check against the real gatherings table (that
// would mean this Worker reading another Worker's D1, out of scope here).
//
//   CREATE TABLE bfe_gathering_games (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     gathering_id INTEGER NOT NULL UNIQUE, -- references the shared
//                                             -- `gatherings` table's id
//                                             -- (birdiefriends-push Worker) —
//                                             -- cross-Worker reference, same
//                                             -- pattern already used for
//                                             -- venue_id above
//     gathering_name TEXT,                   -- denormalized, display/debug only
//     host_id TEXT NOT NULL,                 -- the hosting player's display
//                                             -- name — same identity space as
//                                             -- gatherings.host_id
//     games TEXT NOT NULL,                   -- JSON array, subset of
//                                             -- ['skins','cttp','birdieball',
//                                             --  'birdiepay']
//     dollar_per_player REAL NOT NULL,       -- total pot = this x players
//                                             -- with a scorecard in at Close
//                                             -- (Dev-87 — was "confirmed Yes"
//                                             -- in the Host Panel preview,
//                                             -- which is still just a preview)
//     allocations TEXT NOT NULL,             -- DEPRECATED as of Dev-86 round
//                                             -- 3 — left in the schema (still
//                                             -- written as '{}') but no
//                                             -- longer read by payout calc.
//                                             -- Superseded by the carve-out
//                                             -- model below: Brian, round 3:
//                                             -- "BirdieBall should also be a
//                                             -- $/player payout, the balance
//                                             -- going to Skins." With BOTH
//                                             -- CTP and BirdieBall now fixed-
//                                             -- $ carve-outs (see
//                                             -- cttp_config/birdieball_config
//                                             -- below), there's nothing left
//                                             -- for a %-split to do — Skins
//                                             -- simply takes whatever's left
//                                             -- of the pot after those two
//                                             -- carve-outs, with no host
//                                             -- input needed at all.
//     cttp_config TEXT,                      -- JSON, only when 'cttp' is in
//                                             -- games: {dollar_per_hole,
//                                             -- hole_mode: 'all_par3'|
//                                             -- 'custom', holes: [3,7,12,16]}.
//                                             -- CTP's $ cost = dollar_per_hole
//                                             -- x holes.length, CARVED OUT of
//                                             -- the same $/player pot BEFORE
//                                             -- Skins gets what's left.
//                                             -- `holes` is always resolved to
//                                             -- real hole numbers at save
//                                             -- time (even for 'all_par3')
//                                             -- from the venue's stored tee
//                                             -- data, so payout calc never
//                                             -- needs a second venue lookup —
//                                             -- same frozen-snapshot
//                                             -- reasoning as payout_summary
//                                             -- below. NULL when 'cttp'
//                                             -- isn't selected.
//     birdieball_config TEXT,                -- JSON, only when 'birdieball'
//                                             -- is in games: {dollar_per_player}.
//                                             -- Same carve-out shape as CTP,
//                                             -- just per-player instead of
//                                             -- per-hole: BirdieBall's $ cost
//                                             -- = dollar_per_player x
//                                             -- confirmed Yes registrants,
//                                             -- carved out of the pot BEFORE
//                                             -- Skins gets what's left. NULL
//                                             -- when 'birdieball' isn't
//                                             -- selected. Deliberately its
//                                             -- own rate, NOT reusing the
//                                             -- top-level dollar_per_player
//                                             -- (that one funds the whole
//                                             -- pot; this one is just
//                                             -- BirdieBall's slice of it).
//     birdiepay_config TEXT,                 -- Dev-89. JSON, only when 'birdiepay'
//                                             -- is in games: {dollar_per_birdie,
//                                             -- pars: [18 hole pars]}. A flat $ per
//                                             -- birdie-or-better, paid from the
//                                             -- buy-in pot BEFORE Skins (variable
//                                             -- cost, capped at what's left).
//                                             -- `pars` is frozen from the venue at
//                                             -- save time, same reasoning as
//                                             -- cttp_config.holes. ADDITIVE
//                                             -- MIGRATION (run once in the D1
//                                             -- console BEFORE deploying this
//                                             -- Worker's birdiepay support):
//                                             --   ALTER TABLE bfe_gathering_games
//                                             --   ADD COLUMN birdiepay_config TEXT;
//                                             -- NULL when 'birdiepay' isn't selected.
//     game_configs TEXT,                     -- Dev-93. JSON keyed by game id ({"cttp":{...},"skins":{...}}),
//                                             -- every selected game, cleaned by the schema in bf_engine.js.
//                                             -- The ONE column a new game needs (no per-game ALTER). ADDITIVE
//                                             -- MIGRATION, Brian runs it once in the D1 console:
//                                             --   ALTER TABLE bfe_gathering_games ADD COLUMN game_configs TEXT;
//                                             -- Legacy games still write their own columns too, so saves work before it.
//     handicap_config TEXT,                  -- Dev-91. JSON, only when Skins and/or
//                                             -- Birdie Payouts is set to NET:
//                                             -- {allowance, skins_basis, birdiepay_basis,
//                                             --  players: {name: {kind:'index'|'given'|'gross',
//                                             --  tee, strokes, index?, course_hcp?, stroke_index:[18]}}}.
//                                             -- Everything is resolved and FROZEN at save
//                                             -- time. NULL = all gross (every pre-Dev-91
//                                             -- row). ADDITIVE MIGRATION (run once in the
//                                             -- D1 console BEFORE deploying):
//                                             --   ALTER TABLE bfe_gathering_games
//                                             --   ADD COLUMN handicap_config TEXT;
//     status TEXT NOT NULL DEFAULT 'open',   -- 'open' (configured, Live Panel
//                                             -- carve-out active) | 'closed'
//                                             -- (payout calculated & frozen
//                                             -- in payout_summary via POST
//                                             -- .../:id/close; My History
//                                             -- reads it straight from here —
//                                             -- Dev-87, NOT via Notes)
//     payout_summary TEXT,                   -- JSON snapshot of the computed
//                                             -- payout, once closed — same
//                                             -- "frozen snapshot" reasoning as
//                                             -- bfe_events.payout_plan above
//     closed_at TEXT,
//     created_at TEXT NOT NULL DEFAULT (datetime('now')),
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//
// Dev-86 addition — BirdieBall per-player answers. Same "keep it or lose it"
// UX pattern as the existing Wally Ball question (Yes/No + conditional lost-
// hole/stroke), deliberately NOT reusing Wally Ball's own WB_QID/Jotform
// fields or its cross-round "already lost" carryforward — those carry
// Wally-Cup-specific meaning (season-long elimination). BirdieBall is scoped
// to exactly one gathering, one round, done.
//
//   CREATE TABLE bfe_birdieball_answers (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     gathering_id INTEGER NOT NULL,
//     player_name TEXT NOT NULL,
//     kept INTEGER NOT NULL,          -- 1 = kept it, 0 = lost it
//     lost_hole INTEGER,              -- only set when kept = 0
//     lost_stroke INTEGER,            -- only set when kept = 0
//     updated_at TEXT NOT NULL DEFAULT (datetime('now')),
//     UNIQUE(gathering_id, player_name)
//   );
//
//   CREATE TABLE bfe_player_profiles (
//     name TEXT PRIMARY KEY,
//     current_hcp REAL,
//     hcp_history TEXT,                   -- JSON array of {date, hcp}, oldest first
//     active INTEGER DEFAULT 1,
//     ghin_member INTEGER DEFAULT 0,
//     nickname TEXT,
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   -- Mirrors GS's own Profiles store (BF_Golf_Scorer_8.html: getProfiles/
//   -- saveProfiles, Quick HCP Panel), ported here because Setup runs in a
//   -- browser, not GS's laptop-local storage, and needs the same "Stored
//   -- HCP vs New HCP" continuity to survive across sessions/devices.
//
// ── Competitive Events (Master Data / Bill-of-Materials architecture) ──────
// bfe_event_config (above) was v1: one JSON blob per event. This is v2 —
// the same Event/Round/Roster relationship the Master Data & BOM diagram
// describes, as real tables instead of a document. venues/bfe_venue_tee_
// catalog/bfe_player_profiles are the MASTER DATA layer (already built,
// above — nothing changes there). These three are the ASSEMBLY layer: one
// Event (parent) owning many Rounds and a Roster (children), referencing
// master data by id rather than duplicating it. bfe_event_config is left
// in place, untouched, alongside these — not because both are meant to be
// used going forward, but because removing it is unnecessary churn against
// a table nothing currently depends on breaking.
//
//   CREATE TABLE bfe_events (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_name TEXT NOT NULL UNIQUE,
//     event_family TEXT,
//     event_date TEXT,              -- Dev-74: Rd1's date (YYYY-MM-DD) for
//                                     -- multi-day events like Wally Cup —
//                                     -- entered once in Setup section 1, not
//                                     -- derived from Jotform (that form has
//                                     -- no reliable per-event date field).
//                                     -- Drives the historic-event filter on
//                                     -- Setup's registration-event dropdown.
//                                     -- Added via ALTER TABLE, see migration
//                                     -- note below the CREATE TABLE block.
//     hcp_mode TEXT NOT NULL DEFAULT 'fixed',
//     status TEXT NOT NULL DEFAULT 'draft',
//     tee_policy TEXT,             -- JSON: the resolved teePolicy used for
//                                   -- this event's initial quotas (frozen
//                                   -- snapshot, same reasoning as GS's
//                                   -- payoutSnapshot — a later edit to a
//                                   -- venue's tee catalog default must never
//                                   -- retroactively change this event's math)
//     payout_plan TEXT,            -- JSON: recommendPayoutConfig() output —
//                                   -- one cohesive plan, not naturally split
//                                   -- into rows the way rounds/roster are
//     created_at TEXT NOT NULL DEFAULT (datetime('now')),
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   -- Migration for an existing database (bfe_events predates event_date):
//   --   ALTER TABLE bfe_events ADD COLUMN event_date TEXT;
//   -- Migration for an existing database (bfe_event_rounds predates tee_time, Dev-83):
//   --   ALTER TABLE bfe_event_rounds ADD COLUMN tee_time TEXT;
//   CREATE TABLE bfe_event_rounds (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     sort_order INTEGER NOT NULL,
//     name TEXT NOT NULL,
//     engine TEXT NOT NULL,
//     engine_params TEXT,          -- JSON
//     influencers TEXT,            -- JSON array
//     venue_id INTEGER,            -- references the shared venues table's id
//     venue_name TEXT,             -- denormalized, display only
//     rolls_into_overall INTEGER NOT NULL DEFAULT 1,
//     chains_from_round_id INTEGER REFERENCES bfe_event_rounds(id),
//     tee_time TEXT,                -- Dev-83: ISO datetime, resolved in Setup
//                                    -- §4 from whichever Jotform Request Event
//                                    -- submission or GATHERINGS_API Gathering
//                                    -- this round's name matched (see Setup's
//                                    -- loadRoundNameOptions()) — not typed by
//                                    -- hand. Nothing else in this file computes
//                                    -- it; a round picked from neither source
//                                    -- (a name typed fresh, not yet on either
//                                    -- system) simply saves NULL here.
//     UNIQUE(event_id, name)
//   );
//   CREATE TABLE bfe_event_roster (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     player_name TEXT NOT NULL,   -- references bfe_player_profiles.name
//     email TEXT,
//     hcp_at_event REAL,
//     tee_name TEXT,
//     slope REAL,
//     initial_quota REAL,
//     is_no_hcp INTEGER DEFAULT 0,
//     UNIQUE(event_id, player_name)
//   );
//
// ── Results layer (Dev-74 — Wally Cup scoring engine) ──────────────────────
// Keyed by (event_id, round_name), NOT round_id — bfe_event_rounds rows get
// fully DELETEd/re-INSERTed on every POST /bfe/events save (see above), so
// a stored round_id would silently orphan itself the moment a host re-saves
// Setup after a round has already been closed. round_name is what's stable
// (it's also required to be identical to the Jotform "Event Name" a player's
// scorecard submission carries, so it doubles as the natural join key).
//
//   CREATE TABLE bfe_round_results (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT NOT NULL,
//     player_name TEXT NOT NULL,
//     quota_in REAL,        -- quota entering this round (roster.initial_quota for the
//                             -- first stableford round, else the chained-from round's quota_out)
//     actual_points REAL,   -- this round's total points, from Jotform
//     performance REAL,     -- actual_points - quota_in (pre Wally-Ball-bonus)
//     quota_out REAL,       -- adjustQuota() output — feeds quota_in for whatever round
//                             -- chains from this one
//     wb_status TEXT,       -- 'Yes' | 'No' | NULL (mirrors the portal's WB_QID.status)
//     wb_hole INTEGER,
//     wb_stroke INTEGER,
//     rank INTEGER,         -- final standing for THIS round (post Wally-Ball-bonus,
//                             -- i.e. what scoreRound()'s influencer chain produced) —
//                             -- this is what podium payout is paid against, not performance
//     payout_podium REAL DEFAULT 0,
//     payout_skins REAL DEFAULT 0,
//     payout_cttp REAL DEFAULT 0,   -- always 0 for now — CTP payout resolution isn't
//                                     -- wired yet (no code anywhere matches Jotform CTP
//                                     -- entries to a round); flagged, not forgotten
//     closed_at TEXT NOT NULL DEFAULT (datetime('now')),
//     UNIQUE(event_id, round_name, player_name)
//   );
//   CREATE TABLE bfe_round_skins (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT NOT NULL,
//     hole INTEGER NOT NULL,
//     winner TEXT NOT NULL,
//     pts REAL,
//     UNIQUE(event_id, round_name, hole)
//   );
//
// ── Dev-76 addition — CTP hole winners, persisted ──────────────────────────
// Close Round already computes each round's CTP hole winners in memory
// (cttpWinners: {hole, player, dist, payout}) to pay them out, but never
// saved the per-hole detail anywhere — only the aggregate payout_cttp per
// player landed in bfe_round_results. That's enough to pay people, but not
// enough for the results page to show "Hole 6 — Mohamed Walli — 43.9′ —
// $10" the way it shows Skins. Same shape/lifecycle as bfe_round_skins:
// delete-then-insert per (event_id, round_name) on every POST /bfe/round-
// results, so re-closing a round is safe here too.
//   CREATE TABLE bfe_round_cttp (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT NOT NULL,
//     hole INTEGER NOT NULL,
//     winner TEXT NOT NULL,
//     dist REAL,
//     payout REAL DEFAULT 0,
//     UNIQUE(event_id, round_name, hole)
//   );
//
// ── Dev-77 addition — playing groups (foursomes), per round ────────────────
// A separate table on purpose, not a column on bfe_event_rounds: Setup's
// Save (POST /bfe/events) does a full delete-then-reinsert of every round on
// EVERY save, so anything stored there would get silently wiped by the next
// unrelated Setup edit. Groups are generated/edited later, independently, in
// BFE-Admin's own Groupings section — same delete-then-insert-per-round
// lifecycle as skins/cttp above, just keyed by round_name instead of hole.
// One row per player (not one JSON blob per round) so a single player's
// group is a plain WHERE, matching every other per-player table here.
//   CREATE TABLE bfe_round_groups (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT NOT NULL,
//     group_index INTEGER NOT NULL,   -- 0-based, display as Group N = index+1
//     player_name TEXT NOT NULL,
//     strategy TEXT,                   -- 'social' | 'quota' | 'standings' | 'random' | 'draft' — what Generate/Draft used
//     team_label TEXT,                 -- Dev-78 (2Man). Optional nickname for this group_index's
//                                       -- TEAM (e.g. "The Peg-Leg Turkeys") — same value written on
//                                       -- both player rows of that group_index. NULL for ordinary
//                                       -- 4-some strategies; only meaningful when strategy='draft'.
//                                       -- Per-event only, no cross-event history/reuse (Brian's call).
//     UNIQUE(event_id, round_name, player_name)
//   );
//   -- Migration for an existing database (bfe_round_groups predates team_label):
//   --   ALTER TABLE bfe_round_groups ADD COLUMN team_label TEXT;
//
// ── WCRP Memories (Dev-80, Pass 2 of BF_BFE_Memories_Plan.md §6 — build order
// is BF_WCRP_Memories_Spec.md §8) ───────────────────────────────────────────
// Dev-79 (§8 step 1) already shipped tee_time + the Setup §4 round picker.
// This adds the actual capture surface: two new tables plus a per-event
// grace-window column, all owned by this Worker (same "never write to a
// table the main worker owns" isolation as everything else here) and R2
// keyed under its own `bfe/<event_id>/...` prefix in the SAME PHOTOS_BUCKET
// the main worker already binds (spec §"Ownership": "published only to the
// WCRP" is enforced by storage namespace, not convention) — requires the
// PHOTOS_BUCKET R2 binding to also be added to THIS Worker in the Cloudflare
// dashboard (it doesn't have one yet; every other table here is D1-only).
//
//   ALTER TABLE bfe_events ADD COLUMN memories_grace_hours INTEGER;
//   -- Superseded same-day (Dev-80, live-tested against the real WC event):
//   -- a computed date-range-±-hours eligibility window sounded fine on paper
//   -- but Brian's real-world call was "timers have caused us issues" — this
//   -- column stays in the schema (harmless, unread) but nothing gates on it
//   -- anymore. See memories_capture_open below, the actual live gate now.
//   ALTER TABLE bfe_events ADD COLUMN memories_capture_open INTEGER NOT NULL DEFAULT 0;
//   -- Dev-80 same day, second widget: a standalone "Trip Info" page link
//   -- (address, packing list, food schedule, economics — logistics content,
//   -- not photos/notes) shown on Home to this event's roster, deliberately
//   -- NOT gated by memories_capture_open — Brian wants players able to see
//   -- trip logistics well before he's ready to open Memories capture. NULL/
//   -- blank = no widget shown for this event at all (portal.html's
//   -- findTripInfoEligibleEvent() skips any summary with no tripInfoUrl).
//   ALTER TABLE bfe_events ADD COLUMN trip_info_url TEXT;
//   -- Plain host on/off switch — a commissioner flips this in BFE-Admin when
//   -- the trip's actual capture window should be open, and back off after.
//   -- No date math anywhere: WCRP widget eligibility (portal.html) is just
//   -- "is this player on the roster AND is this true," full stop. Defaults
//   -- to 0/closed so a freshly-saved event doesn't silently start accepting
//   -- captures before the host means it to.
//
//   CREATE TABLE bfe_event_memories (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT,       -- NULL = not yet placed in a round's timeline.
//                            -- Dev-80 same-day fix (Brian's real Save blew up
//                            -- on this the moment a memory referenced a round):
//                            -- this was originally `round_id INTEGER REFERENCES
//                            -- bfe_event_rounds(id)`, but bfe_event_rounds rows
//                            -- get fully DELETEd/re-INSERTed on every Setup Save
//                            -- (see the "Results layer" note above) — the exact
//                            -- same instability bfe_round_results/bfe_round_
//                            -- skins/etc. already solved by keying on round_NAME
//                            -- instead. A hard FK on round_id didn't just risk
//                            -- silently orphaning like those tables warned
//                            -- about — with real FK enforcement on, it hard-
//                            -- failed the ENTIRE Setup Save with SQLITE_
//                            -- CONSTRAINT_FOREIGNKEY the instant any round had
//                            -- a memory attached to it. round_name is what's
//                            -- stable, same reasoning as the results layer.
//                            -- Live Panel repoint (spec §6, portal.html) sends
//                            -- this explicitly since it already knows which
//                            -- live round the capture belongs to; the WCRP
//                            -- widget (no round in mind — pub, house,
//                            -- transport) always uploads NULL here. Spec's
//                            -- render-time [tee_time, MAX(scorecard
//                            -- captured_at)] auto-classification is Step 7
//                            -- (Results-page wiring) work, deliberately not
//                            -- built in this pass — round_name stored here is
//                            -- authoritative as-is until that lands.
//     media_type TEXT NOT NULL,      -- 'photo' | 'video'
//     r2_key TEXT NOT NULL,          -- bfe/<event_id>/<uuid>.<ext> — own
//                                     -- namespace, never the shared event_photos
//                                     -- bucket path the main worker uses
//     captured_by TEXT NOT NULL,
//     caption TEXT,
//     tagged_players TEXT,           -- JSON array of player names (spec §9 —
//                                     -- Brian's call, Dev-80: full picker in
//                                     -- this pass, not deferred)
//     section_label TEXT,            -- host-set chapter override (curation view,
//                                     -- Step 7 — column exists now, unused until then)
//     is_trophy_moment INTEGER DEFAULT 0,
//     curation_status TEXT NOT NULL DEFAULT 'approved',
//                            -- reject-by-exception, same posture Dev-62 already
//                            -- set for event_photos — live immediately, PATCH
//                            -- below is how a host walks one back
//     captured_at TEXT NOT NULL,
//     created_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   CREATE TABLE bfe_event_memory_notes (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT,   -- same round_id -> round_name fix as above, same NULL convention
//     player TEXT NOT NULL,
//     note TEXT NOT NULL,
//     created_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//
//   -- One-time migration for a Worker that already ran the ORIGINAL
//   -- round_id-based CREATE TABLE statements above (SQLite can't ALTER a
//   -- column's type/constraints or drop a FK in place, so this rebuilds both
//   -- tables — safe to run even with existing rows, including the one real
//   -- test photo from live-testing this pass):
//   CREATE TABLE bfe_event_memories_new (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT,
//     media_type TEXT NOT NULL,
//     r2_key TEXT NOT NULL,
//     captured_by TEXT NOT NULL,
//     caption TEXT,
//     tagged_players TEXT,
//     section_label TEXT,
//     is_trophy_moment INTEGER DEFAULT 0,
//     curation_status TEXT NOT NULL DEFAULT 'approved',
//     captured_at TEXT NOT NULL,
//     created_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   INSERT INTO bfe_event_memories_new (id, event_id, round_name, media_type, r2_key, captured_by, caption, tagged_players, section_label, is_trophy_moment, curation_status, captured_at, created_at)
//     SELECT id, event_id, NULL, media_type, r2_key, captured_by, caption, tagged_players, section_label, is_trophy_moment, curation_status, captured_at, created_at FROM bfe_event_memories;
//   DROP TABLE bfe_event_memories;
//   ALTER TABLE bfe_event_memories_new RENAME TO bfe_event_memories;
//
//   CREATE TABLE bfe_event_memory_notes_new (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     event_id INTEGER NOT NULL REFERENCES bfe_events(id),
//     round_name TEXT,
//     player TEXT NOT NULL,
//     note TEXT NOT NULL,
//     created_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
//   INSERT INTO bfe_event_memory_notes_new (id, event_id, round_name, player, note, created_at)
//     SELECT id, event_id, NULL, player, note, created_at FROM bfe_event_memory_notes;
//   DROP TABLE bfe_event_memory_notes;
//   ALTER TABLE bfe_event_memory_notes_new RENAME TO bfe_event_memory_notes;
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
// Dev-86 addition — bf_players (D1-native player master table)
// Additive only — does NOT touch or deprecate bfe_player_profiles above
// (still read by Setup as-is). New identity model: a stable D1 id, not a
// name string and not a Jotform submission id. Jotform Membership stays
// the system of record for signup/active-status/portal prefs; this table
// is a D1-native mirror plus the new home for member insight Jotform has
// no concept of (HCP, and eventually Round Config rosters/templates).
// One-way sync only, Jotform -> D1, read-through via POST /bfe/players/
// resolve on first touch — nothing here ever writes back to Jotform.
// See source/bf_players_migration.sql for the create-and-seed script (run
// once in the D1 Console; seeds from the existing bfe_player_profiles
// rows, jotform_submission_id left NULL until first resolved).
//   CREATE TABLE bf_players (
//     id INTEGER PRIMARY KEY AUTOINCREMENT,
//     jotform_submission_id TEXT UNIQUE,  -- bridge to Membership; NULL until first read-through
//     name TEXT NOT NULL,                 -- denormalized display copy, NOT the key
//     nickname TEXT,
//     current_hcp REAL,
//     hcp_history TEXT,                   -- JSON [{date, hcp, source, flagged}], oldest first
//     hcp_source TEXT,                    -- source of the CURRENT value: ghin_import | estimated | manual | no_hcp | player_weekly
//                                          -- 'estimated' locks player_weekly self-report until replaced
//     last_hcp_prompted_at TEXT,          -- last time Portal's weekly HCP nudge was shown to this player
//     ghin_member INTEGER DEFAULT 0,
//     active INTEGER DEFAULT 1,
//     synced_at TEXT,
//     created_at TEXT NOT NULL DEFAULT (datetime('now')),
//     updated_at TEXT NOT NULL DEFAULT (datetime('now'))
//   );
// Routes: GET /bfe/players, POST /bfe/players/resolve, PATCH /bfe/players/
// :id/hcp, POST /bfe/players/:id/hcp-prompt-shown — see inline comments
// at each route below for the HCP source/lock rules.
// ══════════════════════════════════════════════════════════════════════════

// ══════════════════════════════════════════════════════════════════════════
// Jotform proxy (Dev-109) — BFE-Admin.html used to hold JOTFORM_API_KEY and
// call api.jotform.com directly from the browser (same pattern portal.html
// still uses in production). Moved server-side: that hardcoded key sitting
// in plain client-side page source on GitHub Pages was a real leaked-secret
// liability, and separately it turned out to get silently blocked by
// platform-level credential-leak protection when the file traveled through
// some delivery paths — the file would "download" with nothing arriving,
// no error surfaced either side. This Worker is now the only thing that
// ever sees the real key; BFE-Admin.html calls the two routes below instead.
// ══════════════════════════════════════════════════════════════════════════
const JOTFORM_API_KEY = 'dd0cb09a71eee7d0db3aa690e292660f';
const JF_API = 'https://api.jotform.com';

// <GAME_SCHEMAS:begin> GENERATED from bf_engine.js 1.69.0 by source/tests/sync_worker_schemas.mjs — do not edit by hand
const GAME_SCHEMAS = {
  "cttp": {
    "label": "CTP",
    "config": [
      {
        "key": "dollar_per_hole",
        "type": "money",
        "label": "$ per hole",
        "default": 0,
        "positive": true,
        "required": true,
        "requiredUnless": "dollar_per_player"
      },
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player (split over the holes)",
        "default": 0,
        "positive": true
      },
      {
        "key": "hole_mode",
        "type": "enum",
        "label": "Hole mode",
        "values": [
          "all_par3",
          "custom"
        ],
        "default": "all_par3",
        "lenient": true
      },
      {
        "key": "holes",
        "type": "holes",
        "label": "Holes",
        "default": [],
        "required": true
      },
      {
        "key": "prize_holes",
        "type": "holes",
        "label": "Prize-only holes (tracked, no cash)",
        "default": []
      },
      {
        "key": "prize",
        "type": "text",
        "label": "What the prize-hole winner gets",
        "default": ""
      }
    ]
  },
  "birdieball": {
    "label": "MiserBall",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0,
        "positive": true,
        "required": true
      },
      {
        "key": "pot_total",
        "type": "money",
        "label": "Fixed pot ($, instead of $ per player)",
        "default": 0
      },
      {
        "key": "name",
        "type": "text",
        "label": "Game name (MiserBall, Wally-Ball, ...)",
        "default": ""
      },
      {
        "key": "team",
        "type": "bool",
        "label": "By team: every player keeps a ball, one lost ball puts the whole team out",
        "default": false
      }
    ]
  },
  "fourball": {
    "label": "BestBall",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0,
        "positive": true,
        "required": true
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "net_mode",
        "type": "enum",
        "label": "Net strokes",
        "values": [
          "own",
          "low"
        ],
        "default": "own"
      },
      {
        "key": "period",
        "type": "enum",
        "label": "Scoring period",
        "values": [
          "round",
          "front_back",
          "fbt",
          "sixes"
        ],
        "default": "round"
      },
      {
        "key": "segments",
        "type": "enum",
        "label": "Pot split (older name for the period)",
        "values": [
          "total",
          "fbt",
          "sixes"
        ],
        "default": "total"
      },
      {
        "key": "win_by",
        "type": "enum",
        "label": "Segment won by",
        "values": [
          "strokes",
          "holes"
        ],
        "default": "strokes"
      },
      {
        "key": "scope",
        "type": "enum",
        "label": "Who competes",
        "values": [
          "field",
          "group"
        ],
        "default": "field"
      },
      {
        "key": "pairs",
        "type": "pairs",
        "label": "Pairs",
        "default": [],
        "required": true
      }
    ]
  },
  "scramble": {
    "label": "Scramble",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0
      },
      {
        "key": "scoring",
        "type": "enum",
        "label": "Scoring",
        "values": [
          "strokes",
          "stableford"
        ],
        "default": "strokes"
      },
      {
        "key": "scale",
        "type": "enum",
        "label": "Stableford points",
        "values": [
          "bf",
          "standard"
        ],
        "default": "bf"
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "net"
      },
      {
        "key": "net_mode",
        "type": "enum",
        "label": "Net strokes",
        "values": [
          "own",
          "low"
        ],
        "default": "own"
      },
      {
        "key": "team_size",
        "type": "int",
        "label": "Players per team",
        "default": 2,
        "min": 1,
        "max": 4
      },
      {
        "key": "hcp_method",
        "type": "enum",
        "label": "Team handicap",
        "values": [
          "ranked",
          "combined",
          "none"
        ],
        "default": "ranked"
      },
      {
        "key": "pct_1",
        "type": "int",
        "label": "Lowest handicap %",
        "default": 35,
        "min": 0
      },
      {
        "key": "pct_2",
        "type": "int",
        "label": "2nd lowest handicap %",
        "default": 15,
        "min": 0
      },
      {
        "key": "pct_3",
        "type": "int",
        "label": "3rd lowest handicap %",
        "default": 10,
        "min": 0
      },
      {
        "key": "pct_4",
        "type": "int",
        "label": "Highest handicap %",
        "default": 10,
        "min": 0
      },
      {
        "key": "allowance",
        "type": "int",
        "label": "Combined handicap %",
        "default": 25,
        "min": 1
      },
      {
        "key": "payout",
        "type": "enum",
        "label": "Pays",
        "values": [
          "winner",
          "top2",
          "top3",
          "custom"
        ],
        "default": "winner"
      },
      {
        "key": "place_shares",
        "type": "shares",
        "label": "Podium shares by place (custom)",
        "default": [],
        "max": 3
      },
      {
        "key": "podium_total",
        "type": "money",
        "label": "Podium total ($, fixed)",
        "default": 0
      },
      {
        "key": "prize",
        "type": "text",
        "label": "Extra prize for the winning team",
        "default": ""
      },
      {
        "key": "pars",
        "type": "pars",
        "label": "Par by hole (Stableford)",
        "default": [],
        "min": 3,
        "max": 6,
        "integer": true
      },
      {
        "key": "pairs",
        "type": "pairs",
        "sizeKey": "team_size",
        "minPairs": 0,
        "label": "Teams",
        "default": []
      },
      {
        "key": "names",
        "type": "strings",
        "label": "Team names",
        "default": [],
        "max": 40
      },
      {
        "key": "teams_by",
        "type": "enum",
        "values": [
          "host",
          "players"
        ],
        "label": "Who set the teams",
        "default": "players"
      }
    ],
    "moneyOptional": true
  },
  "altshot": {
    "label": "Alternate Shot",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "net_mode",
        "type": "enum",
        "label": "Net strokes",
        "values": [
          "own",
          "low"
        ],
        "default": "low"
      },
      {
        "key": "allowance",
        "type": "int",
        "label": "Handicap allowance %",
        "default": 50,
        "min": 1
      },
      {
        "key": "period",
        "type": "enum",
        "label": "Scoring period",
        "values": [
          "round",
          "front_back",
          "fbt",
          "sixes"
        ],
        "default": "round"
      },
      {
        "key": "win_by",
        "type": "enum",
        "label": "Won by",
        "values": [
          "strokes",
          "holes"
        ],
        "default": "strokes"
      },
      {
        "key": "scope",
        "type": "enum",
        "label": "Who competes",
        "values": [
          "field",
          "group"
        ],
        "default": "field"
      },
      {
        "key": "pairs",
        "type": "pairs",
        "label": "Pairs",
        "default": [],
        "required": true
      }
    ],
    "moneyOptional": true
  },
  "hilo": {
    "label": "Hi-Lo",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "net_mode",
        "type": "enum",
        "label": "Net strokes",
        "values": [
          "own",
          "low"
        ],
        "default": "own"
      },
      {
        "key": "period",
        "type": "enum",
        "label": "Scoring period",
        "values": [
          "round",
          "front_back",
          "fbt",
          "sixes"
        ],
        "default": "round"
      },
      {
        "key": "pairs",
        "type": "pairs",
        "evenPairs": true,
        "label": "Pairs",
        "default": [],
        "required": true
      }
    ],
    "moneyOptional": true
  },
  "matchplay": {
    "label": "Match Play",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "net_mode",
        "type": "enum",
        "label": "Net strokes",
        "values": [
          "own",
          "low"
        ],
        "default": "own"
      },
      {
        "key": "allowance",
        "type": "int",
        "label": "Handicap allowance %",
        "default": 100,
        "min": 1
      },
      {
        "key": "period",
        "type": "enum",
        "label": "Scoring period",
        "values": [
          "round",
          "front_back",
          "fbt",
          "sixes"
        ],
        "default": "round"
      },
      {
        "key": "matches",
        "type": "pairs",
        "minPairs": 1,
        "label": "Matches",
        "default": [],
        "required": true
      }
    ],
    "moneyOptional": true
  },
  "lowscore": {
    "label": "Individual Low Score",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0,
        "positive": true,
        "required": true
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "period",
        "type": "enum",
        "label": "Scoring period",
        "values": [
          "round",
          "front_back",
          "fbt",
          "sixes"
        ],
        "default": "round"
      }
    ]
  },
  "podium": {
    "label": "Prizes",
    "config": [
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player",
        "default": 0,
        "positive": true,
        "required": true
      },
      {
        "key": "rank_by",
        "type": "enum",
        "label": "Ranked by",
        "values": [
          "auto",
          "round",
          "scramble",
          "fourball",
          "altshot",
          "hilo",
          "lowscore"
        ],
        "default": "auto"
      },
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      },
      {
        "key": "table",
        "type": "podium",
        "label": "Prizes (flights and places)",
        "required": true
      },
      {
        "key": "tiebreak",
        "type": "strings",
        "label": "Tiebreak rule",
        "max": 80
      },
      {
        "key": "tiebreak_flights",
        "type": "bool",
        "label": "Break ties in the flights too"
      },
      {
        "key": "tie_order",
        "type": "tieorder",
        "label": "Tiebreak results"
      }
    ]
  },
  "birdiepay": {
    "label": "Birdie Payouts",
    "config": [
      {
        "key": "dollar_per_birdie",
        "type": "money",
        "label": "$ per birdie",
        "default": 0,
        "positive": true,
        "required": true
      },
      {
        "key": "pars",
        "type": "pars",
        "label": "Par by hole",
        "default": [],
        "required": true,
        "min": 3,
        "max": 6,
        "integer": true
      },
      {
        "key": "pars_by_player",
        "type": "parsmap",
        "label": "Par by hole for players on a different tee",
        "default": {},
        "min": 3,
        "max": 6,
        "integer": true
      }
    ]
  },
  "turkeys": {
    "label": "Turkeys",
    "config": [
      {
        "key": "as_skin",
        "type": "bool",
        "label": "A Turkey counts as a skin (paid from the Skins pot, no reserve)",
        "default": false
      },
      {
        "key": "dollar_per_player",
        "type": "money",
        "label": "$ per player held in reserve (0 = prize only)",
        "default": 0
      },
      {
        "key": "streak",
        "type": "int",
        "label": "Holes in a row under par",
        "default": 3,
        "min": 2,
        "max": 9
      },
      {
        "key": "prize",
        "type": "text",
        "label": "Prize or recognition",
        "default": ""
      },
      {
        "key": "pars",
        "type": "pars",
        "label": "Par by hole",
        "default": [],
        "required": true,
        "min": 3,
        "max": 6,
        "integer": true
      },
      {
        "key": "pars_by_player",
        "type": "parsmap",
        "label": "Par by hole for players on a different tee",
        "default": {},
        "min": 3,
        "max": 6,
        "integer": true
      }
    ]
  },
  "skins": {
    "label": "Skins",
    "config": [
      {
        "key": "basis",
        "type": "enum",
        "label": "Gross or Net",
        "values": [
          "gross",
          "net"
        ],
        "default": "gross"
      }
    ]
  }
};
function validateFields(fields, cfg) {
    const errors = [];
    cfg = cfg || {};
    (fields || []).forEach(f => {
      const v = cfg[f.key];
      if (v === undefined || v === null) { if (f.required && !(f.requiredUnless && Number(cfg[f.requiredUnless]) > 0)) errors.push(f.label + ' is required'); return; }
      if (f.type === 'money' || f.type === 'int') {
        const n = Number(v);
        if (!Number.isFinite(n)) errors.push(f.label + ' must be a number');
        else if (f.type === 'int' && !Number.isInteger(n)) errors.push(f.label + ' must be a whole number');
        else if (f.positive && !(n > 0)) errors.push(f.label + ' must be more than 0');
        else if (f.min != null && n < f.min) errors.push(f.label + ' must be at least ' + f.min);
        else if (f.max != null && n > f.max) errors.push(f.label + ' must be at most ' + f.max);
      } else if (f.type === 'holes') {
        if (!Array.isArray(v) || !v.length) errors.push(f.label + ': pick at least one hole');
        else if (!v.every(h => Number.isInteger(h) && h >= 1 && h <= 18) || new Set(v).size !== v.length) errors.push(f.label + ' must be unique holes 1-18');
      } else if (f.type === 'pars') {
        const lo = f.min != null ? f.min : 1, hi = f.max != null ? f.max : Infinity;
        if (!Array.isArray(v) || v.length !== 18 || !v.every(p => Number(p) >= lo && Number(p) <= hi && (!f.integer || Number.isInteger(Number(p))))) {
          errors.push(f.label + ' needs 18 par values' + (f.min != null ? ' (' + lo + '-' + hi + ')' : ''));
        }
      } else if (f.type === 'parsmap') {
        // { playerName: [18 pars] } — optional extra pars for players on a different tee
        const lo = f.min != null ? f.min : 1, hi = f.max != null ? f.max : Infinity;
        const okOne = a => Array.isArray(a) && a.length === 18 && a.every(p => Number(p) >= lo && Number(p) <= hi && (!f.integer || Number.isInteger(Number(p))));
        if (typeof v !== 'object' || Array.isArray(v) || !Object.keys(v).every(k => okOne(v[k]))) errors.push(f.label + ' needs 18 par values (' + lo + '-' + hi + ') per player');
      } else if (f.type === 'pairs') {
        // [[nameA, nameB], ...]: at least two pairs, two different names each, nobody in two pairs
        const names = [];
        const sz = f.sizeKey && Number.isInteger(Number(cfg[f.sizeKey])) && Number(cfg[f.sizeKey]) >= 1 && Number(cfg[f.sizeKey]) <= 4 ? Number(cfg[f.sizeKey]) : 2;
        const wellFormed = Array.isArray(v) && v.length >= (f.minPairs != null ? f.minPairs : 2) && (!f.evenPairs || v.length % 2 === 0) && v.every(pr => Array.isArray(pr) && pr.length === sz &&
          pr.every(n => typeof n === 'string' && n.trim()) && new Set(pr.map(n => n.trim().toLowerCase())).size === sz);
        if (wellFormed) v.forEach(pr => pr.forEach(n => names.push(n.trim().toLowerCase())));
        if (!wellFormed && f.minPairs === 0) errors.push(f.label + ': each team needs ' + (sz === 1 ? 'exactly one player' : sz + ' different players'));
        else if (!wellFormed) errors.push(f.label + ' needs ' + (f.evenPairs ? 'two pairs for every foursome' : 'at least ' + ((f.minPairs || 2) === 1 ? 'one ' : 'two ') + (sz === 2 ? 'pairs' : 'teams')) + ' of ' + (sz === 1 ? 'one player' : sz + ' different players'));
        else if (new Set(names).size !== names.length) errors.push(f.label + ': a player can only be on one ' + (sz === 2 ? 'pair' : 'team'));
      } else if (f.type === 'podium') {
        // { flights: [{ id, name, tees?: [..], players?: [..] }], prizes: [{ scope: 'overall' | flightId, place: 1-5, amount?: $, pct?: % of the pot }] }
        const fl = v && Array.isArray(v.flights) ? v.flights : [], pr = v && Array.isArray(v.prizes) ? v.prizes : [];
        const ids = fl.map(x => x && String(x.id || '').trim().toLowerCase());
        const flightsOk = fl.length <= 4 && fl.every(x => x && typeof x === 'object' && /^[a-z0-9_-]{1,20}$/i.test(String(x.id || '')) && String(x.id).toLowerCase() !== 'overall' && String(x.name || '').trim().length > 0 && String(x.name).length <= 24
          && (x.tees == null || (Array.isArray(x.tees) && x.tees.length <= 10 && x.tees.every(t => typeof t === 'string' && t.trim().length > 0 && t.length <= 24)))
          && (x.players == null || (Array.isArray(x.players) && x.players.length <= 200 && x.players.every(t => typeof t === 'string' && t.trim().length > 0 && t.length <= 60)))
          && (x.rule == null || (typeof x.rule === 'object' && ['tee', 'age', 'pick'].includes(x.rule.type) && (x.rule.type !== 'age' || ((x.rule.min != null || x.rule.max != null) && [x.rule.min, x.rule.max].every(n => n == null || (Number.isFinite(Number(n)) && Number(n) >= 1 && Number(n) <= 120))))))
          && ((x.tees && x.tees.length) || (x.players && x.players.length) || (x.rule && (x.rule.type === 'age' || x.rule.type === 'pick')))) && new Set(ids).size === ids.length;
        const prizesOk = pr.length >= 1 && pr.length <= 24 && pr.every(x => x && typeof x === 'object' && (x.scope === 'overall' || ids.includes(String(x.scope || '').toLowerCase())) && Number.isInteger(Number(x.place)) && Number(x.place) >= 1 && Number(x.place) <= 5
          && ((Number.isFinite(Number(x.amount)) && Number(x.amount) > 0) || (Number.isFinite(Number(x.pct)) && Number(x.pct) > 0 && Number(x.pct) <= 100)));
        const dup = new Set(pr.map(x => x && x.scope + '#' + x.place)).size !== pr.length;
        if (typeof v !== 'object' || Array.isArray(v) || !flightsOk) errors.push(f.label + ': each flight needs a name and a way to place players: tee boxes, an age range, or hand-picked (up to 4 flights)');
        else if (!prizesOk) errors.push(f.label + ': each prize needs a place (1-5), who it is for, and a dollar amount or a percent');
        else if (dup) errors.push(f.label + ': a place can only be paid once in each flight');
      } else if (f.type === 'tieorder') {
        // { scopeId: [player names in the order the host recorded] } : the host's call after a tiebreak (putt-off, playoff hole...)
        const okOrder = v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length <= 6 && Object.keys(v).every(k => /^[a-z0-9_-]{1,20}$/i.test(k) && Array.isArray(v[k]) && v[k].length <= 30 && v[k].every(n => typeof n === 'string' && n.trim().length > 0 && n.length <= 80));
        if (!okOrder) errors.push(f.label + ' must list player names for each flight');
      } else if (f.type === 'shares') {
        if (!Array.isArray(v) || v.length > (f.max || 3) || !v.every(x => Number.isFinite(Number(x)) && Number(x) >= 0)) errors.push(f.label + ' must be up to ' + (f.max || 3) + ' amounts of 0 or more');
      } else if (f.type === 'strings') {
        if (!Array.isArray(v) || !v.every(x => typeof x === 'string' && x.trim().length <= (f.max || 60))) errors.push(f.label + ' must be short text (up to ' + (f.max || 60) + ' characters each)');
      } else if (f.type === 'enum') {
        if (!f.lenient && !(f.values || []).includes(v)) errors.push(f.label + ' must be one of ' + (f.values || []).join('/'));
      }
    });
    return { ok: errors.length === 0, errors };
  }
function cleanFields(fields, cfg) {
    const out = {};
    cfg = cfg || {};
    (fields || []).forEach(f => {
      const v = cfg[f.key];
      if (v === undefined || v === null) return;
      if (f.type === 'money' || f.type === 'int') out[f.key] = Number(v);
      else if (f.type === 'holes') out[f.key] = v.slice().sort((a, b) => a - b);
      else if (f.type === 'pars') out[f.key] = v.map(Number);
      else if (f.type === 'shares') out[f.key] = v.map(Number);
      else if (f.type === 'podium') out[f.key] = { flights: (v.flights || []).map(x => ({ id: String(x.id).trim().toLowerCase(), name: String(x.name).trim().slice(0, 24), ...(x.tees && x.tees.length ? { tees: x.tees.map(t => String(t).trim()) } : {}), ...(x.players && x.players.length ? { players: x.players.map(t => String(t).trim()) } : {}), ...(x.rule && ['age', 'pick'].includes(x.rule.type) ? { rule: x.rule.type === 'age' ? { type: 'age', ...(x.rule.min != null ? { min: Number(x.rule.min) } : {}), ...(x.rule.max != null ? { max: Number(x.rule.max) } : {}) } : { type: 'pick' } } : {}) })),
        prizes: (v.prizes || []).map(x => ({ scope: x.scope === 'overall' ? 'overall' : String(x.scope).trim().toLowerCase(), place: Number(x.place), ...(Number(x.amount) > 0 ? { amount: Math.round(Number(x.amount) * 100) / 100 } : { pct: Number(x.pct) }) })) };
      else if (f.type === 'tieorder') { const m = {}; Object.keys(v).forEach(k => { const a = v[k].map(n => String(n).trim()).filter(Boolean); if (a.length) m[String(k).trim().toLowerCase()] = a; }); if (Object.keys(m).length) out[f.key] = m; }
      else if (f.type === 'parsmap') { const m = {}; Object.keys(v).forEach(k => { m[String(k).trim()] = v[k].map(Number); }); if (Object.keys(m).length) out[f.key] = m; }
      else if (f.type === 'pairs') out[f.key] = v.map(pr => pr.map(n => String(n).trim()));
      else if (f.type === 'strings') out[f.key] = v.map(x => String(x).trim().slice(0, f.max || 60));
      else if (f.type === 'enum') out[f.key] = (f.values || []).includes(v) ? v : f.default;
      else out[f.key] = v;
    });
    return out;
  }
// <GAME_SCHEMAS:end>

// Roster "Sub" flag (Dev-97): a registrant marked Sub on the event card. The roster table predates it, so the column is added lazily, once per
// isolate; "duplicate column" just means it is already there.
let _rosterSubCol = false;
async function ensureRosterSubCol(db) {
  if (_rosterSubCol) return;
  try { await db.prepare(`ALTER TABLE bfe_event_roster ADD COLUMN is_sub INTEGER NOT NULL DEFAULT 0`).run(); } catch (e) { /* already added */ }
  _rosterSubCol = true;
}
// ── Automatic birdie / eagle / albatross alerts (portal v4.57.0) ──────────────────────────────────────────────────────────
// Detected HERE, on the server, from the scores the phones save — not announced by a phone. The old BFCup way (the Worker
// flagged the birdie and the scorer's phone then sent the push) lost the announcement whenever that phone dropped signal or
// locked between the two steps. Now every score save runs one idempotent scan of the whole round: any birdie-or-better
// that has no row in bfe_score_alerts gets one, and is sent; a send that fails stays 'failed' and is retried on the next save
// from anyone. The feed entry is always written (push is the extra), so the announcement queue is never silently empty, and
// every attempt is on record: GET /bfe/score-alerts?event=gathering:<id> shows what was sent, what failed and why.
// Rounds: a Gathering's own round (event key 'gathering:<id>') whose games include a Scramble, Skins or Birdie Payouts.
// Unit: a scramble team (once per hole, whoever's phone saved it), otherwise the player. Gross, from the marks the phone
// computes against the course pars (no pars on the phone = no marks = nothing to announce; the Live Panel says so).
const ALERT_PUSH_URL = 'https://birdiefriends-push.birdiefriends01.workers.dev/';
const ALERT_APP_ID = '88022359-a979-4814-8a52-6f1df9884be2';
const ALERT_KINDS = { birdie: { label: 'Birdie', emoji: '🐦', rank: 1 }, eagle: { label: 'Eagle', emoji: '🦅', rank: 2 }, albatross: { label: 'Albatross', emoji: '🦄', rank: 3 } };
// Worker-to-Worker calls. Cloudflare blocks one Worker fetching another on the same account's workers.dev address (it answers
// 404, "error code: 1042"), which is what made every automatic alert fail with "push 404". Route through a service binding named
// PUSH_WORKER (the main birdiefriends-push Worker) when it exists; otherwise fall back to a plain fetch, which works when the
// compatibility flag global_fetch_strictly_public is on for this Worker.
function alertFetch(env, url, init) {
  return env && env.PUSH_WORKER && typeof env.PUSH_WORKER.fetch === 'function' ? env.PUSH_WORKER.fetch(url, init) : globalThis.fetch(url, init);
}
async function ensureScoreAlertsTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bfe_score_alerts (
    event_name TEXT NOT NULL, hole INTEGER NOT NULL, unit_key TEXT NOT NULL, label TEXT, kind TEXT,
    status TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, pushed INTEGER, error TEXT,
    created_at TEXT, sent_at TEXT, PRIMARY KEY (event_name, hole, unit_key))`).run();
}
// A hole is FINAL (and so announceable) when the scorer's phone says so (tapped Next after every score on the hole was in; the last
// hole's Next counts too) or, as the safety net for a dropped signal, when a later hole has been scored by that unit. This is what
// keeps a keying mistake from being announced the moment it is typed.
async function ensureHoleFinalTable(env) {
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bfe_hole_final (
    event_name TEXT NOT NULL, hole INTEGER NOT NULL, player_lc TEXT NOT NULL, created_at TEXT,
    PRIMARY KEY (event_name, hole, player_lc))`).run();
}
async function sendScoreAlert(env, a, audience, title) {
  const heading = `${a.k.emoji} #${a.hole} — ${a.label}`;
  const body = a.upgraded ? `${a.k.label} (corrected up from a lower score)` : `${a.k.label}`;
  const meta = { hole: a.hole, player: a.label, scoreType: a.k.label, invited: audience.slice(), gathering_id: a.gid || null };   // invited: only this round's players see it in the feed
  const post = async (payload) => { const r = await alertFetch(env, ALERT_PUSH_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); let j = null, t = ''; try { t = await r.text(); j = JSON.parse(t); } catch (e) {} return { status: r.status, json: j, text: t }; };
  const filters = []; audience.forEach((n, i) => { if (i) filters.push({ operator: 'OR' }); filters.push({ field: 'tag', key: 'player_name', relation: '=', value: n }); });
  let pushed = null, err = null, wroteFeed = false;
  try {
    const r = await post({ app_id: ALERT_APP_ID, headings: { en: heading }, contents: { en: body + (title ? ' · ' + title : '') }, filters, url: 'https://birdiefriends.com/portal.html', bf_type: 'birdie', bf_meta: meta });
    if (r.status === 200 && r.json && r.json.id) { wroteFeed = true; pushed = typeof r.json.recipients === 'number' ? r.json.recipients : null; }
    else err = 'push ' + r.status + ' ' + (r.json ? JSON.stringify(r.json) : String(r.text || '')).slice(0, 160);
  } catch (e) { err = 'push error ' + String(e.message || e).slice(0, 120); }
  if (!wroteFeed) {   // no push went out (nobody subscribed, or OneSignal said no): the announcement still goes in the feed
    try { const r = await post({ feed_only: true, headings: { en: heading }, contents: { en: body }, bf_type: 'birdie', bf_meta: meta }); if (r.status === 200 && r.json && r.json.ok) wroteFeed = true; else err = (err ? err + ' | ' : '') + 'feed ' + r.status; }
    catch (e) { err = (err ? err + ' | ' : '') + 'feed error ' + String(e.message || e).slice(0, 80); }
  }
  return { ok: wroteFeed, pushed, error: err };
}
// Current teams of N from a Gathering's registrations (main Worker): a team is locked when every member is a Yes and each names
// exactly the others (the same rule as the portal's teamsState). Everyone else who is a Yes plays as a unit of one.
async function liveTeamsFor(env, gid, N) {
  try {
    const r = await alertFetch(env, ALERT_PUSH_URL + 'gatherings/' + gid + '/registrations'); if (!r.ok) return null;
    const rows = ((await r.json()) || {}).registrations; if (!Array.isArray(rows) || !rows.length) return null;
    const lc = x => String(x || '').trim().toLowerCase(), by = new Map(rows.map(x => [lc(x.player_id), x]));
    const yes = rows.filter(x => x.player_id && lc(x.status) === 'yes'), picks = x => String(x.partner_id || '').split('|').map(t => t.trim()).filter(t => t && lc(t) !== lc(x.player_id));
    const seen = new Set(), units = [];
    yes.forEach(x => {
      if (seen.has(lc(x.player_id))) return;
      const ps = picks(x); const mem = [x].concat(ps.map(n => by.get(lc(n))));
      const locked = N >= 2 && ps.length === N - 1 && mem.every(y => y && lc(y.status) === 'yes') && mem.every(y => { const others = mem.filter(z => z !== y).map(z => lc(z.player_id)).sort().join('|'); return picks(y).map(lc).sort().join('|') === others; });
      const members = locked ? mem.map(y => y.player_id) : [x.player_id]; members.forEach(n => seen.add(lc(n)));
      const nm = locked ? (mem.map(y => y.team_name).find(Boolean) || null) : null;
      units.push({ key: members.map(lc).sort().join('|'), label: nm || members.join(' & '), members });
    });
    return { units, roster: yes.map(x => x.player_id) };
  } catch (e) { return null; }
}
async function sendHostAllIn(env, cfgRow, gid) {
  try {
    const r = await alertFetch(env, ALERT_PUSH_URL, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app_id: ALERT_APP_ID,
      headings: { en: '✅ All scores are in' }, contents: { en: (cfgRow.gathering_name || 'Your round') + ': every card is complete. Review the preliminary payouts and approve the close.' },
      filters: [{ field: 'tag', key: 'player_name', relation: '=', value: cfgRow.host_id }], url: 'https://birdiefriends.com/portal.html', bf_type: 'gathering_host', bf_meta: { gathering_id: Number(gid) } }) });
    return r.status === 200 ? { ok: true, error: null } : { ok: false, error: 'push ' + r.status };
  } catch (e) { return { ok: false, error: 'push error ' + String(e.message || e).slice(0, 100) }; }
}
async function scanScoreAlerts(env, eventName) {
  const m = /^gathering:(\d+)$/.exec(String(eventName || '')); if (!m) return { skipped: 'not a gathering round' };
  const cfgRow = await env.DB.prepare(`SELECT games, game_configs, gathering_name, status, host_id FROM bfe_gathering_games WHERE gathering_id = ?`).bind(m[1]).first();
  if (!cfgRow) return { skipped: 'no games config' };
  const parse = t => { try { return t ? JSON.parse(t) : null; } catch (e) { return null; } };
  const games = parse(cfgRow.games) || [], gcfg = parse(cfgRow.game_configs) || {};
  if (!games.some(g => g === 'scramble' || g === 'skins' || g === 'birdiepay')) return { skipped: 'no scramble, skins or birdie payouts' };
  if (gcfg.birdie_alerts === false) return { skipped: 'alerts switched off' };
  await ensureScoreAlertsTable(env);
  const { results } = await env.DB.prepare(`SELECT player, marks, holes, hole_count FROM bfe_scorecards WHERE event_name = ? AND input_type = 'strokes'`).bind(eventName).all();
  const lc = x => String(x || '').trim().toLowerCase(), by = new Map(); (results || []).forEach(r => by.set(lc(r.player), { player: r.player, marks: parse(r.marks), holes: parse(r.holes), hole_count: r.hole_count }));
  const scr = gcfg.scramble;
  let units = null, roster = [], expect = null;   // expect: who must have a complete card before the round counts as "all in"
  if (games.includes('scramble')) {
    // The teams in the saved games config are only the snapshot from when the host saved; the CURRENT teams (and names) are the
    // locked partner picks on the registrations, which the main Worker holds. Use those; the snapshot is the fallback.
    const live = await liveTeamsFor(env, m[1], Math.trunc(Number(scr && scr.team_size)) || 2);
    if (live) { units = live.units; roster = live.roster; expect = live.units; }
    else if (scr && Array.isArray(scr.pairs)) units = scr.pairs.filter(t => Array.isArray(t) && t.length).map((t, i) => ({ key: t.map(lc).sort().join('|'), label: (scr.names && scr.names[i]) || t.join(' & '), members: t }));
  }
  if (!units) units = (results || []).map(r => ({ key: lc(r.player), label: r.player, members: [r.player] }));
  if (!expect) { const lv = await liveTeamsFor(env, m[1], 1); if (lv) expect = lv.units; }
  const audience = [...new Set(units.flatMap(u => u.members).concat(roster, (results || []).map(r => r.player)))];
  const sent = [], failed = [];
  await ensureHoleFinalTable(env);
  const { results: finals } = await env.DB.prepare(`SELECT hole, player_lc FROM bfe_hole_final WHERE event_name = ?`).bind(eventName).all();
  const finalSet = new Set((finals || []).map(f => f.hole + '|' + f.player_lc));
  for (const u of units) {
    const src = u.members.map(n => by.get(lc(n))).find(r => r && Array.isArray(r.marks) && r.marks.length === 18);
    if (!src) continue;
    // A phone that sends hole-final signals is the authority on when a hole is done. Only a unit that has never sent one (an older app)
    // falls back to "hole h+1 has a score", and that guess assumes holes are played 1..18 in order. It is wrong for a shotgun group
    // (start on 7: 18 is followed by 1, and the hole before the start hole looks final the moment it is scored), so it is not used
    // once the phone is signalling.
    const signals = u.members.some(n => (finals || []).some(f => f.player_lc === lc(n)));
    const isFinal = h => u.members.some(n => finalSet.has(h + '|' + lc(n))) ||
      (!signals && h < 18 && u.members.some(n => { const c = by.get(lc(n)); return c && Array.isArray(c.holes) && Number(c.holes[h]) > 0; }));   // hole h+1 scored (old apps only)
    for (let h = 1; h <= 18; h++) {
      const k = ALERT_KINDS[src.marks[h - 1]]; if (!k) continue;
      if (!isFinal(h)) continue;                                  // not final yet: say nothing, a later save or the hole-final signal will pick it up
      const ex = await env.DB.prepare(`SELECT kind, status, attempts, created_at FROM bfe_score_alerts WHERE event_name = ? AND hole = ? AND unit_key = ?`).bind(eventName, h, u.key).first();
      let upgraded = false;
      if (!ex) {
        const ins = await env.DB.prepare(`INSERT OR IGNORE INTO bfe_score_alerts (event_name, hole, unit_key, label, kind, status, created_at) VALUES (?, ?, ?, ?, ?, 'pending', datetime('now'))`).bind(eventName, h, u.key, u.label, k.label).run();
        if (!(ins.meta && ins.meta.changes)) continue;          // another save claimed it first
      } else if (ex.status === 'sent' && (ALERT_KINDS[String(ex.kind).toLowerCase()] || { rank: 9 }).rank < k.rank) {
        upgraded = true;                                         // a correction made it better (birdie -> eagle): say so once
        await env.DB.prepare(`UPDATE bfe_score_alerts SET kind = ?, status = 'pending', attempts = 0, error = NULL WHERE event_name = ? AND hole = ? AND unit_key = ?`).bind(k.label, eventName, h, u.key).run();
      } else if (ex.status === 'failed' && ex.attempts < 6) { /* retry below */ }
      else continue;
      const r = await sendScoreAlert(env, { hole: h, label: u.label, k, upgraded, gid: Number(m[1]) }, audience, cfgRow.gathering_name);
      await env.DB.prepare(`UPDATE bfe_score_alerts SET status = ?, attempts = attempts + 1, pushed = ?, error = ?, sent_at = CASE WHEN ? = 'sent' THEN datetime('now') ELSE sent_at END WHERE event_name = ? AND hole = ? AND unit_key = ?`)
        .bind(r.ok ? 'sent' : 'failed', r.pushed, r.error, r.ok ? 'sent' : 'failed', eventName, h, u.key).run();
      (r.ok ? sent : failed).push({ hole: h, label: u.label, kind: k.label });
    }
  }
  // All scores in: every player (or scramble team) on the roster has a complete card. Tell the host ONCE, privately (not the feed
  // everyone reads), so the preliminary result can be approved. The app shows the same preliminary payouts to everyone meanwhile.
  let allIn = false;
  if (expect && expect.length && cfgRow.status !== 'closed') {
    const done = u => u.members.some(n => { const c = by.get(lc(n)); return c && Array.isArray(c.holes) && c.holes.filter(v => Number(v) > 0).length >= (c.hole_count === 9 ? 9 : 18); });
    allIn = expect.every(done);
    if (allIn && cfgRow.host_id) {
      const ins = await env.DB.prepare(`INSERT OR IGNORE INTO bfe_score_alerts (event_name, hole, unit_key, label, kind, status, created_at) VALUES (?, 0, '__all_in__', 'all scores in', 'AllIn', 'pending', datetime('now'))`).bind(eventName).run();
      const ex = (ins.meta && ins.meta.changes) ? { status: 'pending', attempts: 0 } : await env.DB.prepare(`SELECT status, attempts FROM bfe_score_alerts WHERE event_name = ? AND hole = 0 AND unit_key = '__all_in__'`).bind(eventName).first();
      if (ex && (ex.status === 'pending' || (ex.status === 'failed' && ex.attempts < 6))) {   // first time, or a failed notice retried on the next save
        const r = await sendHostAllIn(env, cfgRow, m[1]);
        await env.DB.prepare(`UPDATE bfe_score_alerts SET status = ?, attempts = attempts + 1, error = ?, sent_at = datetime('now') WHERE event_name = ? AND hole = 0 AND unit_key = '__all_in__'`).bind(r.ok ? 'sent' : 'failed', r.error, eventName).run();
      }
    }
  }
  return { sent, failed, allIn };
}

export default {
  async fetch(request, env, ctx) {

    const corsHeaders = {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'POST, GET, DELETE, PATCH, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type',
    };

    if (request.method === 'OPTIONS') {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);

    // ── Scorecards ───────────────────────────────────────────────────────
    // Same shape as the main worker's /scorecards (proven, no reason to
    // change the contract), plus wb_status/wb_hole/wb_stroke for Wally Ball
    // — captured in the same Post-Round submission by the 4some Overseer,
    // "Still have it?" / "Lost on hole #, stroke #", per spec §4.
    if (request.method === 'POST' && url.pathname === '/scorecards') {
      let body;
      try { body = await request.json(); } catch(e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, player, holes, marks, tee_box, front9, back9, total, hole_count, hole_half, venue,
              wb_status, wb_hole, wb_stroke, input_type, round_key } = body;
      if (!event_name || !player || !Array.isArray(holes) || holes.length !== 18) {
        return new Response(JSON.stringify({ error: 'event_name, player, and an 18-entry holes array are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const marksJson = Array.isArray(marks) && marks.length === 18 ? JSON.stringify(marks) : null;
      const holeCount = (hole_count === 9) ? 9 : 18;
      const holeHalf  = (holeCount === 9 && (hole_half === 'back' || hole_half === 'front')) ? hole_half : null;
      const wbStatus  = (wb_status === 'kept' || wb_status === 'lost') ? wb_status : null;
      // Dev-88 — engine unification layer 3: bfe_scorecards is now THE one D1
      // scorecard store (Gatherings, Card Score Sheet, BFE rounds). input_type
      // says what `holes` holds — 'strokes' (gross), 'points' (Stableford, e.g.
      // the Wally Cup copies Close Round saves) or 'hole_result' (match play,
      // later). Default 'strokes': every new capture path sends gross strokes.
      // round_key is the round's identity (gathering:<id>, bfe:<event>/<round>);
      // defaults to event_name, which already IS the key for Gatherings.
      const inputType = (input_type === 'points' || input_type === 'hole_result') ? input_type : 'strokes';
      const roundKey  = (typeof round_key === 'string' && round_key.trim()) ? round_key.trim() : event_name;
      try {
        const result = await env.DB.prepare(
          `INSERT INTO bfe_scorecards (event_name, player, holes, marks, tee_box, front9, back9, total, hole_count, hole_half, venue, wb_status, wb_hole, wb_stroke, input_type, round_key, captured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(event_name, player) DO UPDATE SET
             holes = excluded.holes, marks = excluded.marks, tee_box = excluded.tee_box,
             front9 = excluded.front9, back9 = excluded.back9,
             total = excluded.total, hole_count = excluded.hole_count, hole_half = excluded.hole_half,
             venue = excluded.venue, wb_status = excluded.wb_status, wb_hole = excluded.wb_hole,
             wb_stroke = excluded.wb_stroke, input_type = excluded.input_type, round_key = excluded.round_key,
             captured_at = excluded.captured_at`
        ).bind(event_name, player, JSON.stringify(holes), marksJson, tee_box || null, front9 ?? null, back9 ?? null,
               total ?? null, holeCount, holeHalf, venue || null,
               wbStatus, wbStatus === 'lost' ? (wb_hole ?? null) : null, wbStatus === 'lost' ? (wb_stroke ?? null) : null,
               inputType, roundKey)
          .run();
        // Birdie / Eagle / Albatross alerts: scanned on the server after every Gathering score save (see scanScoreAlerts).
        if (inputType === 'strokes' && /^gathering:\d+$/.test(event_name)) {
          const scan = scanScoreAlerts(env, event_name).catch(e => console.warn('Score alert scan failed:', e && e.message));
          if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(scan); else await scan;
        }
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving scorecard: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/hole-final { event_name: 'gathering:<id>', hole, players: [names] } — the scorer's phone says this hole is done for these players
    // (Next was tapped with every score in). Birdie / eagle / albatross alerts for the hole are only announced once it is final.
    if (request.method === 'POST' && url.pathname === '/bfe/hole-final') {
      try {
        let b; try { b = await request.json(); } catch (e) { return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } }); }
        const ev = String(b.event_name || ''), hole = Math.trunc(Number(b.hole)), ps = (Array.isArray(b.players) ? b.players : []).map(x => String(x || '').trim().toLowerCase()).filter(Boolean).slice(0, 12);
        if (!/^gathering:\d+$/.test(ev) || !(hole >= 1 && hole <= 18) || !ps.length) return new Response(JSON.stringify({ error: 'event_name (gathering:<id>), hole (1-18) and players are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        await ensureHoleFinalTable(env);
        for (const p of ps) await env.DB.prepare(`INSERT OR IGNORE INTO bfe_hole_final (event_name, hole, player_lc, created_at) VALUES (?, ?, ?, datetime('now'))`).bind(ev, hole, p).run();
        const scan = scanScoreAlerts(env, ev).catch(e => console.warn('Score alert scan failed:', e && e.message));
        if (ctx && typeof ctx.waitUntil === 'function') ctx.waitUntil(scan); else await scan;
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) { return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } }); }
    }

    // v4.112.0 — where each player's group REALLY started (a shotgun that went off from other holes than planned). The scorer's "Change start" used to live
    // only on that phone, so Close, the Turkey run and the coin-marker reminders never knew. POST { event, hole, players: [names] } (anyone who is scoring),
    // GET ?event=gathering:<id> -> { starts: { 'player lowercased': hole } }. The table creates itself, like the alerts table; nothing to migrate.
    if (url.pathname === '/bfe/start-holes' && (request.method === 'POST' || request.method === 'GET')) {
      const jr = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bfe_start_holes (event_name TEXT NOT NULL, player_lc TEXT NOT NULL, start_hole INTEGER NOT NULL, updated_at TEXT, PRIMARY KEY (event_name, player_lc))`).run();
        if (request.method === 'GET') {
          const ev = url.searchParams.get('event') || '';
          if (!ev) return jr({ error: 'event is required' }, 400);
          const { results } = await env.DB.prepare(`SELECT player_lc, start_hole FROM bfe_start_holes WHERE event_name = ?`).bind(ev).all();
          const starts = {}; (results || []).forEach(r => { starts[r.player_lc] = r.start_hole; });
          return jr({ ok: true, starts });
        }
        let body; try { body = await request.json(); } catch (e) { return jr({ error: 'Invalid JSON' }, 400); }
        const ev = String((body && body.event) || '').trim(), hole = Number(body && body.hole), players = Array.isArray(body && body.players) ? body.players : [];
        if (!ev || !(hole >= 1 && hole <= 18) || !players.length || players.length > 12) return jr({ error: 'event, hole (1-18) and players (1-12) are required' }, 400);
        for (const nm of players) {
          const lc = String(nm || '').trim().toLowerCase(); if (!lc) continue;
          await env.DB.prepare(`INSERT INTO bfe_start_holes (event_name, player_lc, start_hole, updated_at) VALUES (?, ?, ?, datetime('now')) ON CONFLICT(event_name, player_lc) DO UPDATE SET start_hole = excluded.start_hole, updated_at = excluded.updated_at`).bind(ev, lc, hole).run();
        }
        return jr({ ok: true });
      } catch (e) { return jr({ error: String(e && e.message || e) }, 500); }
    }
    // GET /bfe/score-alerts?event=gathering:<id> — what the automatic alerts did for a round: sent, failed (and why), when.
    if (request.method === 'GET' && url.pathname === '/bfe/score-alerts') {
      try {
        await ensureScoreAlertsTable(env);
        const ev = url.searchParams.get('event') || '';
        const { results } = await env.DB.prepare(`SELECT hole, label, kind, status, attempts, pushed, error, created_at, sent_at FROM bfe_score_alerts WHERE event_name = ? ORDER BY created_at, hole`).bind(ev).all();
        // Why nothing fired: the same gates scanScoreAlerts applies, read-only (nothing is sent).
        let why = null;
        try {
          const gm = /^gathering:(\d+)$/.exec(ev);
          const pj = t => { try { return t ? JSON.parse(t) : null; } catch (e) { return null; } };
          if (!gm) why = { gate: 'not a gathering round', fix: 'event must look like gathering:<id>' };
          else {
            const row = await env.DB.prepare(`SELECT games, game_configs FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gm[1]).first();
            const games = row ? (pj(row.games) || []) : null, gcfg = row ? (pj(row.game_configs) || {}) : {};
            const { results: cards } = await env.DB.prepare(`SELECT player, marks, input_type FROM bfe_scorecards WHERE event_name = ?`).bind(ev).all();
            const withMarks = (cards || []).filter(c => { const m = pj(c.marks); return Array.isArray(m) && m.length === 18; });
            const good = withMarks.reduce((n, c) => n + pj(c.marks).filter(x => ALERT_KINDS[x]).length, 0);
            why = { games, birdie_alerts: gcfg.birdie_alerts === false ? 'off' : 'on',
              games_config_saved: !!row,
              game_gate_ok: !!games && games.some(g => g === 'scramble' || g === 'skins' || g === 'birdiepay'),
              scorecards: (cards || []).length, scorecards_with_18_marks: withMarks.length, birdie_or_better_marks: good };
            why.verdict = !row ? 'no games config saved for this Gathering'
              : !why.game_gate_ok ? 'skipped: the games do not include scramble, skins or birdie payouts'
              : why.birdie_alerts === 'off' ? 'skipped: alerts switched off'
              : !withMarks.length ? 'no scorecard has marks (the phone had no course pars for this venue, so no marks were computed)'
              : !good ? 'scorecards have marks but no birdie or better yet'
              : (results && results.length ? 'alerts exist, see alerts[]' : 'gates pass and birdie marks exist: the scan did not run or failed');
          }
        } catch (e) { why = { error: String(e.message || e).slice(0, 120) }; }
        return new Response(JSON.stringify({ ok: true, event: ev, alerts: results || [], why }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) { return new Response(JSON.stringify({ error: String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } }); }
    }

    // GET /scorecards?event=<key> or ?player=<name> — same filter shape as
    // the main worker's version. No PIN — self-reported, same openness.
    if (request.method === 'GET' && url.pathname === '/scorecards') {
      try {
        const event  = url.searchParams.get('event');
        const player = url.searchParams.get('player');
        const venue  = url.searchParams.get('venue');
        const input  = url.searchParams.get('input');  // Dev-88 — e.g. input=strokes: My History must never show Wally Cup points as strokes
        let sql = `SELECT * FROM bfe_scorecards WHERE 1=1`;
        const binds = [];
        if (event)  { sql += ` AND event_name = ?`; binds.push(event); }
        if (input)  { sql += ` AND COALESCE(input_type, 'strokes') = ?`; binds.push(input); }
        if (player) { sql += ` AND player = ?`;      binds.push(player); }
        if (venue)  { sql += ` AND venue = ?`;       binds.push(venue); }
        sql += ` ORDER BY captured_at DESC`;
        const { results } = await env.DB.prepare(sql).bind(...binds).all();
        const scorecards = results.map(r => ({ ...r, holes: JSON.parse(r.holes), marks: r.marks ? JSON.parse(r.marks) : null }));
        return new Response(JSON.stringify({ ok: true, scorecards }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /scorecards/:id — same two-path auth as everything else here.
    if (request.method === 'DELETE' && url.pathname.startsWith('/scorecards/')) {
      try {
        const scId        = url.pathname.split('/scorecards/')[1];
        const pin         = url.searchParams.get('pin');
        const requestedBy = url.searchParams.get('requested_by');
        const isAdmin     = String(pin) === '7797';
        const row = await env.DB.prepare(`SELECT player FROM bfe_scorecards WHERE id = ?`).bind(scId).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const norm = s => (s || '').trim().toLowerCase();
        const isOwner = requestedBy && norm(requestedBy) === norm(row.player);
        if (!isAdmin && !isOwner) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        await env.DB.prepare(`DELETE FROM bfe_scorecards WHERE id = ?`).bind(scId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── CttP entries ─────────────────────────────────────────────────────
    // Replaces the Jotform round-trip for the new system. Same shape/trust
    // model as /scorecards on the main worker: no PIN on POST, self-reported,
    // event-scoped by event_name. Deliberately an INSERT, not an upsert —
    // CttP already has a "history trail" concept client-side (multiple
    // players can claim a hole over a round; the leader is just the latest
    // row) — GET returns the full ordered history, client derives the
    // leader from it exactly like it already does with Jotform submissions
    // today; only the data source changes.
    if (request.method === 'POST' && url.pathname === '/cttp') {
      let body;
      try { body = await request.json(); } catch(e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, hole, player, dist } = body;
      if (!event_name || !hole || !player) {
        return new Response(JSON.stringify({ error: 'event_name, hole, and player are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const result = await env.DB.prepare(
          `INSERT INTO bfe_cttp_entries (event_name, hole, player, dist, captured_at) VALUES (?, ?, ?, ?, datetime('now'))`
        ).bind(event_name, hole, player, (dist !== undefined && dist !== null) ? dist : null).run();
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving CttP entry: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /cttp?event=<name> (full history) or &hole=<n> (one hole) — mirrors
    // GET /scorecards' filter shape. No PIN — same openness as self-reported data.
    if (request.method === 'GET' && url.pathname === '/cttp') {
      try {
        const event = url.searchParams.get('event');
        const hole  = url.searchParams.get('hole');
        let sql = `SELECT * FROM bfe_cttp_entries WHERE 1=1`;
        const binds = [];
        if (event) { sql += ` AND event_name = ?`; binds.push(event); }
        if (hole)  { sql += ` AND hole = ?`;        binds.push(hole); }
        sql += ` ORDER BY captured_at ASC`;
        const { results } = await env.DB.prepare(sql).bind(...binds).all();
        return new Response(JSON.stringify({ ok: true, entries: results }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /cttp/:id — same two-path auth as the main worker's DELETE
    // /scorecards/:id: ?pin=7797 (any), or ?requested_by=<name> matching the
    // entry's own player. Feeds the existing CttP "Undo" flow — today it
    // deletes the Jotform submission; wired to this route, it deletes the row.
    if (request.method === 'DELETE' && url.pathname.startsWith('/cttp/')) {
      try {
        const entryId     = url.pathname.split('/cttp/')[1];
        const pin         = url.searchParams.get('pin');
        const requestedBy = url.searchParams.get('requested_by');
        const isAdmin     = String(pin) === '7797';

        const row = await env.DB.prepare(`SELECT player FROM bfe_cttp_entries WHERE id = ?`).bind(entryId).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const norm = s => (s || '').trim().toLowerCase();
        const isOwner = requestedBy && norm(requestedBy) === norm(row.player);
        if (!isAdmin && !isOwner) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        await env.DB.prepare(`DELETE FROM bfe_cttp_entries WHERE id = ?`).bind(entryId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Event config ─────────────────────────────────────────────────────
    // What the BFE Host Admin Panel's Setup screen saves and loads: the
    // fully-assembled event config JSON (roster + rounds + venues + payout,
    // the exact shape buildWallyCupEventConfig produces in bf_setup.js).
    // One row per event_name, upserted — Setup is expected to be revisited
    // and re-saved as a Host works through it, not a one-shot write.
    //
    // POST is PIN-gated: unlike Scorecards/CttP (self-reported by players,
    // low stakes if wrong), this is the Host's event definition — quotas,
    // tee policy, payout plan — everything downstream reads from it, so it
    // gets the same admin-only bar as the destructive DELETE routes above.
    if (request.method === 'POST' && url.pathname === '/bfe/event-config') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, config, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!event_name || !config || typeof config !== 'object') {
        return new Response(JSON.stringify({ error: 'event_name and config (object) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const result = await env.DB.prepare(
          `INSERT INTO bfe_event_config (event_name, config, updated_at)
           VALUES (?, ?, datetime('now'))
           ON CONFLICT(event_name) DO UPDATE SET
             config = excluded.config, updated_at = excluded.updated_at`
        ).bind(event_name, JSON.stringify(config)).run();
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving event config: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/event-config?event=<name> — no PIN. Live Panel, results pages,
    // and players' own clients all need to read event metadata (round list,
    // venues, quotas) without an admin PIN; nothing sensitive lives here that
    // isn't already visible to participants during the event itself.
    if (request.method === 'GET' && url.pathname === '/bfe/event-config') {
      try {
        const event = url.searchParams.get('event');
        if (!event) {
          return new Response(JSON.stringify({ error: 'event query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const row = await env.DB.prepare(`SELECT * FROM bfe_event_config WHERE event_name = ?`).bind(event).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        return new Response(JSON.stringify({ ok: true, event_name: row.event_name, config: JSON.parse(row.config), updated_at: row.updated_at }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /bfe/event-config/:event_name — PIN-gated, same admin bar as the
    // POST. Lets a Host tear down and rebuild a config during Setup iteration
    // without leaving a stale row behind under the same event_name.
    if (request.method === 'DELETE' && url.pathname.startsWith('/bfe/event-config/')) {
      try {
        const eventName = decodeURIComponent(url.pathname.split('/bfe/event-config/')[1]);
        const pin = url.searchParams.get('pin');
        if (String(pin) !== '7797') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        await env.DB.prepare(`DELETE FROM bfe_event_config WHERE event_name = ?`).bind(eventName).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── BF Cup (Dev-95) ─────────────────────────────────────────────────
    // One JSON document per Cup event: sides, points rule, rounds with their segments, and the matches the captains
    // pick (spec §13.12). The shape is checked by BFEngine.cupValidate in the browser; the Worker only checks it is
    // two sides and an array of rounds, then stores it. The table is created on first use, so there is no D1 step.
    //   GET    /bfe/cup?event=<name>            no PIN (players read the board and their match)
    //   POST   /bfe/cup {event_name, config, pin}   PIN-gated (global PIN, or that Cup's own host_code), upsert (the selection tool re-saves the whole document); only the global PIN creates a Cup or sets host_code
    //   DELETE /bfe/cup?event=<name>&pin=       PIN-gated
    //   Captain access: config.access = {A:'CODE', B:'CODE'} is stored with the document but NEVER returned to the public;
    //   GET with &pin= includes it (host), GET with &cap=<code> adds `you` (the captain's side) and 403s on a bad code.
    //   POST /bfe/cup/act {event_name, code, action:'pick', player}  a captain takes a player when it is his side's turn.
    //   POST /bfe/cup/act {…, action:'pair_set', pairs:[[a,b],…]}  a captain saves his Saturday pairs (any partial list); 'pair_lock' locks them
    //   (everyone paired, one odd man out allowed); 'pair_unlock' reopens them only while the other captain has not locked.
    //   POST /bfe/cup/act {…, action:'signoff'|'unsign'}  a captain signs off on the finished teams (or takes it back); both signed = the teams lock.
    //   POST /bfe/cup/act {…, action:'order', stage:'draft'|'matchup', choice:'start'|'defer'|'toss'}  the captain in control chooses who goes first.
    //   POST /bfe/cup/act {…, action:'match_pick', pair:[a,b]}  the Saturday matchup draw: "put up and respond", alternating (BFEngine.cupMatchupView is the
    //   browser twin). The commissioner starts it by saving config.matchup = {started, first, log:[]}; when the last pick lands the matches are written
    //   into the pairs round (rounds[i].matches).
    //   POST /bfe/cup/act {…, action:'ctp', round, hole, claim, dist?}  anyone playing in the round (or a captain/host) sets who is closest to the pin on a CTP hole of that round's games (claim '' clears it).
    //   POST /bfe/cup/act {…, action:'money_close', round, payout, pin} / 'money_reopen'  the HOST freezes a round's computed payout into rounds[i].payout (BFEngine.cupMoneyView) or reopens it.
    //   GET /bfe/cup-live[?player=<name>]   the Cup events whose selection is open (draft, pairs, matchup draw; practice copies excluded) for the app card;
    //   with ?player= naming a captain, his own captain code comes back (cap_code) so the app can open his screen in one tap.
    // Saturday pairs (BFEngine.cupPairsVisible is the browser twin): a side's pairs are private to that captain and the commissioner
    // until both captains have locked; everyone else only learns whether each side has locked and how many pairs it made.
    // Phase markers (BFE timeline backbone): the Cup record keeps WHEN each phase really began, stamped by the server the moment the state changes
    // (not guessed later from photo times). cfg.phases = { selection_open, selection_locked, draw_open, draw_done } as ISO times. Idempotent: an existing
    // marker keeps its time, and a marker whose state was reset (Start over, Restart the draw) is cleared. Round open/close markers join when the live panel lands.
    const cupStampPhases = (cfg) => {
      const now = new Date().toISOString(), ph = Object.assign({}, cfg.phases || {});
      const d = cfg.draft || {}, m = cfg.matchup || {};
      const sg = cfg.singles || {};
      const want = { selection_open: !!d.started, selection_locked: !!d.locked, draw_open: !!m.started, draw_done: !!m.done, singles_open: !!sg.started, singles_done: !!sg.done };
      Object.keys(want).forEach(k => { if (want[k]) { if (!ph[k]) ph[k] = now; } else delete ph[k]; });
      cfg.phases = ph;
      return cfg;
    };
    // Per-event host code (Dev-97): the Cup record keeps a private `host_code` (never in the public document, like the captain codes). The host runs the Cup
    // with it instead of the global PIN; 7797 stays as the commissioner override. Only the global PIN creates a Cup or sets/changes the code.
    const cupIsHost = (cfgObj, pin) => String(pin) === '7797' || (!!cfgObj && typeof cfgObj.host_code === 'string' && cfgObj.host_code.length >= 4 && String(pin) === cfgObj.host_code);
    const cupPublic = (cfgObj, viewerSide) => {
      const c = Object.assign({}, cfgObj); delete c.access; delete c.host_code;
      if (c.pairs) {
        const keys = (c.sides || []).map(sd => sd.key);
        const open = keys.length === 2 && keys.every(k => c.pairs[k] && c.pairs[k].locked === true);
        const out = {};
        Object.keys(c.pairs).forEach(k => { const pr = c.pairs[k] || {}; out[k] = (open || k === viewerSide) ? pr : { locked: pr.locked === true, count: (pr.list || []).length }; });
        c.pairs = out;
      }
      return c;
    };
    if (url.pathname === '/bfe/cup-live' && request.method === 'GET') {
      const J = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bfe_cup (event_name TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT)`).run();
        const { results } = await env.DB.prepare(`SELECT event_name, config, updated_at FROM bfe_cup ORDER BY updated_at DESC LIMIT 20`).all();
        // ?player=<name>: the app says who is looking. If that name is a side's captain, his own captain code comes back so the app can open
        // his captain screen with one tap (nobody has to copy a link). Like the app's other non-commissioner actions this trusts the name the
        // app sends; it is a friends' event, and the commissioner can still undo anything.
        const me = String(url.searchParams.get('player') || '').trim().toLowerCase();
        const live = [];
        for (const r of results) {
          if (/\(practice\)$/.test(r.event_name)) continue;
          let c; try { c = JSON.parse(r.config); } catch (e) { continue; }
          if (!c.draft || !c.draft.started || c.hide_card) continue;
          // phase: the draft, then the captains building pairs, then the matchup draw, then done
          const pk = c.pairs || {}, keys = (c.sides || []).map(sd => sd.key);
          const phase = !c.draft.locked ? 'draft' : ((c.singles && c.singles.started && !c.singles.done) || (c.matchup && c.matchup.done && c.results && Object.keys(c.results).length && !(c.singles && c.singles.done))) ? 'singles' : (c.matchup && c.matchup.done) ? 'set' : (c.matchup && c.matchup.started) ? 'matchups' : 'pairs';
          const ev = { event_name: r.event_name, updated_at: r.updated_at, locked: !!c.draft.locked, picks: (c.draft.picks || []).length, total: (c.draft.pool || []).length, phase,
            pairs_locked: keys.filter(k => pk[k] && pk[k].locked).length, matchup_steps: c.matchup ? (c.matchup.log || []).length : 0 };
          if (me) { const side = (c.sides || []).find(sd => sd.captain && String(sd.captain).trim().toLowerCase() === me); if (side && c.access && c.access[side.key]) { ev.cap_code = c.access[side.key]; ev.cap_side = side.name || side.key; } }
          live.push(ev);
        }
        return J({ ok: true, events: live });
      } catch (e) { return J({ error: 'Database error: ' + String(e.message || e) }, 500); }
    }
    if (url.pathname === '/bfe/cup/act' && request.method === 'POST') {
      const J = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      try {
        let body; try { body = await request.json(); } catch (e) { return J({ error: 'Invalid JSON' }, 400); }
        const row = await env.DB.prepare(`SELECT * FROM bfe_cup WHERE event_name = ?`).bind(String(body.event_name || '')).first();
        if (!row) return J({ error: 'Not found' }, 404);
        const cfgObj = JSON.parse(row.config);
        const acc = cfgObj.access || {};
        const norm = v => String(v == null ? '' : v).trim().toLowerCase();
        if (body.action === 'score' || body.action === 'clear_hole' || body.action === 'drive' || body.action === 'round_end' || body.action === 'round_reopen' || body.action === 'match_close' || body.action === 'match_reopen' || body.action === 'ctp' || body.action === 'money_close' || body.action === 'money_reopen' || body.action === 'noshow' || body.action === 'noshow_undo' || body.action === 'mulligan') {
          // Live scoring (trust model, like the rest of the app): anyone playing in the match can post its hole scores; a captain code or the PIN works too.
          const rd = (cfgObj.rounds || []).find(r => r.key === body.round);
          if (!rd) return J({ error: 'Unknown round' }, 404);
          const capOk = Object.keys(acc).some(k => body.code && String(acc[k]) === String(body.code)) || cupIsHost(cfgObj, body.pin);
          cfgObj.scores = cfgObj.scores || {};
          const ph = cfgObj.phases = cfgObj.phases || {}, now = new Date().toISOString();
          // Cup games and money (Dev-98, spec §13.15). The games themselves are the round's Round Config (rd.games, set in BFE-A); these actions only record
          // what players see on the course (closest to the pin) and let the HOST freeze or reopen a round's payout (the page computes it with BFEngine).
          if (body.action === 'ctp') {
            const ga = rd.games && Array.isArray(rd.games.addons) ? rd.games.addons.find(a => a && a.id === 'cttp') : null;
            if (!ga) return J({ error: 'This round has no closest-to-the-pin game' }, 409);
            if (rd.payout) return J({ error: 'The money for this round is closed. The host reopens it first.' }, 409);
            const roundPlayers = []; (rd.matches || []).forEach(mm => mm.sides.forEach(sd => sd.players.forEach(p => roundPlayers.push(p))));
            if (!capOk && !roundPlayers.some(p => norm(p) === norm(body.player))) return J({ error: 'Only someone playing in this round can set closest to the pin' }, 403);
            const pars = cfgObj.handicap && Array.isArray(cfgObj.handicap.pars) ? cfgObj.handicap.pars : [];
            const ctpHoles = Array.isArray(ga.holes) ? ga.holes.map(Number) : pars.map((pr, i) => (Number(pr) === 3 ? i + 1 : null)).filter(Boolean);
            const ch = Number(body.hole);
            if (!(Number.isInteger(ch) && ctpHoles.includes(ch))) return J({ error: 'Hole ' + body.hole + ' is not a closest-to-the-pin hole' }, 400);
            cfgObj.ctp = cfgObj.ctp || {}; const cr = cfgObj.ctp[rd.key] = cfgObj.ctp[rd.key] || {};
            const claim = String(body.claim == null ? '' : body.claim).trim();
            if (!claim) delete cr[String(ch)];
            else {
              const cname = roundPlayers.find(p => norm(p) === norm(claim));
              if (!cname) return J({ error: 'That player is not in this round' }, 400);
              const dist = String(body.dist == null ? '' : body.dist).trim().slice(0, 20);
              cr[String(ch)] = Object.assign({ player: cname }, dist ? { dist } : {}, { by: String(body.player || (capOk ? 'host' : '')).slice(0, 60), at: now });
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          // One player did not show (Brian, 2026-11-05, BFEngine.cupWalkover / cupMulligans). The HOST takes him out of his match before tee-off: he leaves his side's players,
          // sd.away keeps his name, match.noshow holds the rules. A pair then plays one player (mulligans on the Fourball nine); in singles the other player plays a gross target.
          if (body.action === 'noshow' || body.action === 'noshow_undo') {
            if (!cupIsHost(cfgObj, body.pin)) return J({ error: 'Only the host can mark a no-show' }, 403);
            const hasScores = mk => { const sc = ((cfgObj.scores || {})[rd.key] || {})[mk]; return !!(sc && sc.h && Object.keys(sc.h).length); };
            if (body.action === 'noshow') {
              const who = String(body.who == null ? '' : body.who).trim();
              const mm = (rd.matches || []).find(x => x.sides.some(sd => sd.players.some(p => norm(p) === norm(who))));
              if (!mm) return J({ error: 'That player is not in a match this round' }, 404);
              if (mm.noshow) return J({ error: 'This match already has a no-show. One per match.' }, 409);
              if (hasScores(mm.key)) return J({ error: 'This match already has scores. Clear them first.' }, 409);
              const sd = mm.sides.find(x => x.players.some(p => norm(p) === norm(who)));
              const idx = sd.players.findIndex(p => norm(p) === norm(who)), name = sd.players[idx];
              const singles = mm.sides.every(x => x.players.length === 1);
              const ns = { player: name, side: sd.side, idx, at: now, by: 'host' };
              if (singles) {
                const win = Number(body.win), half = Number(body.half);
                if (!(Number.isInteger(win) && Number.isInteger(half) && win >= 40 && half >= win && half <= 150)) return J({ error: 'A singles no-show needs a target: the score that wins and the highest score that halves' }, 400);
                ns.win = win; ns.half = half;
              } else {
                const mu = body.mulligans == null ? 3 : Number(body.mulligans);
                if (!(Number.isInteger(mu) && mu >= 0 && mu <= 9)) return J({ error: 'Mulligans must be a whole number from 0 to 9' }, 400);
                ns.mulligans = mu; ns.used = {};
              }
              sd.players.splice(idx, 1); sd.away = (sd.away || []).concat(name); mm.noshow = ns;
            } else {
              const mm = (rd.matches || []).find(x => x.key === body.match);
              if (!mm || !mm.noshow) return J({ error: 'There is no no-show in that match' }, 404);
              if (hasScores(mm.key)) return J({ error: 'This match already has scores. Clear them first.' }, 409);
              const sd = mm.sides.find(x => x.side === mm.noshow.side);
              if (sd) { sd.players.splice(Math.min(Math.max(0, Number(mm.noshow.idx) || 0), sd.players.length), 0, mm.noshow.player); sd.away = (sd.away || []).filter(n => norm(n) !== norm(mm.noshow.player)); if (!sd.away.length) delete sd.away; }
              delete mm.noshow;
              if (cfgObj.drives && cfgObj.drives[rd.key]) delete cfgObj.drives[rd.key][mm.key];
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          if (body.action === 'money_close' || body.action === 'money_reopen') {
            if (!cupIsHost(cfgObj, body.pin)) return J({ error: 'Only the host can close or reopen the money' }, 403);
            if (!rd.games) return J({ error: 'This round has no games' }, 409);
            if (body.action === 'money_reopen') delete rd.payout;
            else {
              const pay = body.payout;
              if (!pay || typeof pay !== 'object' || !Array.isArray(pay.payouts) || !Number.isFinite(Number(pay.total_pot))) return J({ error: 'A payout result is required' }, 400);
              rd.payout = Object.assign({}, pay, { closed_at: now, closed_by: 'host' });
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          if (body.action === 'match_close' || body.action === 'match_reopen') {
            // Only the host or a captain closes a match by hand (a concession, a match stopped early); players just keep entering scores.
            if (!capOk) return J({ error: 'Only the host or a captain can close a match' }, 403);
            const mm = (rd.matches || []).find(x => x.key === body.match);
            if (!mm) return J({ error: 'Unknown match' }, 404);
            cfgObj.closed = cfgObj.closed || {}; cfgObj.closed[rd.key] = cfgObj.closed[rd.key] || {};
            if (body.action === 'match_reopen') delete cfgObj.closed[rd.key][mm.key];
            else {
              if (!['standing', 'concede', 'halve'].includes(body.how)) return J({ error: 'Close it as it stands, conceded, or halved' }, 400);
              const sd = (cfgObj.sides || []).map(x => x.key);
              if (body.how === 'concede' && !sd.includes(body.side)) return J({ error: 'Say which side conceded' }, 400);
              cfgObj.closed[rd.key][mm.key] = { how: body.how, side: body.how === 'concede' ? body.side : undefined, by: String(body.player || (cupIsHost(cfgObj, body.pin) ? 'host' : 'captain')).slice(0, 60), at: now };
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          if (body.action === 'round_reopen' && !capOk) return J({ error: 'Only the host or a captain can reopen a round' }, 403);
          if (body.action === 'round_end' || body.action === 'round_reopen') {
            if (!capOk && !(rd.matches || []).some(m => m.sides.some(sd => sd.players.some(p => norm(p) === norm(body.player))))) return J({ error: 'Only someone playing in this round can do that' }, 403);
            if (body.action === 'round_end') {
              if (!ph['round_' + rd.key + '_end']) ph['round_' + rd.key + '_end'] = now;
              // the finisher's page posts the round's points (it runs the same engine as the scoreboard); the singles draw reads them to see who lost
              const pts = body.points && typeof body.points === 'object' ? body.points : null, ks = (cfgObj.sides || []).map(sd => sd.key);
              if (pts && ks.length === 2 && ks.every(k => Number.isFinite(Number(pts[k])))) { cfgObj.results = cfgObj.results || {}; cfgObj.results[rd.key] = { points: { [ks[0]]: Number(pts[ks[0]]), [ks[1]]: Number(pts[ks[1]]) }, at: now, by: String(body.player || (capOk ? 'host' : '')).slice(0, 60) }; }
            } else { delete ph['round_' + rd.key + '_end']; if (cfgObj.results) delete cfgObj.results[rd.key]; }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          const m = (rd.matches || []).find(x => x.key === body.match);
          if (!m) return J({ error: 'Unknown match' }, 404);
          const members = [].concat(...m.sides.map(sd => sd.players));
          // the foursome plays together: in singles two matches share a group, and anyone in the group may score either match (BFEngine.cupGroupsOf)
          const f0 = ((rd.segments || [])[0] || {}).format, per = rd.groupSize > 0 ? Math.floor(rd.groupSize) : (f0 === 'singles' ? 2 : 1);
          const mi = (rd.matches || []).findIndex(x => x.key === m.key), g0 = mi - (mi % per);
          const groupPlayers = [].concat(...(rd.matches || []).slice(g0, g0 + per).map(x => [].concat(...x.sides.map(sd => sd.players))));
          if (!capOk && !groupPlayers.some(p => norm(p) === norm(body.player))) return J({ error: 'Only the four playing in this group can score it' }, 403);
          const hole = Number(body.hole), maxHole = Math.max(0, ...(rd.segments || []).map(sg => Number(sg.to) || 0));
          if (!(Number.isInteger(hole) && hole >= 1 && hole <= maxHole)) return J({ error: 'Hole must be 1 to ' + maxHole }, 400);
          if (body.action === 'mulligan') {
            // The lone player's mulligans on the Fourball nine: a tally (one per hole, no more than the match allows). Same trust as scoring.
            const ns = m.noshow;
            if (!ns || !(Number(ns.mulligans) > 0)) return J({ error: 'This match has no mulligans' }, 409);
            const seg = (rd.segments || []).find(sg => sg.format === 'bestball' && hole >= Number(sg.from) && hole <= Number(sg.to));
            if (!seg) return J({ error: 'Mulligans are for the Fourball holes only' }, 400);
            if (((cfgObj.closed || {})[rd.key] || {})[m.key] && !capOk) return J({ error: 'This match is closed. A captain reopens it first.' }, 409);
            ns.used = ns.used || {};
            if (body.on === false || body.on === 'false') delete ns.used[String(hole)];
            else if (!ns.used[String(hole)]) {
              if (Object.keys(ns.used).length >= Number(ns.mulligans)) return J({ error: 'No mulligans left' }, 409);
              ns.used[String(hole)] = true;
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          if (body.action === 'drive') {
            // Greensomes: whose drive the pair used on a hole (BFEngine.cupDriveStatus keeps the tally). Same trust model as scoring: anyone in the group, a captain or the host.
            const seg = (rd.segments || []).find(sg => sg.format === 'altshot' && hole >= Number(sg.from) && hole <= Number(sg.to));
            if (!seg) return J({ error: 'Hole ' + hole + ' is not a Greensomes hole' }, 400);
            if (((cfgObj.closed || {})[rd.key] || {})[m.key] && !capOk) return J({ error: 'This match is closed. A captain reopens it first.' }, 409);
            cfgObj.drives = cfgObj.drives || {}; const dr = cfgObj.drives[rd.key] = cfgObj.drives[rd.key] || {}; const dm = dr[m.key] = dr[m.key] || {};
            // one record per team per hole: dm[hole] = { <sideKey>: {player, by, at} }, so both teams in a match can mark their own drive
            const who = String(body.drive == null ? '' : body.drive).trim();
            if (!who) {
              const sk = String(body.side || '');
              if (!m.sides.some(sd => String(sd.side) === sk)) return J({ error: 'Say which team to clear' }, 400);
              if (dm[String(hole)]) { delete dm[String(hole)][sk]; if (!Object.keys(dm[String(hole)]).length) delete dm[String(hole)]; }
            } else {
              const dn = members.find(p => norm(p) === norm(who));
              if (!dn) return J({ error: who + ' is not in this match' }, 400);
              const dsd = m.sides.find(sd => sd.players.some(p => norm(p) === norm(dn)));
              dm[String(hole)] = dm[String(hole)] || {};
              dm[String(hole)][dsd.side] = { player: dn, by: String(body.player || (capOk ? 'host' : '')).slice(0, 60), at: now };
            }
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          if (body.action === 'clear_hole') {
            // take a saved hole back to empty (a mistaken or test entry): its scores and, on a Greensomes hole, its drives. Same trust as scoring; a closed match needs a captain.
            if (((cfgObj.closed || {})[rd.key] || {})[m.key] && !capOk) return J({ error: 'This match is closed. A captain reopens it first.' }, 409);
            const rs1 = (cfgObj.scores[rd.key] || {})[m.key];
            if (rs1) { ['h', 't', 'by'].forEach(k => { if (rs1[k]) delete rs1[k][String(hole)]; }); }
            const dm1 = ((cfgObj.drives || {})[rd.key] || {})[m.key]; if (dm1) delete dm1[String(hole)];
            await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
            return J({ ok: true, config: cupPublic(cfgObj) });
          }
          const incoming = body.scores && typeof body.scores === 'object' ? body.scores : null;
          if (!incoming) return J({ error: 'scores is required' }, 400);
          const clean = {};
          for (const k of Object.keys(incoming)) {
            const name = members.find(p => norm(p) === norm(k)); const g = Number(incoming[k]);
            if (!name || !Number.isInteger(g) || g < -1 || g > 20) return J({ error: 'Bad score for ' + k }, 400);
            clean[name] = g;
          }
          // -1 = won by concession (no gross). Only valid while every player of the OTHER side is Out (0) in this same save.
          for (const nm of Object.keys(clean)) {
            if (clean[nm] !== -1) continue;
            const mine = (m.sides || []).findIndex(sd => (sd.players || []).some(p => norm(p) === norm(nm)));
            const other = mine < 0 ? null : m.sides[1 - mine];
            const sg = (rd.segments || []).find(x => hole >= Number(x.from) && hole <= Number(x.to));
            const need = other ? (sg && sg.format === 'altshot' ? [other.players[0]] : other.players) : [];
            if (!need.length || !need.every(p => { const kk = Object.keys(clean).find(x => norm(x) === norm(p)); return kk !== undefined && clean[kk] === 0; })) return J({ error: 'A hole is only won by concession when the other side is entirely Out' }, 400);
          }
          if (!Object.keys(clean).length) return J({ error: 'No scores' }, 400);
          const rs = cfgObj.scores[rd.key] = cfgObj.scores[rd.key] || {};
          const ms = rs[m.key] = rs[m.key] || { h: {}, t: {}, by: {} };
          ms.h[String(hole)] = clean; ms.t[String(hole)] = now; ms.by[String(hole)] = String(body.player || (capOk ? 'host' : '')).slice(0, 60);
          // Greensomes: each team's drive travels with the score ({ sideKey: playerName }); a bad entry is ignored, it never blocks the score
          if (body.drives && typeof body.drives === 'object' && (rd.segments || []).some(sg => sg.format === 'altshot' && hole >= Number(sg.from) && hole <= Number(sg.to))) {
            cfgObj.drives = cfgObj.drives || {}; const dr0 = cfgObj.drives[rd.key] = cfgObj.drives[rd.key] || {}; const dm0 = dr0[m.key] = dr0[m.key] || {};
            for (const sd of m.sides) {
              if (!Object.prototype.hasOwnProperty.call(body.drives, sd.side)) continue;
              const dn = sd.players.find(p => norm(p) === norm(body.drives[sd.side]));
              if (dn) { dm0[String(hole)] = dm0[String(hole)] || {}; dm0[String(hole)][sd.side] = { player: dn, by: String(body.player || (capOk ? 'host' : '')).slice(0, 60), at: now }; }
              else if (!String(body.drives[sd.side] || '').trim() && dm0[String(hole)]) { delete dm0[String(hole)][sd.side]; if (!Object.keys(dm0[String(hole)]).length) delete dm0[String(hole)]; }
            }
          }
          if (!ph['round_' + rd.key + '_start']) ph['round_' + rd.key + '_start'] = now;
          // Birdie alerts (Brian, 2026-11-05): on a round that plays skins, a GROSS birdie or better is announced once. Each (hole, player) is flagged the moment it is
          // first seen, so a correction or a re-post never announces twice; the page that posted the score gets the new ones back and sends the push.
          // Off with cfg.birdie_alerts === false. Greensomes holes (one shared ball) are skipped.
          const newBirdies = [];
          {
            const hasSkins = !!(rd.games && Array.isArray(rd.games.addons) && rd.games.addons.some(a => a && a.id === 'skins'));
            const par = Number(((cfgObj.handicap || {}).pars || [])[hole - 1]);
            const sgAt = (rd.segments || []).find(sg => hole >= Number(sg.from) && hole <= Number(sg.to));
            if (hasSkins && cfgObj.birdie_alerts !== false && par >= 3 && sgAt && sgAt.format !== 'altshot') {
              cfgObj.announced = cfgObj.announced || {}; const an = cfgObj.announced[rd.key] = cfgObj.announced[rd.key] || {};
              for (const nm of Object.keys(clean)) {
                const g = clean[nm]; if (!(g >= 1) || g > par - 1) continue;           // 0 = picked up; par or worse is not news
                const k = hole + '|' + norm(nm); if (an[k]) continue;
                const st = par - g >= 3 ? 'Albatross' : par - g === 2 ? 'Eagle' : 'Birdie';
                an[k] = { type: st, at: now }; newBirdies.push({ hole, player: nm, scoreType: st });
              }
            }
          }
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj), birdies: newBirdies });
        }
        const side = Object.keys(acc).find(k => body.code && String(acc[k]) === String(body.code));
        if (!side) return J({ error: 'Unauthorized' }, 403);
        if (body.action === 'pick') {
          const d = cfgObj.draft || {};
          if (!d.started || d.locked) return J({ error: 'The draft is not open' }, 409);
          const keys = (cfgObj.sides || []).map(sd => sd.key);
          if (!keys.includes(d.first)) return J({ error: 'The order has not been chosen yet' }, 409);
          const first = keys.includes(d.first) ? d.first : keys[0], other = keys.find(k => k !== first);
          const caps = new Set((cfgObj.sides || []).map(sd => norm(sd.captain)).filter(Boolean));
          const pool = (d.pool || []).filter(n => !caps.has(norm(n)));
          const picks = d.picks || [];
          if (picks.length >= pool.length) return J({ error: 'Every player is already picked' }, 409);
          const onClock = d.mode === 'alternate' ? (picks.length % 2 ? other : first) : ((((picks.length + 1) >> 1) & 1) ? other : first);
          if (onClock !== side) return J({ error: 'It is not your turn' }, 409);
          const taken = new Set(picks.map(pk => norm(pk.player)));
          const hit = pool.find(n => norm(n) === norm(body.player) && !taken.has(norm(n)));
          if (!hit) return J({ error: String(body.player) + ' is not available' }, 409);
          const newPicks = picks.concat([{ n: picks.length + 1, side, player: hit }]);
          // the last player has only one place to go: the side with the open slot takes him, no pick or confirm needed (twin of BFEngine.cupDraftPick)
          if (newPicks.length === pool.length - 1) {
            const lastP = pool.find(n => !newPicks.some(pk => norm(pk.player) === norm(n)));
            const nextSide = d.mode === 'alternate' ? (newPicks.length % 2 ? other : first) : ((((newPicks.length + 1) >> 1) & 1) ? other : first);
            if (lastP) newPicks.push({ n: newPicks.length + 1, side: nextSide, player: lastP, auto: true });
          }
          cfgObj.draft = Object.assign({}, d, { picks: newPicks });
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        if (body.action === 'order') {
          // The captain in control chooses Start / Defer / Coin toss (twin of BFEngine.cupOrderFirst). stage 'draft': who picks first; stage 'matchup': who puts up first.
          const d = cfgObj.draft || {};
          const keys = (cfgObj.sides || []).map(sd => sd.key);
          const names = {}; (cfgObj.sides || []).forEach(sd => { names[sd.key] = sd.name || sd.key; });
          if (!['start', 'defer', 'toss'].includes(body.choice)) return J({ error: 'Choose start, defer or toss' }, 400);
          let control;
          if (body.stage === 'singles') {
            if (!d.locked) return J({ error: 'The teams are not locked yet' }, 409);
            if (cfgObj.singles && cfgObj.singles.started) return J({ error: 'The singles draw has already started' }, 409);
            const pi = (cfgObj.rounds || []).findIndex(r => { const f = ((r.segments || [])[0] || {}).format; return f === 'bestball' || f === 'altshot'; });
            const res = pi >= 0 && cfgObj.results && cfgObj.results[cfgObj.rounds[pi].key];
            if (!res || !res.points) return J({ error: 'Finish the pairs round first so we know who is in control' }, 409);
            const a = Number(res.points[keys[0]]), b = Number(res.points[keys[1]]);
            control = a === b ? keys.find(k => k !== d.first) : (a < b ? keys[0] : keys[1]);   // the side that lost; a tie goes to the captain who picked second
          } else if (body.stage === 'matchup') {
            if (!d.locked) return J({ error: 'The teams are not locked yet' }, 409);
            if (cfgObj.matchup && cfgObj.matchup.started) return J({ error: 'The matchup draw has already started' }, 409);
            control = keys.find(k => k !== d.first);      // the captain who picked second in the team draft is in control of the next draw
          } else {
            if (!d.started || d.locked) return J({ error: 'The draft is not open' }, 409);
            if (keys.includes(d.first)) return J({ error: 'The order is already set' }, 409);
            control = keys.includes(d.control) ? d.control : null;
          }
          if (!control || control !== side) return J({ error: 'You are not the captain in control' }, 403);
          const other = keys.find(k => k !== control);
          let first, text;
          if (body.choice === 'start') { first = control; text = names[control] + ' chose to go first'; }
          else if (body.choice === 'defer') { first = other; text = names[control] + ' deferred, so ' + names[other] + ' goes first'; }
          else { first = Math.random() < 0.5 ? keys[0] : keys[1]; text = 'Coin toss for ' + names[control] + ': ' + names[first] + ' goes first'; }
          const rec = { stage: body.stage === 'singles' ? 'singles' : body.stage === 'matchup' ? 'matchup' : 'draft', by: control, choice: body.choice, first, text };
          if (rec.stage === 'singles') cfgObj.singles = { started: true, first, log: [], choice: rec };
          else if (rec.stage === 'matchup') cfgObj.matchup = { started: true, first, log: [], choice: rec };
          else cfgObj.draft = Object.assign({}, d, { first, orderChoice: rec });
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        if (body.action === 'signoff' || body.action === 'unsign') {
          // Each captain signs off on the finished teams; when both have, the teams lock themselves (twin of the host's "Lock the teams").
          const d = cfgObj.draft || {};
          if (!d.started || d.locked) return J({ error: 'The draft is not open' }, 409);
          const caps = new Set((cfgObj.sides || []).map(sd => norm(sd.captain)).filter(Boolean));
          const pool = (d.pool || []).filter(n => !caps.has(norm(n)));
          const picks = d.picks || [];
          if (!pool.length || picks.length < pool.length) return J({ error: 'Every player must be picked before you sign off' }, 409);
          const so = Object.assign({}, d.signoff || {});
          if (body.action === 'signoff') so[side] = true; else delete so[side];
          cfgObj.draft = Object.assign({}, d, { signoff: so });
          if ((cfgObj.sides || []).every(sd => so[sd.key])) {
            cfgObj.sides = (cfgObj.sides || []).map(sd => Object.assign({}, sd, { players: (sd.captain ? [sd.captain] : []).concat(picks.filter(pk => pk.side === sd.key).map(pk => pk.player)) }));
            cfgObj.draft.locked = true;
          }
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        if (body.action === 'pair_set' || body.action === 'pair_lock' || body.action === 'pair_unlock') {
          const d = cfgObj.draft || {};
          if (!d.locked) return J({ error: 'The teams are not locked yet' }, 409);
          const mine = (cfgObj.sides || []).find(sd => sd.key === side) || {};
          const roster = Array.isArray(mine.players) ? mine.players : [];
          if (!roster.length) return J({ error: 'Your team has no players' }, 409);
          cfgObj.pairs = cfgObj.pairs || {};
          const cur = cfgObj.pairs[side] || { list: [], locked: false };
          const otherKey = (cfgObj.sides || []).map(sd => sd.key).find(k => k !== side);
          const otherLocked = !!(cfgObj.pairs[otherKey] && cfgObj.pairs[otherKey].locked);
          if (body.action === 'pair_unlock') {
            if (otherLocked) return J({ error: 'Both captains have locked, so only the commissioner can reopen pairs' }, 409);
            cfgObj.pairs[side] = { list: cur.list || [], locked: false };
          } else {
            if (cur.locked) return J({ error: 'Your pairs are locked. Unlock them to change them.' }, 409);
            const canon = new Map(roster.map(n => [norm(n), n]));
            let list = cur.list || [];
            if (body.action === 'pair_set') {
              if (!Array.isArray(body.pairs)) return J({ error: 'pairs must be a list' }, 400);
              const used = new Set(); list = [];
              for (const pr of body.pairs) {
                if (!Array.isArray(pr) || pr.length !== 2) return J({ error: 'Each pair needs exactly two players' }, 400);
                const names = pr.map(n => canon.get(norm(n)));
                if (names.some(n => !n) || norm(names[0]) === norm(names[1])) return J({ error: 'A pair has a player who is not on your team' }, 400);
                if (names.some(n => used.has(norm(n)))) return J({ error: 'A player is in two pairs' }, 400);
                names.forEach(n => used.add(norm(n)));
                list.push(names);
              }
              cfgObj.pairs[side] = { list, locked: false };
            } else {
              const used = new Set(); list.forEach(pr => pr.forEach(n => used.add(norm(n))));
              const left = roster.filter(n => !used.has(norm(n)));
              if (!list.length || !(left.length === 0 || (roster.length % 2 === 1 && left.length === 1))) return J({ error: left.length + ' player(s) still need a partner' }, 409);
              cfgObj.pairs[side] = { list, locked: true };
            }
          }
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        if (body.action === 'singles_pick') {
          // Sunday singles, "put up and respond" with single players (twin of BFEngine.cupSinglesView / cupSinglesPick).
          const sgl = cfgObj.singles;
          if (!sgl || !sgl.started) return J({ error: 'The singles draw has not started' }, 409);
          const keys = (cfgObj.sides || []).map(sd => sd.key);
          const first = keys.includes(sgl.first) ? sgl.first : keys[0], other = keys.find(k => k !== first);
          const roster = {}; keys.forEach(k => { roster[k] = ((cfgObj.sides.find(sd => sd.key === k) || {}).players || []); });
          const N = roster[first].length;
          if (!(N >= 1 && roster[other].length === N)) return J({ error: 'Both teams need the same number of players for singles' }, 409);
          const log = sgl.log || [];
          if (log.length >= 2 * (N - 1)) return J({ error: 'The singles matchups are already set' }, 409);
          const rnd = log.length >> 1, putter = rnd % 2 === 0 ? first : other, responder = putter === first ? other : first;
          const onClock = log.length % 2 === 0 ? putter : responder;
          if (onClock !== side) return J({ error: 'It is not your turn' }, 409);
          const usedBy = k => new Set(log.filter(e => e.side === k).map(e => norm(e.player)));
          const canon = roster[side].find(a => norm(a) === norm(body.player) && !usedBy(side).has(norm(a)));
          if (!canon) return J({ error: 'That player is already in a match' }, 409);
          sgl.log = log.concat([{ n: log.length + 1, side, player: canon }]);
          if (sgl.log.length >= 2 * (N - 1)) {
            const left = {}; keys.forEach(k => { const u = usedBy(k); sgl.log.filter(e => e.side === k).forEach(e => u.add(norm(e.player))); left[k] = roster[k].filter(x => !u.has(norm(x))); });
            const ms = [];
            for (let i = 0; i + 1 < sgl.log.length; i += 2) ms.push([{ side: sgl.log[i].side, players: [sgl.log[i].player] }, { side: sgl.log[i + 1].side, players: [sgl.log[i + 1].player] }]);
            if (left[first].length === 1 && left[other].length === 1) ms.push([{ side: first, players: left[first] }, { side: other, players: left[other] }]);
            const ri = (cfgObj.rounds || []).findIndex(r => ((r.segments || [])[0] || {}).format === 'singles');
            if (ri >= 0) cfgObj.rounds[ri].matches = ms.map((sd, i) => ({ key: 'm' + (i + 1), sides: sd.slice().sort((a, b) => keys.indexOf(a.side) - keys.indexOf(b.side)) }));
            sgl.done = true;
          }
          cfgObj.singles = sgl;
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        if (body.action === 'match_pick') {
          // The matchup draw forms the pairs as they are put up (twin of BFEngine.cupMatchupView / cupMatchupPick).
          const mu = cfgObj.matchup;
          if (!mu || !mu.started) return J({ error: 'The matchup draw has not started' }, 409);
          const keys = (cfgObj.sides || []).map(sd => sd.key);
          const first = keys.includes(mu.first) ? mu.first : keys[0], other = keys.find(k => k !== first);
          const roster = {}; keys.forEach(k => { roster[k] = ((cfgObj.sides.find(sd => sd.key === k) || {}).players || []); });
          const N = roster[first].length;
          if (!(N >= 2 && N % 2 === 0 && roster[other].length === N)) return J({ error: 'Both teams need the same, even number of players to make pairs' }, 409);
          const n = N / 2, log = mu.log || [];
          if (log.length >= 2 * (n - 1)) return J({ error: 'The matchups are already set' }, 409);
          const round = log.length >> 1, putter = round % 2 === 0 ? first : other, responder = putter === first ? other : first;
          const onClock = log.length % 2 === 0 ? putter : responder;
          if (onClock !== side) return J({ error: 'It is not your turn' }, 409);
          const usedBy = k => new Set(log.filter(e => e.side === k).flatMap(e => e.pair.map(norm)));
          const pair = Array.isArray(body.pair) ? body.pair : [];
          if (pair.length !== 2 || norm(pair[0]) === norm(pair[1])) return J({ error: 'A pair is two different players' }, 409);
          const u = usedBy(side);
          const canon = pair.map(x => roster[side].find(a => norm(a) === norm(x) && !u.has(norm(a))));
          if (canon.some(c => !c)) return J({ error: 'Both players must still be unpaired' }, 409);
          mu.log = log.concat([{ n: log.length + 1, side, pair: canon }]);
          if (mu.log.length >= 2 * (n - 1)) {
            const left = {}; keys.forEach(k => { const uk = usedBy(k); mu.log.filter(e => e.side === k).forEach(e => e.pair.forEach(x => uk.add(norm(x)))); left[k] = roster[k].filter(x => !uk.has(norm(x))); });
            const ms = [];
            for (let i = 0; i + 1 < mu.log.length; i += 2) ms.push([{ side: mu.log[i].side, players: mu.log[i].pair }, { side: mu.log[i + 1].side, players: mu.log[i + 1].pair }]);
            if (left[first].length === 2 && left[other].length === 2) ms.push([{ side: first, players: left[first] }, { side: other, players: left[other] }]);
            const ri = (cfgObj.rounds || []).findIndex(r => { const f = ((r.segments || [])[0] || {}).format; return f === 'bestball' || f === 'altshot'; });
            if (ri >= 0) cfgObj.rounds[ri].matches = ms.map((sd, i) => ({ key: 'm' + (i + 1), sides: sd.slice().sort((a, b) => keys.indexOf(a.side) - keys.indexOf(b.side)) }));
            mu.done = true;
          }
          cfgObj.matchup = mu;
          await env.DB.prepare(`UPDATE bfe_cup SET config = ?, updated_at = datetime('now') WHERE event_name = ?`).bind(JSON.stringify(cupStampPhases(cfgObj)), row.event_name).run();
          return J({ ok: true, config: cupPublic(cfgObj, side) });
        }
        return J({ error: 'Unknown action' }, 400);
      } catch (e) { return J({ error: 'Database error: ' + String(e.message || e) }, 500); }
    }
    if (url.pathname === '/bfe/cup') {
      const J = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      try {
        await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bfe_cup (event_name TEXT PRIMARY KEY, config TEXT NOT NULL, updated_at TEXT)`).run();
        if (request.method === 'GET') {
          const event = url.searchParams.get('event');
          if (!event) return J({ error: 'event query param is required' }, 400);
          const row = await env.DB.prepare(`SELECT * FROM bfe_cup WHERE event_name = ?`).bind(event).first();
          if (!row) return J({ error: 'Not found' }, 404);
          const full = JSON.parse(row.config);
          const capCode = url.searchParams.get('cap');
          if (cupIsHost(full, url.searchParams.get('pin'))) return J({ ok: true, event_name: row.event_name, config: full, updated_at: row.updated_at });
          if (capCode) {
            const you = Object.keys(full.access || {}).find(k => String(full.access[k]) === String(capCode));
            if (!you) return J({ error: 'Unauthorized' }, 403);
            return J({ ok: true, event_name: row.event_name, config: cupPublic(full, you), you, updated_at: row.updated_at });
          }
          return J({ ok: true, event_name: row.event_name, config: cupPublic(full), updated_at: row.updated_at });
        }
        if (request.method === 'POST') {
          let body; try { body = await request.json(); } catch (e) { return J({ error: 'Invalid JSON' }, 400); }
          // the global PIN may create or replace any Cup; a host code may only re-save the Cup it belongs to
          const byGlobal = String(body.pin) === '7797';
          if (!byGlobal) {
            const pr = await env.DB.prepare(`SELECT config FROM bfe_cup WHERE event_name = ?`).bind(String(body.event_name || '')).first();
            let pcAuth = null; try { pcAuth = pr ? JSON.parse(pr.config) : null; } catch (e) { pcAuth = null; }
            if (!cupIsHost(pcAuth, body.pin)) return J({ error: 'Unauthorized' }, 403);
          }
          const { event_name, config } = body;
          if (byGlobal && config && typeof config === 'object' && config.host_code != null && config.host_code !== '' && !/^[A-Za-z0-9-]{4,24}$/.test(String(config.host_code))) return J({ error: 'The host code needs 4 to 24 letters, digits or dashes' }, 400);
          if (!event_name || !config || typeof config !== 'object') return J({ error: 'event_name and config (object) are required' }, 400);
          if (!Array.isArray(config.sides) || config.sides.length !== 2 || !Array.isArray(config.rounds)) return J({ error: 'config needs two sides and a rounds array' }, 400);
          // the public document never carries the captain codes, so a re-save must not wipe them
          // (the same goes for the captains' Saturday pairs: a page that never loaded them must not erase them)
          { const prev = await env.DB.prepare(`SELECT config FROM bfe_cup WHERE event_name = ?`).bind(event_name).first(); if (prev) { try { const pc = JSON.parse(prev.config); if (pc.phases) config.phases = pc.phases; if (pc.scores) config.scores = pc.scores; if (config.singles === undefined && pc.singles) config.singles = pc.singles; if (!config.closed && pc.closed) config.closed = pc.closed; if (!config.results && pc.results) config.results = pc.results; if (!config.access && pc.access) config.access = pc.access; if (!byGlobal) { if (pc.host_code) config.host_code = pc.host_code; else delete config.host_code; } else if (!config.host_code && pc.host_code) config.host_code = pc.host_code; if (!config.pairs && pc.pairs) config.pairs = pc.pairs; if (!config.matchup && pc.matchup) config.matchup = pc.matchup; if (!config.ctp && pc.ctp) config.ctp = pc.ctp; if (!config.drives && pc.drives) config.drives = pc.drives; if (!config.announced && pc.announced) config.announced = pc.announced; if (config.birdie_alerts === undefined && pc.birdie_alerts !== undefined) config.birdie_alerts = pc.birdie_alerts; (config.rounds || []).forEach(r0 => { const o0 = (pc.rounds || []).find(x => x && x.key === r0.key); if (o0 && o0.payout && !r0.payout) r0.payout = o0.payout; }); } catch (e) { /* ignore */ } } }
          // Singles-draw guardrails (Brian, 2026-11-05). Starting or restarting the Sunday draw renumbers the Sunday matches (m1, m2 ...) and scores are stored by that number,
          // so leftover Sunday scores would attach to the wrong players; and the host override must not quietly skip the "Saturday decides who is in control" rule.
          // (config.singles === null is the host's deliberate restart; undefined means the page never loaded it, so the saved one is kept.)
          { const pv = await env.DB.prepare(`SELECT config FROM bfe_cup WHERE event_name = ?`).bind(event_name).first(); let pc2 = null; try { pc2 = pv ? JSON.parse(pv.config) : null; } catch (e) { pc2 = null; }
            if (pc2) {
              const wasOn = !!(pc2.singles && pc2.singles.started), nowOn = !!(config.singles && config.singles.started), fresh = nowOn && !wasOn, reset = wasOn && !nowOn;
              if (fresh || reset) {
                const sri = (config.rounds || []).findIndex(r => ((r.segments || [])[0] || {}).format === 'singles'), sk = sri >= 0 ? config.rounds[sri].key : null;
                const nHoles = sk && config.scores && config.scores[sk] ? Object.values(config.scores[sk]).reduce((a, e) => a + Object.keys((e && e.h) || {}).length, 0) : 0;
                if (fresh && body.override !== true) {
                  const pi = (config.rounds || []).findIndex(r => { const f = ((r.segments || [])[0] || {}).format; return f === 'bestball' || f === 'altshot'; });
                  const res = pi >= 0 && config.results && config.results[config.rounds[pi].key];
                  if (!res || !res.points) return J({ error: 'Saturday is not finished, so nobody has earned control of the singles draw yet. Confirm the host override to start it anyway.', code: 'needs_override' }, 409);
                }
                if (nHoles > 0) {
                  if (body.discard_scores !== true) return J({ error: 'Sunday already has ' + nHoles + ' saved hole score' + (nHoles === 1 ? '' : 's') + '. Starting or restarting the draw would attach them to the wrong matches. Confirm to delete them first.', code: 'sunday_scores', holes: nHoles }, 409);
                  delete config.scores[sk]; if (config.drives) delete config.drives[sk]; if (config.ctp) delete config.ctp[sk]; if (config.results) delete config.results[sk]; if (config.closed) delete config.closed[sk];
                  if (config.phases) { delete config.phases['round_' + sk + '_start']; delete config.phases['round_' + sk + '_end']; }
                }
              }
            } }
          await env.DB.prepare(`INSERT INTO bfe_cup (event_name, config, updated_at) VALUES (?, ?, datetime('now'))
             ON CONFLICT(event_name) DO UPDATE SET config = excluded.config, updated_at = excluded.updated_at`).bind(event_name, JSON.stringify(cupStampPhases(config))).run();
          return J({ ok: true });
        }
        if (request.method === 'DELETE') {
          const event = url.searchParams.get('event');
          if (!event) return J({ error: 'event query param is required' }, 400);
          { const pr = await env.DB.prepare(`SELECT config FROM bfe_cup WHERE event_name = ?`).bind(event).first(); let pcDel = null; try { pcDel = pr ? JSON.parse(pr.config) : null; } catch (e) { pcDel = null; }
            if (!cupIsHost(pcDel, url.searchParams.get('pin'))) return J({ error: 'Unauthorized' }, 403); }
          await env.DB.prepare(`DELETE FROM bfe_cup WHERE event_name = ?`).bind(event).run();
          return J({ ok: true });
        }
      } catch (e) {
        return J({ error: 'Database error on the Cup config: ' + String(e.message || e) }, 500);
      }
    }

    // ── Venue tee catalog ────────────────────────────────────────────────
    // "Last-known-good, adjustable default" (spec §4a) for a venue's tee/
    // slope data — Setup prefills from this when a host picks a venue for a
    // round, but the event's OWN config snapshots its own resolved copy, so
    // a later correction here never rewrites a past event's quotas.
    if (request.method === 'GET' && url.pathname === '/bfe/venue-tee-catalog') {
      try {
        const venueId = url.searchParams.get('venue_id');
        if (!venueId) {
          return new Response(JSON.stringify({ error: 'venue_id query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const row = await env.DB.prepare(`SELECT * FROM bfe_venue_tee_catalog WHERE venue_id = ?`).bind(venueId).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        return new Response(JSON.stringify({ ok: true, venue_id: row.venue_id, venue_name: row.venue_name, tee_catalog: JSON.parse(row.tee_catalog), updated_at: row.updated_at }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/venue-tee-catalog — PIN-gated, same admin bar as event-config
    // saves: this seeds what every future Setup session sees as the default
    // for a venue, so a bad entry here has downstream consequences.
    if (request.method === 'POST' && url.pathname === '/bfe/venue-tee-catalog') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { venue_id, venue_name, tee_catalog, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!venue_id || !tee_catalog || typeof tee_catalog !== 'object') {
        return new Response(JSON.stringify({ error: 'venue_id and tee_catalog (object) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const result = await env.DB.prepare(
          `INSERT INTO bfe_venue_tee_catalog (venue_id, venue_name, tee_catalog, updated_at)
           VALUES (?, ?, ?, datetime('now'))
           ON CONFLICT(venue_id) DO UPDATE SET
             venue_name = excluded.venue_name, tee_catalog = excluded.tee_catalog, updated_at = excluded.updated_at`
        ).bind(venue_id, venue_name || null, JSON.stringify(tee_catalog)).run();
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving tee catalog: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Venue tees (Dev-86 multi-tee redesign) ──────────────────────────
    // Real per-hole data for every tee a venue has in play, replacing the
    // old single flat `pars` array on the main worker's `venues` table for
    // any venue upgraded here. See the bfe_venue_tees schema comment above.

    // GET /bfe/venue-tees?venue_id=X — every stored tee for one venue.
    if (request.method === 'GET' && url.pathname === '/bfe/venue-tees') {
      try {
        const venueId = url.searchParams.get('venue_id');
        if (!venueId) {
          return new Response(JSON.stringify({ error: 'venue_id query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const { results } = await env.DB.prepare(`SELECT * FROM bfe_venue_tees WHERE venue_id = ? ORDER BY tee_name ASC, gender ASC`).bind(venueId).all();
        const tees = (results || []).map(r => ({ ...r, holes: JSON.parse(r.holes), locked: !!r.locked }));
        return new Response(JSON.stringify({ ok: true, venue_id: Number(venueId), tees }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/venue-tees — add or update one tee. PIN-gated, same admin
    // bar as event-config/venue-tee-catalog saves. Body: { venue_id,
    // venue_name, tee_name, gender, course_rating, slope_rating,
    // total_yards, par_total, holes (18x {par,yardage,handicap}),
    // gc_api_course_id, source ('gc_api'|'manual'), force, pin }.
    //
    // Override protection: if a matching row (same venue_id+tee_name+gender)
    // already exists and is locked, this refuses to overwrite it unless
    // force:true is passed — so a GC-API re-fetch never silently clobbers a
    // hand-correction. A 'manual' source save always sets locked=1 on write
    // (a human just told us this data directly); a 'gc_api' source save
    // sets locked=0 unless it's itself overwriting a locked row via force,
    // in which case it stays locked=0 (GC-API data is being restored as the
    // source of truth again).
    if (request.method === 'POST' && url.pathname === '/bfe/venue-tees') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { venue_id, venue_name, tee_name, gender, course_rating, slope_rating, total_yards, par_total, holes, gc_api_course_id, source, force, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!venue_id || !tee_name || !Array.isArray(holes) || holes.length !== 18) {
        return new Response(JSON.stringify({ error: 'venue_id, tee_name, and holes (array of 18) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const teeSource = source === 'manual' ? 'manual' : 'gc_api';
      try {
        const existing = await env.DB.prepare(`SELECT id, locked FROM bfe_venue_tees WHERE venue_id = ? AND tee_name = ? AND gender IS ?`).bind(venue_id, tee_name, gender ?? null).first();
        if (existing && existing.locked && !force) {
          return new Response(JSON.stringify({ error: 'locked', message: `"${tee_name}" has been manually edited here and won't be auto-overwritten. Pass force:true to replace it anyway.` }), { status: 409, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const newLocked = teeSource === 'manual' ? 1 : 0;
        const result = await env.DB.prepare(
          `INSERT INTO bfe_venue_tees (venue_id, venue_name, tee_name, gender, course_rating, slope_rating, total_yards, par_total, holes, gc_api_course_id, source, locked, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(venue_id, tee_name, gender) DO UPDATE SET
             venue_name = excluded.venue_name, course_rating = excluded.course_rating, slope_rating = excluded.slope_rating,
             total_yards = excluded.total_yards, par_total = excluded.par_total, holes = excluded.holes,
             gc_api_course_id = excluded.gc_api_course_id, source = excluded.source, locked = excluded.locked, updated_at = excluded.updated_at`
        ).bind(venue_id, venue_name || null, tee_name, gender || null, course_rating ?? null, slope_rating ?? null, total_yards ?? null, par_total ?? null, JSON.stringify(holes), gc_api_course_id || null, teeSource, newLocked).run();
        return new Response(JSON.stringify({ ok: true, id: existing ? existing.id : result.meta.last_row_id, locked: !!newLocked }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving tee: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /bfe/venue-tees/:id — PIN-gated (pin passed as query param since
    // DELETE bodies are awkward cross-client; same low-stakes tradeoff as
    // other admin-only routes in this file).
    const venueTeeDeleteMatch = url.pathname.match(/^\/bfe\/venue-tees\/(\d+)$/);
    if (request.method === 'DELETE' && venueTeeDeleteMatch) {
      const teeId = venueTeeDeleteMatch[1];
      const pin = url.searchParams.get('pin');
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        await env.DB.prepare(`DELETE FROM bfe_venue_tees WHERE id = ?`).bind(teeId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Gathering games (Dev-86 Phase 1 — lightweight Skins/CTP/BirdieBall) ─
    // See the bfe_gathering_games schema comment above for the full design
    // reasoning. No PIN gate anywhere here — configuring and closing games is
    // the hosting player's own call, same trust level as posting a Note or a
    // Card Score (client-supplied player identity, no server-side ownership
    // re-check against the real gatherings table).
    // Dev-93: derived from the generated schema table (one definition per game in bf_engine.js).
    // Legacy games also keep their own columns (cttp_config etc.); every game is ALSO stored in
    // game_configs, the one generic column a future game needs — no per-game ALTER.
    const VALID_GAMES = Object.keys(GAME_SCHEMAS);

    // ── Event games (v4.9.4) ────────────────────────────────────────────────
    // A non-Gathering event (a "BF Weekend Times" card, which lives in Jotform
    // and has no Gathering row) can still run games: the first Yes player to
    // add games creates a hidden "shadow" row in the shared `gatherings` table
    // and becomes the games host. Everything downstream (config, scorecards
    // keyed 'gathering:<id>', close, payout, My History) then works unchanged.
    // The shadow row has status='event_shadow', so the main Worker's lists,
    // reminders, nudges and auto-repeat (all filtered on status='active') never
    // see it. ONE-TIME MIGRATION (Brian runs it in the D1 console; the routes
    // below say so plainly until it exists):
    //   ALTER TABLE gatherings ADD COLUMN event_ref TEXT;
    //   CREATE UNIQUE INDEX idx_gatherings_event_ref ON gatherings(event_ref);
    // Routes:
    //   GET  /bfe/event-games/shadows
    //        -> { shadows: [{ gathering_id, event_ref, host_id }] }
    //   POST /bfe/event-games/shadow { event_ref, title, event_time, venue, host_id }
    //        -> idempotent get-or-create: { ok, gathering_id, host_id, created }.
    //           First caller wins and is the games host; a later caller gets the
    //           existing row back (and its host_id) instead of a second shadow.
    if (url.pathname === '/bfe/event-games/shadows' || url.pathname === '/bfe/event-games/shadow') {
      const jr = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      const MIGRATE_MSG = 'Event games need a one-time database step first: ALTER TABLE gatherings ADD COLUMN event_ref TEXT; then CREATE UNIQUE INDEX idx_gatherings_event_ref ON gatherings(event_ref);';
      if (request.method === 'GET' && url.pathname === '/bfe/event-games/shadows') {
        try {
          const { results } = await env.DB.prepare(
            `SELECT id AS gathering_id, event_ref, host_id FROM gatherings WHERE event_ref IS NOT NULL AND status = 'event_shadow'`
          ).all();
          return jr({ ok: true, shadows: results || [] });
        } catch (e) {
          return jr({ ok: true, shadows: [] }); // column not migrated yet — no shadows exist
        }
      }
      if (request.method === 'POST' && url.pathname === '/bfe/event-games/shadow') {
        let b;
        try { b = await request.json(); } catch (e) { return jr({ error: 'Invalid JSON' }, 400); }
        const eventRef = String(b.event_ref || '').trim();
        const hostId = String(b.host_id || '').trim();
        const title = String(b.title || '').trim();
        const eventTime = String(b.event_time || '').trim();
        if (!eventRef || !hostId || !title || !eventTime) return jr({ error: 'event_ref, host_id, title and event_time are required' }, 400);
        try {
          const existing = await env.DB.prepare(`SELECT id, host_id FROM gatherings WHERE event_ref = ?`).bind(eventRef).first();
          if (existing) return jr({ ok: true, gathering_id: existing.id, host_id: existing.host_id, created: false });
          await env.DB.prepare(
            `INSERT OR IGNORE INTO gatherings (host_id, title, venue, event_time, size, crew_id, fill_list_enabled, status, holes, event_ref)
             VALUES (?, ?, ?, ?, NULL, NULL, 0, 'event_shadow', 18, ?)`
          ).bind(hostId, title, b.venue ? String(b.venue) : null, eventTime, eventRef).run();
          // Re-read: if two players raced, the unique index let only one insert win.
          const row = await env.DB.prepare(`SELECT id, host_id FROM gatherings WHERE event_ref = ?`).bind(eventRef).first();
          if (!row) return jr({ error: 'Could not create the event games record' }, 500);
          return jr({ ok: true, gathering_id: row.id, host_id: row.host_id, created: row.host_id === hostId });
        } catch (e) {
          const msg = String(e.message || e);
          if (/event_ref/i.test(msg)) return jr({ error: MIGRATE_MSG }, 409);
          return jr({ error: 'Shadow error: ' + msg }, 500);
        }
      }
    }

    // GET /bfe/gathering-games?gathering_id=X -> single config (or null)
    // GET /bfe/gathering-games?host_id=X      -> every config that host owns
    // GET /bfe/gathering-games?status=open    -> every OPEN config, any host
    //   (Task #6 — hasLivePanelSupport's Gathering carve-out needs a single
    //   cheap call ANY player's Home load can use to warm a synchronous
    //   cache, same "pre-warm before first render" lesson the _venues bug
    //   taught: a player who isn't the host still needs to know a Gathering
    //   has gaming active, and host_id= only tells you about your own.)
    if (request.method === 'GET' && url.pathname === '/bfe/gathering-games') {
      try {
        const gatheringId = url.searchParams.get('gathering_id');
        const hostId = url.searchParams.get('host_id');
        const status = url.searchParams.get('status');
        const parseConfigRow = (row) => ({
          ...row,
          games: JSON.parse(row.games),
          allocations: JSON.parse(row.allocations), // deprecated (Dev-86 round 3) — always {} now, kept for shape compat
          cttp_config: row.cttp_config ? JSON.parse(row.cttp_config) : null,
          birdieball_config: row.birdieball_config ? JSON.parse(row.birdieball_config) : null,
          birdiepay_config: row.birdiepay_config ? JSON.parse(row.birdiepay_config) : null,
          handicap_config: row.handicap_config ? JSON.parse(row.handicap_config) : null, // Dev-91 net/gross setup (frozen at save)
          game_configs: row.game_configs ? JSON.parse(row.game_configs) : null, // Dev-93 generic per-game config, keyed by game id
          payout_summary: row.payout_summary ? JSON.parse(row.payout_summary) : null
        });
        if (gatheringId) {
          const row = await env.DB.prepare(`SELECT * FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gatheringId).first();
          const config = row ? parseConfigRow(row) : null;
          return new Response(JSON.stringify({ ok: true, config }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (hostId) {
          const { results } = await env.DB.prepare(`SELECT * FROM bfe_gathering_games WHERE host_id = ?`).bind(hostId).all();
          const configs = (results || []).map(parseConfigRow);
          return new Response(JSON.stringify({ ok: true, configs }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (status && url.searchParams.get('slim') === '1') {
          // v4.9.4 — ids only (no payout snapshots): lets every card know which games exist/closed cheaply.
          const { results } = await env.DB.prepare(`SELECT gathering_id, host_id, status FROM bfe_gathering_games WHERE status = ?`).bind(status).all();
          return new Response(JSON.stringify({ ok: true, configs: results || [] }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (status) {
          const { results } = await env.DB.prepare(`SELECT * FROM bfe_gathering_games WHERE status = ?`).bind(status).all();
          const configs = (results || []).map(parseConfigRow);
          return new Response(JSON.stringify({ ok: true, configs }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        return new Response(JSON.stringify({ error: 'gathering_id, host_id, or status query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/gathering-games — create or update a gathering's games config.
    // Body: { gathering_id, gathering_name, host_id, games: [...], dollar_per_player,
    //         cttp_config: {dollar_per_hole, hole_mode, holes: [n,...]}       -- required iff 'cttp' in games
    //         birdieball_config: {dollar_per_player}                          -- required iff 'birdieball' in games
    //         birdiepay_config: {dollar_per_birdie, pars: [18 ints]}          -- required iff 'birdiepay' in games (Dev-89)
    //         handicap_config: {allowance, skins_basis, birdiepay_basis, players}  -- optional; only stored when a basis is 'net' (Dev-91)
    //       }
    // Dev-86 round 3 (Brian): "BirdieBall should also be a $/player payout,
    // the balance going to Skins." Both CTP and BirdieBall are now fixed-$
    // carve-outs of the SAME dollar_per_player pot, taken out BEFORE Skins —
    // Skins gets whatever's left, no host input needed for it at all. No
    // %-allocation math survives this round — allocations is always stored
    // as {} now (column kept for shape compat, not read by payout calc).
    if (request.method === 'POST' && url.pathname === '/bfe/gathering-games') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { gathering_id, gathering_name, host_id, games, dollar_per_player, cttp_config, birdieball_config, birdiepay_config, handicap_config } = body;
      if (!gathering_id || !host_id) {
        return new Response(JSON.stringify({ error: 'gathering_id and host_id are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!Array.isArray(games) || !games.length || !games.every(g => VALID_GAMES.includes(g))) {
        return new Response(JSON.stringify({ error: `games must be a non-empty array from: ${VALID_GAMES.join(', ')}` }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      // Dev-94: a $0 buy-in is allowed when every selected game can be played without money (Alternate Shot, Match Play).
      const zeroOk = Number(dollar_per_player) === 0 && games.every(g => GAME_SCHEMAS[g] && GAME_SCHEMAS[g].moneyOptional);
      if (!(Number(dollar_per_player) > 0) && !zeroOk) {
        return new Response(JSON.stringify({ error: 'dollar_per_player must be a positive number' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      // Dev-93: every selected game is validated and cleaned by the SAME schema-driven functions the
      // engine uses (generated block above). The effective config of a game is `game_configs[id]` when
      // the client sends it (the generic path, how any new game arrives), else the legacy field the
      // portal still sends (cttp_config, birdieball_config, birdiepay_config; Skins' basis rides on
      // handicap_config.skins_basis).
      const legacyCfg = {
        cttp: cttp_config, birdieball: birdieball_config, birdiepay: birdiepay_config,
        skins: { basis: handicap_config && handicap_config.skins_basis === 'net' ? 'net' : 'gross' }
      };
      const sentCfgs = (body.game_configs && typeof body.game_configs === 'object') ? body.game_configs : {};
      const cleanCfgs = {};
      for (const g of games) {
        const raw = sentCfgs[g] !== undefined ? sentCfgs[g] : legacyCfg[g];
        if (raw !== undefined && raw !== null && typeof raw !== 'object') {
          return new Response(JSON.stringify({ error: `${GAME_SCHEMAS[g].label} settings must be an object` }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const v = validateFields(GAME_SCHEMAS[g].config, raw || {});
        if (!v.ok) {
          return new Response(JSON.stringify({ error: `${GAME_SCHEMAS[g].label}: ${v.errors.join('; ')}` }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        cleanCfgs[g] = cleanFields(GAME_SCHEMAS[g].config, raw || {});
      }
      const cttpConfigToStore = games.includes('cttp') ? cleanCfgs.cttp : null;
      const birdieballConfigToStore = games.includes('birdieball') ? cleanCfgs.birdieball : null;
      const birdiepayConfigToStore = games.includes('birdiepay') ? cleanCfgs.birdiepay : null;
      // v4.9.4 — first writer owns the games. A different player's save must not
      // take over (or reset) another host's config; this matters most for event
      // games, where many Yes players could tap Add Games on the course.
      try {
        const owner = await env.DB.prepare(`SELECT host_id FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gathering_id).first();
        if (owner && owner.host_id && owner.host_id !== host_id) {
          return new Response(JSON.stringify({ error: `Only ${owner.host_id} can change these games` }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
      } catch (e) { /* ownership lookup failing must not block a first-time save */ }
      try {
        const result = await env.DB.prepare(
          `INSERT INTO bfe_gathering_games (gathering_id, gathering_name, host_id, games, dollar_per_player, allocations, cttp_config, birdieball_config, status, updated_at)
           VALUES (?, ?, ?, ?, ?, '{}', ?, ?, 'open', datetime('now'))
           ON CONFLICT(gathering_id) DO UPDATE SET
             gathering_name = excluded.gathering_name, host_id = excluded.host_id, games = excluded.games,
             dollar_per_player = excluded.dollar_per_player, allocations = excluded.allocations,
             cttp_config = excluded.cttp_config, birdieball_config = excluded.birdieball_config,
             status = 'open', payout_summary = NULL, closed_at = NULL, updated_at = excluded.updated_at`
        ).bind(gathering_id, gathering_name || null, host_id, JSON.stringify(games), Number(dollar_per_player), cttpConfigToStore ? JSON.stringify(cttpConfigToStore) : null, birdieballConfigToStore ? JSON.stringify(birdieballConfigToStore) : null).run();
        // Dev-89: birdiepay_config is written in its own statement, NOT in the
        // upsert above, so Skins/CTP/BirdieBall saves keep working even before
        // the additive migration (see the schema comment) has been run. Only a
        // save that actually uses Birdie Payouts needs the column; turning it
        // off clears it best-effort.
        if (birdiepayConfigToStore) {
          try {
            await env.DB.prepare(`UPDATE bfe_gathering_games SET birdiepay_config = ? WHERE gathering_id = ?`)
              .bind(JSON.stringify(birdiepayConfigToStore), gathering_id).run();
          } catch (e) {
            return new Response(JSON.stringify({ error: 'Birdie Payouts needs the birdiepay_config column (run the ALTER TABLE in the Worker schema comment): ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
        } else {
          try { await env.DB.prepare(`UPDATE bfe_gathering_games SET birdiepay_config = NULL WHERE gathering_id = ?`).bind(gathering_id).run(); } catch (e) { /* column not migrated yet — nothing to clear */ }
        }
        // Dev-93: game_configs — the one generic column (JSON keyed by game id). Own statement, like
        // birdiepay_config, so existing saves keep working before the one-time migration; a game with
        // no legacy column of its own (anything added after Dev-93) REQUIRES it and says so plainly.
        const LEGACY_COLUMN_GAMES = ['cttp', 'birdieball', 'birdiepay', 'skins'];
        try {
          await env.DB.prepare(`UPDATE bfe_gathering_games SET game_configs = ? WHERE gathering_id = ?`)
            .bind(JSON.stringify(cleanCfgs), gathering_id).run();
        } catch (e) {
          if (games.some(g => !LEGACY_COLUMN_GAMES.includes(g))) {
            return new Response(JSON.stringify({ error: 'These games need the game_configs column (run the ALTER TABLE in the Worker schema comment): ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
        }
        // Dev-91: handicap_config (net/gross setup) — same own-statement pattern, so
        // gross-only saves never depend on the column. Only a save that actually
        // asks for Net needs it; anything else clears it best-effort.
        const hcc = (handicap_config && typeof handicap_config === 'object') ? handicap_config : null;
        const hcPlayers = hcc && hcc.players && typeof hcc.players === 'object' ? hcc.players : null;
        // v4.13.0 — `ranking: true` stores the strokes too (Net/Gross ranking for fun, games stay gross).
        const hcNet = hcc && (hcc.skins_basis === 'net' || hcc.birdiepay_basis === 'net' || hcc.ranking === true || Object.keys(cleanCfgs).some(g => cleanCfgs[g] && cleanCfgs[g].basis === 'net')); // Dev-93: a Net BestBall (or Dev-94 Alternate Shot / Match Play) needs the per-player strokes too
        if (hcNet) {
          // v4.12.0 — an empty player list is allowed: players whose handicap isn't settled yet are
          // left out and flagged at Close & Calculate (the engine plays a missing net player scratch).
          const bad = !hcPlayers || Object.values(hcPlayers).some(p =>
            !p || !['index', 'given', 'gross'].includes(p.kind) || !Number.isFinite(Number(p.strokes)) ||
            (p.kind !== 'gross' && !(Array.isArray(p.stroke_index) && p.stroke_index.length === 18)));
          if (bad) return new Response(JSON.stringify({ error: 'handicap_config needs every player to have a kind, strokes and (unless no-strokes) an 18-hole stroke_index' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          const clean = {
            allowance: Number.isFinite(Number(hcc.allowance)) ? Number(hcc.allowance) : 95,
            skins_basis: hcc.skins_basis === 'net' ? 'net' : 'gross',
            birdiepay_basis: hcc.birdiepay_basis === 'net' ? 'net' : 'gross',
            ...(hcc.ranking === true ? { ranking: true } : {}),
            players: hcPlayers
          };
          try {
            await env.DB.prepare(`UPDATE bfe_gathering_games SET handicap_config = ? WHERE gathering_id = ?`).bind(JSON.stringify(clean), gathering_id).run();
          } catch (e) {
            return new Response(JSON.stringify({ error: 'Net play needs the handicap_config column (run the ALTER TABLE in the Worker schema comment): ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
        } else {
          try { await env.DB.prepare(`UPDATE bfe_gathering_games SET handicap_config = NULL WHERE gathering_id = ?`).bind(gathering_id).run(); } catch (e) { /* column not migrated yet — nothing to clear */ }
        }
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving games config: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/gathering-games/:gathering_id/close — Dev-87 Close & Calculate.
    // Body: { host_id, payout_summary: {...} }. The payout is computed
    // client-side in portal.html (computeGatheringGamesPayout) because its
    // inputs live in three other places this Worker can't read — gross-stroke
    // scorecards (birdiefriends-push D1), CTP claims (Jotform), BirdieBall
    // answers (here) — so this route just freezes the snapshot the host
    // confirmed, same "frozen snapshot" reasoning as payout_plan. Re-closing
    // overwrites the snapshot (a late scorecard fix). Unlike the other
    // gathering-games routes, this one DOES check host_id against the stored
    // row: it's the one write here that moves money numbers other players
    // see in My History.
    // POST /bfe/gathering-games/:gathering_id/reopen — Body: { host_id }.
    // Flips back to 'open' and clears the snapshot, which puts the Gathering
    // back in the status=open index (Live Panel returns) so the host can fix
    // data and close again.
    // POST /bfe/gathering-games/:gathering_id/tiebreak — the HOST records the result of a tiebreak (putt-off, playoff hole...) for the
    // Prizes game: { host_id, scope: 'overall' | flight id, order: [names, winner first] }. An empty order clears it. Stored in
    // game_configs.podium.tie_order, which the payout reads, so Close pays in that order instead of splitting. Open rounds only.
    const gatheringTieMatch = url.pathname.match(/^\/bfe\/gathering-games\/(\d+)\/tiebreak$/);
    if (request.method === 'POST' && gatheringTieMatch) {
      const J = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      let body; try { body = await request.json(); } catch (e) { return J({ error: 'Invalid JSON' }, 400); }
      const { host_id, scope, order } = body || {};
      if (!host_id || !scope || !Array.isArray(order)) return J({ error: 'host_id, scope and order (a list of names) are required' }, 400);
      try {
        const row = await env.DB.prepare(`SELECT host_id, status, game_configs FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gatheringTieMatch[1]).first();
        if (!row) return J({ error: 'No games config for this gathering' }, 404);
        if (String(row.host_id).trim().toLowerCase() !== String(host_id).trim().toLowerCase()) return J({ error: 'Only the host can record a tiebreak' }, 403);
        if (row.status === 'closed') return J({ error: 'This round is closed. Reopen it to change the result.' }, 409);
        let cfgs = {}; try { cfgs = row.game_configs ? JSON.parse(row.game_configs) : {}; } catch (e) { cfgs = {}; }
        if (!cfgs.podium) return J({ error: 'This Gathering has no Prizes game' }, 400);
        const sc = String(scope).trim().toLowerCase(), names = order.map(n => String(n).trim()).filter(Boolean);
        const next = Object.assign({}, cfgs.podium), cur = Object.assign({}, next.tie_order || {});
        // a new result is added after what is already recorded for this scope (a tie for 1st and a later tie for 3rd are both Overall); an empty order clears the scope
        if (names.length) { const have = new Set(names.map(n => n.toLowerCase())); cur[sc] = (cur[sc] || []).filter(n => !have.has(String(n).toLowerCase())).concat(names); } else delete cur[sc];
        if (Object.keys(cur).length) next.tie_order = cur; else delete next.tie_order;
        const v = validateFields(GAME_SCHEMAS.podium.config, next);
        if (!v.ok) return J({ error: v.errors[0] }, 400);
        cfgs.podium = cleanFields(GAME_SCHEMAS.podium.config, next);
        await env.DB.prepare(`UPDATE bfe_gathering_games SET game_configs = ? WHERE gathering_id = ?`).bind(JSON.stringify(cfgs), gatheringTieMatch[1]).run();
        return J({ ok: true, tie_order: cfgs.podium.tie_order || {} });
      } catch (e) { return J({ error: String(e.message || e) }, 500); }
    }
    // v4.113.0 — POST /bfe/gathering-games/:gathering_id/flights  { host_id, assign: { 'Player Name': 'flightId' | null } }
    // Places players in Prizes flights BY NAME (hand-picked, or from an age the host typed in; the age is never sent or stored). Each name is taken out of
    // every flight's player list first, then added to the one named (null = no hand placement: the tee box decides again). Saved with the games config on the
    // server, so every device and a re-close see the same flights. Not while the round is closed (reopen it first).
    const gatheringFlightsMatch = url.pathname.match(/^\/bfe\/gathering-games\/(\d+)\/flights$/);
    if (request.method === 'POST' && gatheringFlightsMatch) {
      const J = (o, st) => new Response(JSON.stringify(o), { status: st || 200, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      let body; try { body = await request.json(); } catch (e) { return J({ error: 'Invalid JSON' }, 400); }
      const { host_id, assign } = body || {};
      if (!host_id || !assign || typeof assign !== 'object' || Array.isArray(assign) || !Object.keys(assign).length || Object.keys(assign).length > 60) return J({ error: 'host_id and assign (up to 60 players) are required' }, 400);
      try {
        const row = await env.DB.prepare(`SELECT host_id, status, game_configs FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gatheringFlightsMatch[1]).first();
        if (!row) return J({ error: 'No games config for this gathering' }, 404);
        if (String(row.host_id).trim().toLowerCase() !== String(host_id).trim().toLowerCase()) return J({ error: 'Only the host can place players in flights' }, 403);
        if (row.status === 'closed') return J({ error: 'This round is closed. Reopen it to change the flights.' }, 409);
        let cfgs = {}; try { cfgs = row.game_configs ? JSON.parse(row.game_configs) : {}; } catch (e) { cfgs = {}; }
        const pz = cfgs.podium; if (!pz || !pz.table || !Array.isArray(pz.table.flights) || !pz.table.flights.length) return J({ error: 'This Gathering has no Prizes flights' }, 400);
        const flights = pz.table.flights.map(f => Object.assign({}, f, { players: (f.players || []).slice() }));
        const ids = new Set(flights.map(f => String(f.id).toLowerCase()));
        for (const nm of Object.keys(assign)) {
          const name = String(nm).trim(); if (!name || name.length > 60) continue;
          const to = assign[nm] == null ? null : String(assign[nm]).trim().toLowerCase();
          if (to !== null && !ids.has(to)) return J({ error: 'Unknown flight: ' + to }, 400);
          flights.forEach(f => { f.players = f.players.filter(p => String(p).trim().toLowerCase() !== name.toLowerCase()); });
          if (to !== null) flights.find(f => String(f.id).toLowerCase() === to).players.push(name);
        }
        const next = Object.assign({}, pz, { table: Object.assign({}, pz.table, { flights }) });
        const v = validateFields(GAME_SCHEMAS.podium.config, next);
        if (!v.ok) return J({ error: v.errors[0] }, 400);
        cfgs.podium = cleanFields(GAME_SCHEMAS.podium.config, next);
        await env.DB.prepare(`UPDATE bfe_gathering_games SET game_configs = ?, updated_at = datetime('now') WHERE gathering_id = ?`).bind(JSON.stringify(cfgs), gatheringFlightsMatch[1]).run();
        return J({ ok: true, flights: cfgs.podium.table.flights });
      } catch (e) { return J({ error: String(e.message || e) }, 500); }
    }
    const gatheringGamesCloseMatch = url.pathname.match(/^\/bfe\/gathering-games\/(\d+)\/(close|reopen)$/);
    if (request.method === 'POST' && gatheringGamesCloseMatch) {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const gid = gatheringGamesCloseMatch[1];
      const action = gatheringGamesCloseMatch[2];
      const { host_id, payout_summary } = body || {};
      if (!host_id) {
        return new Response(JSON.stringify({ error: 'host_id is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (action === 'close' && (!payout_summary || typeof payout_summary !== 'object')) {
        return new Response(JSON.stringify({ error: 'payout_summary (object) is required to close' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const row = await env.DB.prepare(`SELECT host_id FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gid).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'No games config for this gathering' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (String(row.host_id).trim().toLowerCase() !== String(host_id).trim().toLowerCase()) {
          return new Response(JSON.stringify({ error: 'Only the host can ' + action + ' this Gathering\'s games' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (action === 'close') {
          // Open spots (Dev-90): every spot must be resolved to a real member
          // before a round can close — a placeholder name must never land in a
          // frozen result. Enforced here, not just in the portal.
          let openSpots = 0;
          try {
            const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM registrations WHERE gathering_id = ? AND is_placeholder = 1`).bind(gid).first();
            openSpots = (r && r.n) || 0;
          } catch (e) { /* is_placeholder column not migrated yet, so no spot can exist */ }
          // v4.12.4 — the host can choose to close anyway (ignore_open_spots): held seats that nobody
          // used are dropped; a seat that already has a card or entries keeps its name in the result.
          if (openSpots > 0 && body && body.ignore_open_spots === true) {
            try {
              const key = 'gathering:' + gid;
              const { results: spots } = await env.DB.prepare(`SELECT player_id FROM registrations WHERE gathering_id = ? AND is_placeholder = 1`).bind(gid).all();
              for (const sp of (spots || [])) {
                const u1 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_scorecards WHERE event_name = ? AND player = ?`).bind(key, sp.player_id).first();
                const u2 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_cttp_entries WHERE event_name = ? AND player = ?`).bind(key, sp.player_id).first();
                const u3 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_birdieball_answers WHERE gathering_id = ? AND player_name = ?`).bind(gid, sp.player_id).first();
                if (!u1 && !u2 && !u3) await env.DB.prepare(`DELETE FROM registrations WHERE gathering_id = ? AND player_id = ? AND is_placeholder = 1`).bind(gid, sp.player_id).run();
              }
            } catch (e) { /* best effort: the close itself still goes ahead */ }
            openSpots = 0;
          }
          if (openSpots > 0) {
            return new Response(JSON.stringify({ error: openSpots + ' open spot' + (openSpots === 1 ? '' : 's') + ' still need a real player — fill them first', open_spots: openSpots }), { status: 409, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
          await env.DB.prepare(
            `UPDATE bfe_gathering_games SET status = 'closed', payout_summary = ?, closed_at = datetime('now'), updated_at = datetime('now') WHERE gathering_id = ?`
          ).bind(JSON.stringify(payout_summary), gid).run();
        } else {
          await env.DB.prepare(
            `UPDATE bfe_gathering_games SET status = 'open', payout_summary = NULL, closed_at = NULL, updated_at = datetime('now') WHERE gathering_id = ?`
          ).bind(gid).run();
        }
        return new Response(JSON.stringify({ ok: true, status: action === 'close' ? 'closed' : 'open' }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Open spots (Dev-90) ─────────────────────────────────────────────────
    // A host often knows a seat exists before they know who sits in it. An
    // OPEN SPOT is a seat held by a placeholder registration ("Open Spot 1",
    // is_placeholder = 1) that MUST later be resolved to a real BF member.
    // Everything in the Gatherings system keys a player by display name, so
    // resolving is a rename across every table that holds that name — done
    // here in ONE D1 batch (atomic: either every table is renamed or none is).
    // That is why this lives in this Worker: both Workers bind the same D1
    // database, so one route can reach registrations (main Worker's table) and
    // the bfe_* tables together. It only touches the rows of the one placeholder.
    // ONE-TIME MIGRATION (Brian runs it in the D1 console; both routes below
    // degrade gracefully until it exists — GET returns no spots, add/fill say
    // so plainly, the close guard simply sees zero):
    //   ALTER TABLE registrations ADD COLUMN is_placeholder INTEGER NOT NULL DEFAULT 0;
    // Routes (host_id is checked against the shared `gatherings` row, same
    // trust model as the games routes):
    //   GET  /bfe/gathering-spots?gathering_id=X | ?host_id=Y   -> { spots: [{gathering_id, player_id}] }
    //   POST /bfe/gathering-spots/:id/add   { host_id, count }  -> adds "Open Spot N" registrations (Yes)
    //   POST /bfe/gathering-spots/:id/release { host_id, spot } -> deletes an unused placeholder (refused if scores/entries exist)
    //   POST /bfe/gathering-spots/:id/fill  { host_id, spot, member }
    //        -> renames the placeholder to a real member in registrations,
    //           bfe_scorecards, bfe_cttp_entries, bfe_birdieball_answers and
    //           the closed result snapshot (bfe_gathering_games.payout_summary).
    if (url.pathname === '/bfe/gathering-spots' || /^\/bfe\/gathering-spots\/\d+\/(add|fill|release)$/.test(url.pathname)) {
      const jr = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      const MIGRATE_MSG = 'Open spots need a one-time database step first: ALTER TABLE registrations ADD COLUMN is_placeholder INTEGER NOT NULL DEFAULT 0;';
      const norm = v => String(v == null ? '' : v).trim().toLowerCase();
      if (request.method === 'GET' && url.pathname === '/bfe/gathering-spots') {
        const gidQ = url.searchParams.get('gathering_id');
        const hostQ = url.searchParams.get('host_id');
        if (!gidQ && !hostQ) return jr({ error: 'gathering_id or host_id is required' }, 400);
        try {
          const rs = gidQ
            ? await env.DB.prepare(`SELECT gathering_id, player_id FROM registrations WHERE gathering_id = ? AND is_placeholder = 1 ORDER BY player_id`).bind(gidQ).all()
            : await env.DB.prepare(`SELECT r.gathering_id AS gathering_id, r.player_id AS player_id FROM registrations r JOIN gatherings g ON g.id = r.gathering_id WHERE r.is_placeholder = 1 AND g.host_id = ? COLLATE NOCASE ORDER BY r.gathering_id, r.player_id`).bind(hostQ).all();
          return jr({ ok: true, spots: rs.results || [] });
        } catch (e) {
          if (/is_placeholder/.test(String(e.message || e))) return jr({ ok: true, spots: [], migrated: false });
          return jr({ error: 'Database error: ' + String(e.message || e) }, 500);
        }
      }
      const spotMatch = url.pathname.match(/^\/bfe\/gathering-spots\/(\d+)\/(add|fill|release)$/);
      if (request.method === 'POST' && spotMatch) {
        let body;
        try { body = await request.json(); } catch (e) { return jr({ error: 'Invalid JSON' }, 400); }
        const gid = Number(spotMatch[1]);
        const action = spotMatch[2];
        const host_id = body && body.host_id;
        // v4.12.0 — taking over an Open Spot is open to anyone in the group (`by`), same as
        // adding a missing player on the course; add/release stay host-only.
        const by = action === 'fill' && !host_id && body && body.by ? String(body.by).trim().slice(0, 80) : '';
        if (!host_id && !by) return jr({ error: 'host_id is required' }, 400);
        try {
          const g = await env.DB.prepare(`SELECT host_id, size FROM gatherings WHERE id = ?`).bind(gid).first();
          if (!g) return jr({ error: 'Gathering not found' }, 404);
          if (!by && norm(g.host_id) !== norm(host_id)) return jr({ error: 'Only the host can ' + action + ' open spots' }, 403);
          const { results: regs } = await env.DB.prepare(`SELECT player_id, status, is_placeholder FROM registrations WHERE gathering_id = ?`).bind(gid).all();
          const rows = regs || [];
          if (action === 'add') {
            const count = Math.floor(Number(body.count));
            if (!(count >= 1 && count <= 8)) return jr({ error: 'count must be 1 to 8' }, 400);
            const yes = rows.filter(r => r.status === 'yes').length;
            if (g.size && yes + count > g.size) return jr({ error: 'Not enough room: ' + yes + ' of ' + g.size + ' seats are already taken' }, 409);
            let next = 1;
            rows.forEach(r => { const m = /^Open Spot (\d+)$/i.exec(String(r.player_id)); if (m) next = Math.max(next, Number(m[1]) + 1); });
            const names = [];
            const stmts = [];
            for (let i = 0; i < count; i++) {
              const name = 'Open Spot ' + (next + i);
              names.push(name);
              stmts.push(env.DB.prepare(`INSERT INTO registrations (gathering_id, player_id, status, registered_at, is_placeholder) VALUES (?, ?, 'yes', datetime('now'), 1)`).bind(gid, name));
            }
            await env.DB.batch(stmts);
            return jr({ ok: true, spots: names });
          }
          // release — give a held seat back when the guest never shows. Refused if
          // anything is saved under that name (scores, CTP, BirdieBall, closed result):
          // that seat has to be filled with the real player instead.
          if (action === 'release') {
            const rspot = String(body.spot || '').trim();
            const rrow = rows.find(r => r.player_id === rspot);
            if (!rrow || !rrow.is_placeholder) return jr({ error: '"' + rspot + '" is not an open spot on this Gathering' }, 404);
            const rkey = 'gathering:' + gid;
            const used1 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_scorecards WHERE event_name = ? AND player = ?`).bind(rkey, rspot).first();
            const used2 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_cttp_entries WHERE event_name = ? AND player = ?`).bind(rkey, rspot).first();
            const used3 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_birdieball_answers WHERE gathering_id = ? AND player_name = ?`).bind(gid, rspot).first();
            const used4 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_gathering_games WHERE gathering_id = ? AND payout_summary LIKE ?`).bind(gid, '%' + JSON.stringify(rspot) + '%').first();
            if (used1 || used2 || used3 || used4) return jr({ error: rspot + ' already has scores or game entries saved. Fill it with the real player instead of releasing it.' }, 409);
            await env.DB.prepare(`DELETE FROM registrations WHERE gathering_id = ? AND player_id = ? AND is_placeholder = 1`).bind(gid, rspot).run();
            return jr({ ok: true, released: rspot });
          }
          // fill
          const spot = String(body.spot || '').trim();
          const member = String(body.member || '').trim();
          if (!spot || !member) return jr({ error: 'spot and member are required' }, 400);
          if (/^open spot \d+$/i.test(member)) return jr({ error: 'Pick a real BirdieFriends member, not another open spot' }, 400);
          const spotRow = rows.find(r => r.player_id === spot);
          if (!spotRow || !spotRow.is_placeholder) return jr({ error: '"' + spot + '" is not an open spot on this Gathering' }, 404);
          const existing = rows.find(r => norm(r.player_id) === norm(member));
          if (existing && existing.status !== 'no') return jr({ error: member + ' is already in this Gathering' }, 409);
          const key = 'gathering:' + gid;
          const clash1 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_scorecards WHERE event_name = ? AND player = ? COLLATE NOCASE`).bind(key, member).first();
          const clash2 = await env.DB.prepare(`SELECT 1 AS x FROM bfe_birdieball_answers WHERE gathering_id = ? AND player_name = ? COLLATE NOCASE`).bind(gid, member).first();
          if (clash1 || clash2) return jr({ error: member + ' already has scores or answers saved for this Gathering — they can\'t be merged automatically' }, 409);
          const stmts = [];
          if (existing) stmts.push(env.DB.prepare(`DELETE FROM registrations WHERE gathering_id = ? AND player_id = ?`).bind(gid, existing.player_id)); // a stale "No" row
          stmts.push(
            env.DB.prepare(`UPDATE registrations SET player_id = ?, is_placeholder = 0 WHERE gathering_id = ? AND player_id = ? AND is_placeholder = 1`).bind(member, gid, spot),
            env.DB.prepare(`UPDATE bfe_scorecards SET player = ? WHERE event_name = ? AND player = ?`).bind(member, key, spot),
            env.DB.prepare(`UPDATE bfe_cttp_entries SET player = ? WHERE event_name = ? AND player = ?`).bind(member, key, spot),
            env.DB.prepare(`UPDATE bfe_birdieball_answers SET player_name = ? WHERE gathering_id = ? AND player_name = ?`).bind(member, gid, spot),
            env.DB.prepare(`UPDATE bfe_gathering_games SET payout_summary = REPLACE(payout_summary, ?, ?) WHERE gathering_id = ? AND payout_summary IS NOT NULL`).bind(JSON.stringify(spot), JSON.stringify(member), gid)
          );
          // v4.12.0 — a handicap entered under the spot's name moves with the player
          // (handicap_config is frozen at save, so a rename elsewhere used to orphan it).
          try {
            const gg = await env.DB.prepare(`SELECT handicap_config FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gid).first();
            const hc = gg && gg.handicap_config ? JSON.parse(gg.handicap_config) : null;
            if (hc && hc.players && Object.prototype.hasOwnProperty.call(hc.players, spot) && !Object.prototype.hasOwnProperty.call(hc.players, member)) {
              hc.players[member] = hc.players[spot];
              delete hc.players[spot];
              stmts.push(env.DB.prepare(`UPDATE bfe_gathering_games SET handicap_config = ? WHERE gathering_id = ?`).bind(JSON.stringify(hc), gid));
            }
          } catch (hcErr) { /* column not migrated, or no config — nothing to rename */ }
          await env.DB.batch(stmts);
          // Mark an on-course take-over like an added player (own statement: needs the added_by columns).
          if (by) {
            try { await env.DB.prepare(`UPDATE registrations SET added_by = ?, added_at = datetime('now') WHERE gathering_id = ? AND player_id = ?`).bind(by, gid, member).run(); } catch (e) { /* columns not migrated yet */ }
          }
          return jr({ ok: true, spot, member });
        } catch (e) {
          const msg = String(e.message || e);
          if (/is_placeholder/.test(msg)) return jr({ error: MIGRATE_MSG }, 500);
          return jr({ error: 'Database error: ' + msg }, 500);
        }
      }
    }

    // DELETE /bfe/gathering-games/:gathering_id — host turns gaming back off
    // entirely (distinct from 'closed', which keeps the record + payout
    // history; this removes the config so the Live Panel carve-out reverts).
    const gatheringGamesDeleteMatch = url.pathname.match(/^\/bfe\/gathering-games\/(\d+)$/);
    if (request.method === 'DELETE' && gatheringGamesDeleteMatch) {
      try {
        // v4.9.4 — when the caller names itself (?host_id=), it must own the config.
        const claimant = url.searchParams.get('host_id');
        if (claimant) {
          const owner = await env.DB.prepare(`SELECT host_id FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gatheringGamesDeleteMatch[1]).first();
          if (owner && owner.host_id && owner.host_id !== claimant) {
            return new Response(JSON.stringify({ error: `Only ${owner.host_id} can turn off these games` }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
        }
        await env.DB.prepare(`DELETE FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gatheringGamesDeleteMatch[1]).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/gathering-destroy — commissioner-only hard delete of ONE Gathering and everything that hangs off it
    // (test rounds, mostly). Body: { pin, gathering_id, confirm_title }. The title must be typed back exactly
    // (case aside) so a stray tap cannot delete a real round. Removes: scorecards, CTP entries, MiserBall answers,
    // the games config and closed payout snapshot, notes, weather, groupings, registration intents, registrations,
    // and the Gathering itself. Never removes the Crew (it may serve other Gatherings) or a BF Series event shadow.
    // Refuses while photos exist (their image files live in R2 behind the main Worker's photo delete, so deleting
    // the rows here would orphan the files): delete the photos in the round first.
    if (request.method === 'POST' && url.pathname === '/bfe/gathering-destroy') {
      const jr = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      let body;
      try { body = await request.json(); } catch (e) { return jr({ error: 'Invalid JSON' }, 400); }
      if (String(body.pin) !== '7797') return jr({ error: 'Invalid PIN' }, 403);
      const gid = Number(body.gathering_id);
      if (!Number.isInteger(gid) || gid <= 0) return jr({ error: 'gathering_id is required' }, 400);
      try {
        const g = await env.DB.prepare(`SELECT id, title, status, event_ref FROM gatherings WHERE id = ?`).bind(gid).first();
        if (!g) return jr({ error: 'No such Gathering' }, 404);
        if (g.event_ref || g.status === 'event_shadow') return jr({ error: 'This is the games record of a BF Series event, not a Gathering. It cannot be deleted here.' }, 409);
        const norm = v => String(v == null ? '' : v).trim().toLowerCase();
        if (!norm(body.confirm_title) || norm(body.confirm_title) !== norm(g.title)) return jr({ error: 'The title typed does not match, nothing was deleted.' }, 400);
        const key = 'gathering:' + gid;
        let photos = 0;
        try { const r = await env.DB.prepare(`SELECT COUNT(*) AS n FROM event_photos WHERE event_name = ?`).bind(key).first(); photos = (r && r.n) || 0; } catch (e) { photos = 0; }
        if (photos) return jr({ error: `This round has ${photos} photo${photos === 1 ? '' : 's'}. Delete ${photos === 1 ? 'it' : 'them'} from the round first, then delete the round.`, photos }, 409);
        const counts = {};
        // optional stores: tables that may not exist on every deployment, so each is best effort
        for (const [name, sql] of [
          ['notes', `DELETE FROM event_notes WHERE event_name = ?`],
          ['weather', `DELETE FROM event_weather WHERE event_name = ?`],
          ['groupings', `DELETE FROM event_groupings WHERE event_name = ?`],
          ['intents', `DELETE FROM registration_intent WHERE event_name = ?`]
        ]) {
          try { const r = await env.DB.prepare(sql).bind(key).run(); counts[name] = (r.meta && r.meta.changes) || 0; } catch (e) { counts[name] = 0; }
        }
        // the core stores, in one atomic batch, registrations before the Gathering (foreign key)
        const stmts = [
          ['scorecards', env.DB.prepare(`DELETE FROM bfe_scorecards WHERE event_name = ?`).bind(key)],
          ['ctp', env.DB.prepare(`DELETE FROM bfe_cttp_entries WHERE event_name = ?`).bind(key)],
          ['miserball', env.DB.prepare(`DELETE FROM bfe_birdieball_answers WHERE gathering_id = ?`).bind(gid)],
          ['games', env.DB.prepare(`DELETE FROM bfe_gathering_games WHERE gathering_id = ?`).bind(gid)],
          ['registrations', env.DB.prepare(`DELETE FROM registrations WHERE gathering_id = ?`).bind(gid)],
          ['gathering', env.DB.prepare(`DELETE FROM gatherings WHERE id = ?`).bind(gid)]
        ];
        const out = await env.DB.batch(stmts.map(x => x[1]));
        stmts.forEach((x, i) => { counts[x[0]] = (out[i] && out[i].meta && out[i].meta.changes) || 0; });
        return jr({ ok: true, title: g.title, deleted: counts });
      } catch (e) {
        return jr({ error: 'Delete error: ' + String(e.message || e) }, 500);
      }
    }

    // ── BirdieBall answers (Dev-86) — "kept it or lost it," scoped to one
    // gathering, self-reported. See the bfe_birdieball_answers schema
    // comment above for why this doesn't reuse Wally Ball's own fields.
    if (request.method === 'GET' && url.pathname === '/bfe/birdieball-answers') {
      try {
        const gatheringId = url.searchParams.get('gathering_id');
        if (!gatheringId) {
          return new Response(JSON.stringify({ error: 'gathering_id query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const { results } = await env.DB.prepare(`SELECT * FROM bfe_birdieball_answers WHERE gathering_id = ?`).bind(gatheringId).all();
        const answers = (results || []).map(r => ({ ...r, kept: !!r.kept }));
        return new Response(JSON.stringify({ ok: true, answers }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/birdieball-answers — one player's own answer, upserted.
    // Body: { gathering_id, player_name, kept: bool, lost_hole?, lost_stroke? }
    if (request.method === 'POST' && url.pathname === '/bfe/birdieball-answers') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { gathering_id, player_name, kept, lost_hole, lost_stroke } = body;
      if (!gathering_id || !player_name || typeof kept !== 'boolean') {
        return new Response(JSON.stringify({ error: 'gathering_id, player_name, and kept (boolean) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        await env.DB.prepare(
          `INSERT INTO bfe_birdieball_answers (gathering_id, player_name, kept, lost_hole, lost_stroke, updated_at)
           VALUES (?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(gathering_id, player_name) DO UPDATE SET
             kept = excluded.kept, lost_hole = excluded.lost_hole, lost_stroke = excluded.lost_stroke, updated_at = excluded.updated_at`
        ).bind(gathering_id, player_name, kept ? 1 : 0, kept ? null : (lost_hole ?? null), kept ? null : (lost_stroke ?? null)).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving BirdieBall answer: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Player profiles ─────────────────────────────────────────────────
    // Ported from GS's Profiles store (getProfiles/saveProfiles + Quick HCP
    // Panel) — same "Stored HCP vs New HCP" continuity, just backed by D1
    // instead of GS's laptop-local storage so it survives across browsers.
    // GET is open (Setup needs it just to prefill a pulled roster's HCPs;
    // nothing sensitive lives here that isn't already visible on a scorecard).
    if (request.method === 'GET' && url.pathname === '/bfe/player-profiles') {
      try {
        const { results } = await env.DB.prepare(`SELECT * FROM bfe_player_profiles ORDER BY name ASC`).all();
        const profiles = results.map(r => ({ ...r, hcp_history: r.hcp_history ? JSON.parse(r.hcp_history) : [] }));
        return new Response(JSON.stringify({ ok: true, profiles }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/player-profiles — PIN-gated (this is the Host applying a
    // Quick HCP update, same admin bar as event-config). Body: { profiles:
    // [{name, hcp, active, ghinMember, nickname}, ...], pin } — accepts one
    // or many in a single call, mirroring GS's applyQuickHCPUpdate applying
    // an entire panel's worth of changes at once. Only appends to hcp_history
    // when the HCP actually changed, exactly like GS's updateProfileHCP.
    if (request.method === 'POST' && url.pathname === '/bfe/player-profiles') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { profiles, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!Array.isArray(profiles) || !profiles.length) {
        return new Response(JSON.stringify({ error: 'profiles (non-empty array) is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        let updated = 0;
        for (const p of profiles) {
          if (!p.name) continue;
          const existing = await env.DB.prepare(`SELECT current_hcp, hcp_history FROM bfe_player_profiles WHERE name = ?`).bind(p.name).first();
          const hcp = (p.hcp === undefined || p.hcp === null || isNaN(p.hcp)) ? null : Number(p.hcp);
          let history = existing?.hcp_history ? JSON.parse(existing.hcp_history) : [];
          const hcpChanged = !existing || existing.current_hcp !== hcp;
          if (hcpChanged && hcp !== null) {
            history.push({ date: new Date().toISOString().slice(0, 10), hcp });
          }
          await env.DB.prepare(
            `INSERT INTO bfe_player_profiles (name, current_hcp, hcp_history, active, ghin_member, nickname, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, datetime('now'))
             ON CONFLICT(name) DO UPDATE SET
               current_hcp = excluded.current_hcp, hcp_history = excluded.hcp_history,
               active = excluded.active, ghin_member = excluded.ghin_member,
               nickname = excluded.nickname, updated_at = excluded.updated_at`
          ).bind(p.name, hcp, JSON.stringify(history), p.active === false ? 0 : 1, p.ghinMember ? 1 : 0, p.nickname || null).run();
          updated++;
        }
        return new Response(JSON.stringify({ ok: true, updated }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving profiles: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── bf_players (Dev-86 — D1-native player master table) ───────────────
    // Deliberately separate from bfe_player_profiles above (left untouched,
    // still read by Setup) — this is the new, D1-native master identity:
    // own stable id, not name-as-PK (bfe_player_profiles) and not a Jotform
    // submission id (every player_id/host_id in the Gatherings tables). One-
    // way sync only, Jotform -> D1: Jotform Membership stays the system of
    // record for signup/active-status/portal prefs; nothing here ever writes
    // back to Jotform. jotform_submission_id is the bridge column, filled in
    // lazily by /bfe/players/resolve the first time a caller (e.g. Gatherings'
    // existing stub-creation flow, BF_Gatherings_Spec.md §5) already has a
    // Jotform submission in hand — this Worker never calls Jotform itself.
    //
    // HCP source/lock rules (decided with Brian, Dev-86):
    //   ghin_import  — always gospel. Applied unconditionally, never flagged,
    //                  clears any existing self-report lock.
    //   estimated    — Brian's own judgment call for a player with no GHIN
    //                  and no other tracked HCP. Applied unconditionally, AND
    //                  locks that player out of player_weekly self-report
    //                  until replaced by ghin_import/estimated/manual.
    //   manual       — a one-off commissioner correction. Applied
    //                  unconditionally, does NOT lock (unlike 'estimated').
    //   player_weekly — the Portal's weekly self-report nudge. Rejected
    //                  (423) if the player is currently estimated-locked.
    //                  Otherwise always applied (never blocked on magnitude)
    //                  but flagged:true when the delta from the player's
    //                  last current_hcp is >= 1.0, so a Host can see
    //                  "self-reported, flagged" on their own event's roster
    //                  without the number itself being second-guessed
    //                  automatically. Host-facing surfacing of that flag is
    //                  separate follow-up work, not built in this slice.
    //
    // Manual migration step (D1 Console, once, before these routes work):
    // see source/bf_players_migration.sql — creates the table and seeds it
    // from the existing bfe_player_profiles rows.
    const HCP_FLAG_DELTA = 1.0;
    const HCP_VALID_SOURCES = ['ghin_import', 'estimated', 'manual', 'no_hcp', 'player_weekly'];
    // no_hcp (Dev-86 addition, 2026-09-24): an explicit "we don't have
    // enough data to even estimate" state (e.g. a player after one
    // BFSeries event, no GHIN profile) — distinct from a player who's
    // simply never been touched (hcp_source IS NULL). Locks player_weekly
    // the same way estimated does.
    const HCP_LOCKING_SOURCES = ['estimated', 'no_hcp'];

    // GET /bfe/players — list all, same shape/ordering as /bfe/player-profiles
    if (request.method === 'GET' && url.pathname === '/bfe/players') {
      try {
        const { results } = await env.DB.prepare(`SELECT * FROM bf_players ORDER BY name ASC`).all();
        const players = results.map(r => ({ ...r, hcp_history: r.hcp_history ? JSON.parse(r.hcp_history) : [] }));
        return new Response(JSON.stringify({ ok: true, players }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'List error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/players/resolve  { jotform_submission_id, name, nickname? }
    // Read-through: returns the existing row for this Jotform submission id,
    // or creates one. Idempotent — safe to call on every touch, not just the
    // first.
    if (request.method === 'POST' && url.pathname === '/bfe/players/resolve') {
      try {
        const body = await request.json();
        const { jotform_submission_id, name, nickname } = body || {};
        if (!jotform_submission_id || !name) {
          return new Response(JSON.stringify({ error: 'jotform_submission_id and name are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const existing = await env.DB.prepare(`SELECT * FROM bf_players WHERE jotform_submission_id = ?`).bind(jotform_submission_id).first();
        if (existing) {
          return new Response(JSON.stringify({ ok: true, created: false, player: { ...existing, hcp_history: existing.hcp_history ? JSON.parse(existing.hcp_history) : [] } }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const result = await env.DB.prepare(
          `INSERT INTO bf_players (jotform_submission_id, name, nickname, synced_at, updated_at)
           VALUES (?, ?, ?, datetime('now'), datetime('now'))`
        ).bind(jotform_submission_id, name, nickname || null).run();
        const created = await env.DB.prepare(`SELECT * FROM bf_players WHERE id = ?`).bind(result.meta.last_row_id).first();
        return new Response(JSON.stringify({ ok: true, created: true, player: { ...created, hcp_history: created.hcp_history ? JSON.parse(created.hcp_history) : [] } }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Resolve error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // PATCH /bfe/players/:id/hcp  { hcp, source }
    if (request.method === 'PATCH' && url.pathname.startsWith('/bfe/players/') && url.pathname.endsWith('/hcp')) {
      try {
        const playerId = url.pathname.split('/bfe/players/')[1].split('/hcp')[0];
        const body = await request.json();
        const source = body?.source;
        if (!HCP_VALID_SOURCES.includes(source)) {
          return new Response(JSON.stringify({ error: `source must be one of: ${HCP_VALID_SOURCES.join(', ')}` }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        // no_hcp always means null, whatever (if anything) was sent as `hcp`.
        const hcp = source === 'no_hcp'
          ? null
          : (body?.hcp === undefined || body?.hcp === null || isNaN(body.hcp)) ? null : Number(body.hcp);
        // player_weekly is the PLAYER's own self-report from the Portal — they
        // don't know the commissioner PIN, so it stays open, same posture as
        // the rest of the Portal-facing write paths. Every other source is a
        // Host/Commissioner action writing an authoritative value, so it needs
        // the same PIN discipline already used for bfe_player_profiles writes.
        if (source !== 'player_weekly' && String(body?.pin) !== '7797') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const existing = await env.DB.prepare(`SELECT current_hcp, hcp_history, hcp_source FROM bf_players WHERE id = ?`).bind(playerId).first();
        if (!existing) {
          return new Response(JSON.stringify({ error: 'Player not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const locked = HCP_LOCKING_SOURCES.includes(existing.hcp_source);
        if (source === 'player_weekly' && locked) {
          const lockedMessage = existing.hcp_source === 'no_hcp'
            ? 'This player has no established HCP yet — ask the commissioner to set one before self-reporting.'
            : 'This player\'s HCP is commissioner-estimated and locked from self-report.';
          return new Response(JSON.stringify({ error: lockedMessage, locked: true, lockedReason: existing.hcp_source }), { status: 423, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        let history = existing.hcp_history ? JSON.parse(existing.hcp_history) : [];
        const changed = existing.current_hcp !== hcp;
        const delta = (existing.current_hcp === null || existing.current_hcp === undefined || hcp === null) ? null : Math.abs(hcp - existing.current_hcp);
        const flagged = source === 'player_weekly' && delta !== null && delta >= HCP_FLAG_DELTA;
        if (changed) {
          history.push({ date: new Date().toISOString().slice(0, 10), hcp, source, flagged });
        }
        await env.DB.prepare(
          `UPDATE bf_players SET current_hcp = ?, hcp_history = ?, hcp_source = ?, updated_at = datetime('now') WHERE id = ?`
        ).bind(hcp, JSON.stringify(history), source, playerId).run();
        return new Response(JSON.stringify({ ok: true, changed, flagged, delta, locked: false }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Update error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/players/:id/hcp-prompt-shown — stamps last_hcp_prompted_at,
    // so the Portal's weekly nudge fires once a week per player, not once
    // per app open.
    if (request.method === 'POST' && url.pathname.startsWith('/bfe/players/') && url.pathname.endsWith('/hcp-prompt-shown')) {
      try {
        const playerId = url.pathname.split('/bfe/players/')[1].split('/hcp-prompt-shown')[0];
        await env.DB.prepare(`UPDATE bf_players SET last_hcp_prompted_at = datetime('now') WHERE id = ?`).bind(playerId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Stamp error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Competitive Events (v2 — Master Data / BOM assembly) ──────────────
    // POST /bfe/events — full-replace semantics: upserts the parent Event
    // row, then deletes and re-inserts ALL of that event's Rounds and
    // Roster from the payload. Deliberately not a granular per-round PATCH
    // — Setup still generates and saves the whole tree in one action, same
    // as v1's single blob PUT; what's different is the WORKER decomposes
    // that payload into real relational rows instead of storing it as one
    // JSON document. This is the "fudge the UI, get the data structure
    // right" step: proves the Event/Round/Roster shape against real 2026
    // Wally Cup data now, without requiring independent per-section save UI
    // yet (that's a later polish pass once the structure itself is proven).
    // GET /bfe/events-list — lightweight summary of every event stored (id,
    // name, status, updated_at, plus row counts for rounds/roster/round-
    // results/skins). Dev-74, for the Admin panel's Data & Reset tool — built
    // because there was no way to see what test data had already accumulated
    // in D1 short of the Cloudflare D1 console itself. Read-only, no PIN,
    // same posture as the other GET routes.
    if (request.method === 'GET' && url.pathname === '/bfe/events-list') {
      try {
        // Dev-106 — Setup save (POST /bfe/events) writes go straight to D1's
        // primary, but a plain env.DB.prepare() read here can be routed to
        // ANY read replica, including one that hasn't caught up yet. Caught
        // live: right after Brian rebuilt Setup, this route returned zero
        // events while GET /bfe/events?event=<name> (same table, same
        // moment) returned the full row — classic read-replica lag, not a
        // real empty table. withSession('first-primary') pins every read in
        // this request to the primary, same guarantee a write gets, so a
        // fresh save is never invisible to the next events-list poll. Event
        // rosters/rounds/results here are tiny and read rarely (Setup save,
        // Data & Reset panel, Portal's Trip Info index) — the small latency
        // cost of always hitting primary is a non-issue for this workload.
        const db = (typeof env.DB.withSession === 'function') ? env.DB.withSession('first-primary') : env.DB;
        const { results: events } = await db.prepare(
          `SELECT id, event_name, event_family, event_date, status, updated_at FROM bfe_events ORDER BY updated_at DESC`
        ).all();
        const summary = [];
        for (const e of events) {
          const rounds  = await db.prepare(`SELECT COUNT(*) AS n FROM bfe_event_rounds WHERE event_id = ?`).bind(e.id).first();
          const roster  = await db.prepare(`SELECT COUNT(*) AS n FROM bfe_event_roster WHERE event_id = ?`).bind(e.id).first();
          const results = await db.prepare(`SELECT COUNT(*) AS n FROM bfe_round_results WHERE event_id = ?`).bind(e.id).first();
          const skins   = await db.prepare(`SELECT COUNT(*) AS n FROM bfe_round_skins WHERE event_id = ?`).bind(e.id).first();
          const groups  = await db.prepare(`SELECT COUNT(*) AS n FROM bfe_round_groups WHERE event_id = ?`).bind(e.id).first();
          summary.push({ ...e, rounds: rounds.n, roster: roster.n, results: results.n, skins: skins.n, groups: groups.n });
        }
        return new Response(JSON.stringify({ ok: true, events: summary }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    if (request.method === 'POST' && url.pathname === '/bfe/events') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, event_family, event_date, event_end_date, memories_capture_open, trip_info_url, hcp_mode, status, tee_policy, payout_plan, rounds, roster, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!event_name || !Array.isArray(rounds)) {
        return new Response(JSON.stringify({ error: 'event_name and rounds (array) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        // Dev-77: event_end_date is optional and additive — a NULL/undefined
        // value here just means "single-day event," same as before this
        // column existed. Requires the bfe_events.event_end_date column
        // (migration below) to already exist — see Dev-77 note.
        // Dev-80 (revised same day): memories_capture_open is the plain on/off
        // switch that replaced the grace-window timer idea — see this
        // column's own migration note above for why.
        const captureOpen = memories_capture_open ? 1 : 0;
        // Dev-106 — same session used start-to-finish through this route so
        // the id read back a few lines below (and everything chained off
        // it) is guaranteed to see the INSERT/UPDATE that just ran, not a
        // replica that hasn't caught up yet.
        const db = (typeof env.DB.withSession === 'function') ? env.DB.withSession('first-primary') : env.DB;
        await db.prepare(
          `INSERT INTO bfe_events (event_name, event_family, event_date, event_end_date, memories_capture_open, trip_info_url, hcp_mode, status, tee_policy, payout_plan, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
           ON CONFLICT(event_name) DO UPDATE SET
             event_family = excluded.event_family, event_date = excluded.event_date, event_end_date = excluded.event_end_date,
             memories_capture_open = excluded.memories_capture_open, trip_info_url = excluded.trip_info_url, hcp_mode = excluded.hcp_mode, status = excluded.status,
             tee_policy = excluded.tee_policy, payout_plan = excluded.payout_plan, updated_at = excluded.updated_at`
        ).bind(event_name, event_family || null, event_date || null, event_end_date || null, captureOpen, trip_info_url || null,
               hcp_mode || 'fixed', status || 'draft',
               tee_policy ? JSON.stringify(tee_policy) : null, payout_plan ? JSON.stringify(payout_plan) : null).run();

        const eventRow = await db.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(event_name).first();
        const eventId = eventRow.id;

        await db.prepare(`DELETE FROM bfe_event_rounds WHERE event_id = ?`).bind(eventId).run();
        await db.prepare(`DELETE FROM bfe_event_roster WHERE event_id = ?`).bind(eventId).run();
        await ensureRosterSubCol(db);

        // Pass 1: insert rounds without chains_from_round_id (don't know the
        // ids yet), remembering each round's name -> new id as we go.
        const nameToId = {};
        for (let i = 0; i < rounds.length; i++) {
          const r = rounds[i];
          const result = await db.prepare(
            `INSERT INTO bfe_event_rounds (event_id, sort_order, name, engine, engine_params, influencers, venue_id, venue_name, rolls_into_overall, chains_from_round_id, tee_time)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`
          ).bind(eventId, i, r.name, r.engine, r.engineParams ? JSON.stringify(r.engineParams) : null,
                 r.influencers ? JSON.stringify(r.influencers) : null, r.venueId || null, r.venue || null,
                 r.rollsIntoOverall === false ? 0 : 1, r.teeTime || null).run();
          nameToId[r.name] = result.meta.last_row_id;
        }
        // Pass 2: now that every round in this batch has a real id, resolve
        // chainsFrom (a round NAME, same convention bf_setup.js already
        // uses) into the actual self-referencing chains_from_round_id.
        for (const r of rounds) {
          if (r.chainsFrom && nameToId[r.chainsFrom]) {
            await db.prepare(`UPDATE bfe_event_rounds SET chains_from_round_id = ? WHERE id = ?`)
              .bind(nameToId[r.chainsFrom], nameToId[r.name]).run();
          }
        }

        for (const p of (roster || [])) {
          if (!p.name) continue;
          await db.prepare(
            `INSERT INTO bfe_event_roster (event_id, player_name, email, hcp_at_event, tee_name, slope, initial_quota, is_no_hcp, is_sub)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(eventId, p.name, p.email || null, (p.hcp === undefined || p.hcp === null) ? null : Number(p.hcp),
                 p.tee?.name || null, p.slope ?? p.tee?.slope ?? null, p.initialQuota ?? null, p.isNoHcp ? 1 : 0, p.sub ? 1 : 0).run();
        }

        return new Response(JSON.stringify({ ok: true, event_id: eventId }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving event: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/events?event=<name> — reassembles the full tree (event +
    // ordered rounds + roster) into the same shape v1's saved `config` used
    // (roster/rounds/payout/teePolicy), so the Setup screen's existing
    // render/generate code barely has to change — only what it calls to
    // save and load, not how it displays what comes back.
    if (request.method === 'GET' && url.pathname === '/bfe/events') {
      try {
        const eventName = url.searchParams.get('event');
        if (!eventName) {
          return new Response(JSON.stringify({ error: 'event query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        // Dev-106 — same read-replica-lag fix as /bfe/events-list above;
        // pin this route to primary too so it can never disagree with it.
        const db = (typeof env.DB.withSession === 'function') ? env.DB.withSession('first-primary') : env.DB;
        const eventRow = await db.prepare(`SELECT * FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
        if (!eventRow) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const { results: roundRows } = await db.prepare(`SELECT * FROM bfe_event_rounds WHERE event_id = ? ORDER BY sort_order ASC`).bind(eventRow.id).all();
        const { results: rosterRows } = await db.prepare(`SELECT * FROM bfe_event_roster WHERE event_id = ? ORDER BY id ASC`).bind(eventRow.id).all();

        const idToName = {};
        roundRows.forEach(r => { idToName[r.id] = r.name; });

        const rounds = roundRows.map(r => ({
          id: r.id,   // Dev-80: read-only convenience for callers that need the
                      // real row id for THIS load — never meant to be cached/
                      // reused across a Setup re-save (see this route's own
                      // comment above on why round IDs aren't the join key
                      // anywhere else in this file). The memories/notes
                      // upload paths use round NAME instead (r.name below),
                      // same fix as bfe_round_results/bfe_round_skins — this
                      // id field is kept only in case a future caller needs
                      // it, not currently used by WCRP Memories.
          name: r.name, engine: r.engine,
          engineParams: r.engine_params ? JSON.parse(r.engine_params) : undefined,
          influencers: r.influencers ? JSON.parse(r.influencers) : [],
          venue: r.venue_name, venueId: r.venue_id,
          rollsIntoOverall: !!r.rolls_into_overall,
          chainsFrom: r.chains_from_round_id ? (idToName[r.chains_from_round_id] || null) : null,
          teeTime: r.tee_time || null   // Dev-83
        }));
        const roster = rosterRows.map(p => ({
          name: p.player_name, email: p.email, hcp: p.hcp_at_event,
          tee: { name: p.tee_name, slope: p.slope }, slope: p.slope,
          initialQuota: p.initial_quota, isNoHcp: !!p.is_no_hcp,
          ...(p.is_sub ? { sub: true } : {})
        }));

        const config = {
          eventName: eventRow.event_name, eventFamily: eventRow.event_family, eventDate: eventRow.event_date, eventEndDate: eventRow.event_end_date,
          memoriesCaptureOpen: !!eventRow.memories_capture_open,
          tripInfoUrl: eventRow.trip_info_url || null,
          hcpMode: eventRow.hcp_mode,
          status: eventRow.status, teePolicy: eventRow.tee_policy ? JSON.parse(eventRow.tee_policy) : null,
          payout: eventRow.payout_plan ? JSON.parse(eventRow.payout_plan) : null,
          roster, rounds
        };
        return new Response(JSON.stringify({ ok: true, event_name: eventRow.event_name, config, updated_at: eventRow.updated_at }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /bfe/events/:event_name — PIN-gated, cascades rounds/roster
    // manually (D1/SQLite here doesn't auto-cascade FKs).
    //
    // Dev-77 fix: bfe_round_groups was added this session with its own
    // event_id FK to bfe_events, but never added here — so deleting an
    // event that had ANY saved groups (even for a round whose
    // bfe_event_rounds row had since been cleared by a later Setup Save;
    // groups don't get cleaned up by that, only by this route or a fresh
    // Save/regenerate) failed with SQLITE_CONSTRAINT_FOREIGNKEY, D1
    // refusing to delete a bfe_events row still referenced by a child
    // table this route didn't know about. Every FK-referencing child table
    // must be deleted here before the parent bfe_events row — this is the
    // list to extend the next time a new one is added.
    //
    // Dev-105 fix: same failure mode, same root cause — bfe_event_memories
    // and bfe_event_memory_notes (Trip Memories / WCRP, added well after
    // Dev-77) were never added here either, so deleting a test event with
    // any captured photos/videos/notes on it (real 2026 Wally Cup rehearsal
    // data, this pass) hit the exact SQLITE_CONSTRAINT_FOREIGNKEY error
    // again. Memories additionally own an R2 object apiece (r2_key) — those
    // don't get cleaned up by a D1 DELETE at all, so this reads every
    // r2_key for the event FIRST and deletes each from R2 before touching
    // any D1 row, same "R2 object + D1 row both go" posture as the
    // single-memory DELETE route above.
    if (request.method === 'DELETE' && url.pathname.startsWith('/bfe/events/')) {
      try {
        const eventName = decodeURIComponent(url.pathname.split('/bfe/events/')[1]);
        const pin = url.searchParams.get('pin');
        if (String(pin) !== '7797') {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
        if (eventRow) {
          if (env.PHOTOS_BUCKET) {
            const { results: memRows } = await env.DB.prepare(`SELECT r2_key FROM bfe_event_memories WHERE event_id = ?`).bind(eventRow.id).all();
            for (const m of (memRows || [])) {
              if (m.r2_key) { await env.PHOTOS_BUCKET.delete(m.r2_key); }
            }
          }
          await env.DB.prepare(`DELETE FROM bfe_event_memories WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_event_memory_notes WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_event_rounds WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_event_roster WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_round_results WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_round_skins WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_round_cttp WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_round_groups WHERE event_id = ?`).bind(eventRow.id).run();
          await env.DB.prepare(`DELETE FROM bfe_events WHERE id = ?`).bind(eventRow.id).run();
        }
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Round results (Dev-74 — Wally Cup scoring engine) ──────────────────
    // Computed client-side (BFE-Admin.html's "Close Round" action) from live
    // Jotform scorecard data — same reason /scorecards above takes finished
    // rows rather than raw form fields: this Worker has no Jotform credentials
    // of its own. This route just persists the already-computed result.
    // POST replaces whatever was previously saved for this (event, round) —
    // re-closing a round (e.g. after a scoring correction) is meant to be safe.
    if (request.method === 'POST' && url.pathname === '/bfe/round-results') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, round_name, results, skins, cttp, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!event_name || !round_name || !Array.isArray(results)) {
        return new Response(JSON.stringify({ error: 'event_name, round_name, and results (array) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(event_name).first();
        if (!eventRow) {
          return new Response(JSON.stringify({ error: 'Unknown event_name — save the event config first' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventId = eventRow.id;
        await env.DB.prepare(`DELETE FROM bfe_round_results WHERE event_id = ? AND round_name = ?`).bind(eventId, round_name).run();
        await env.DB.prepare(`DELETE FROM bfe_round_skins WHERE event_id = ? AND round_name = ?`).bind(eventId, round_name).run();
        await env.DB.prepare(`DELETE FROM bfe_round_cttp WHERE event_id = ? AND round_name = ?`).bind(eventId, round_name).run();
        for (const r of results) {
          await env.DB.prepare(
            `INSERT INTO bfe_round_results (event_id, round_name, player_name, quota_in, actual_points, performance, quota_out, wb_status, wb_hole, wb_stroke, rank, payout_podium, payout_skins, payout_cttp)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(eventId, round_name, r.playerName,
                 r.quotaIn ?? null, r.actualPoints ?? null, r.performance ?? null, r.quotaOut ?? null,
                 r.wbStatus ?? null, r.wbHole ?? null, r.wbStroke ?? null, r.rank ?? null,
                 r.payoutPodium || 0, r.payoutSkins || 0, r.payoutCttp || 0).run();
        }
        for (const s of (skins || [])) {
          await env.DB.prepare(
            `INSERT INTO bfe_round_skins (event_id, round_name, hole, winner, pts) VALUES (?, ?, ?, ?, ?)`
          ).bind(eventId, round_name, s.hole, s.winner, s.pts ?? null).run();
        }
        for (const c of (cttp || [])) {
          await env.DB.prepare(
            `INSERT INTO bfe_round_cttp (event_id, round_name, hole, winner, dist, payout) VALUES (?, ?, ?, ?, ?, ?)`
          ).bind(eventId, round_name, c.hole, c.player, c.dist ?? null, c.payout ?? 0).run();
        }
        return new Response(JSON.stringify({ ok: true, event_id: eventId, round_name, saved: results.length }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving round results: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/round-results?event=<name>[&round=<name>] — all persisted
    // results for the event (round omitted), or just one round's. Omitted-
    // round form is what "Close Round" uses to chain quota_out forward into
    // the next round and to compute the running Wally Ball / Overall standings.
    if (request.method === 'GET' && url.pathname === '/bfe/round-results') {
      try {
        const eventName = url.searchParams.get('event');
        const roundName = url.searchParams.get('round');
        if (!eventName) {
          return new Response(JSON.stringify({ error: 'event query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
        if (!eventRow) {
          return new Response(JSON.stringify({ ok: true, results: [], skins: [], cttp: [] }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        let results, skins, cttp;
        if (roundName) {
          results = (await env.DB.prepare(`SELECT * FROM bfe_round_results WHERE event_id = ? AND round_name = ? ORDER BY rank ASC`).bind(eventRow.id, roundName).all()).results;
          skins   = (await env.DB.prepare(`SELECT * FROM bfe_round_skins WHERE event_id = ? AND round_name = ? ORDER BY hole ASC`).bind(eventRow.id, roundName).all()).results;
          cttp    = (await env.DB.prepare(`SELECT * FROM bfe_round_cttp WHERE event_id = ? AND round_name = ? ORDER BY hole ASC`).bind(eventRow.id, roundName).all()).results;
        } else {
          results = (await env.DB.prepare(`SELECT * FROM bfe_round_results WHERE event_id = ? ORDER BY round_name ASC, rank ASC`).bind(eventRow.id).all()).results;
          skins   = (await env.DB.prepare(`SELECT * FROM bfe_round_skins WHERE event_id = ? ORDER BY round_name ASC, hole ASC`).bind(eventRow.id).all()).results;
          cttp    = (await env.DB.prepare(`SELECT * FROM bfe_round_cttp WHERE event_id = ? ORDER BY round_name ASC, hole ASC`).bind(eventRow.id).all()).results;
        }
        return new Response(JSON.stringify({ ok: true, results, skins, cttp }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── Round Groupings (Dev-77) ──────────────────────────────────────────
    // POST /bfe/round-groups — full-replace for ONE round, same
    // delete-then-insert lifecycle as round-results/skins/cttp: safe to
    // regenerate or hand-edit and re-save as many times as a Host wants
    // before the round tees off. PIN-gated — this decides who plays with
    // whom, same admin-only bar as event-config/round-results.
    if (request.method === 'POST' && url.pathname === '/bfe/round-groups') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_name, round_name, groups, strategy, labels, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!event_name || !round_name || !Array.isArray(groups)) {
        return new Response(JSON.stringify({ error: 'event_name, round_name, and groups (array of arrays) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      // Dev-78 (2Man draft): optional `labels` array, same length/order as
      // `groups` — labels[gi] is that group_index's team nickname, written
      // onto every player row in that group. Absent/short/blank entries are
      // just null, same as every ordinary (non-draft) Save.
      try {
        const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(event_name).first();
        if (!eventRow) {
          return new Response(JSON.stringify({ error: 'Unknown event_name — save the event config first' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventId = eventRow.id;
        await env.DB.prepare(`DELETE FROM bfe_round_groups WHERE event_id = ? AND round_name = ?`).bind(eventId, round_name).run();
        let placed = 0;
        for (let gi = 0; gi < groups.length; gi++) {
          const label = (Array.isArray(labels) && labels[gi]) ? String(labels[gi]).trim() || null : null;
          for (const playerName of (groups[gi] || [])) {
            if (!playerName) continue;
            await env.DB.prepare(
              `INSERT INTO bfe_round_groups (event_id, round_name, group_index, player_name, strategy, team_label) VALUES (?, ?, ?, ?, ?, ?)`
            ).bind(eventId, round_name, gi, playerName, strategy || null, label).run();
            placed++;
          }
        }
        return new Response(JSON.stringify({ ok: true, event_id: eventId, round_name, groups: groups.length, placed }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving groups: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/round-groups?event=<name>[&round=<name>] — flat rows if
    // &round is given the caller already knows which round it's asking
    // about; omitted returns every round's rows for the event so the
    // Portal (and BFE-Admin's own reload) can group them client-side by
    // round_name in one fetch instead of one request per round.
    if (request.method === 'GET' && url.pathname === '/bfe/round-groups') {
      try {
        const eventName = url.searchParams.get('event');
        const roundName = url.searchParams.get('round');
        if (!eventName) {
          return new Response(JSON.stringify({ error: 'event query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
        if (!eventRow) {
          return new Response(JSON.stringify({ ok: true, rows: [] }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        let rows;
        if (roundName) {
          rows = (await env.DB.prepare(`SELECT * FROM bfe_round_groups WHERE event_id = ? AND round_name = ? ORDER BY group_index ASC, player_name ASC`).bind(eventRow.id, roundName).all()).results;
        } else {
          rows = (await env.DB.prepare(`SELECT * FROM bfe_round_groups WHERE event_id = ? ORDER BY round_name ASC, group_index ASC, player_name ASC`).bind(eventRow.id).all()).results;
        }
        return new Response(JSON.stringify({ ok: true, rows }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── WCRP Memories (Dev-80) ──────────────────────────────────────────
    // POST /bfe/memories/upload — multipart/form-data, mirrors the main
    // worker's POST /photos/upload pipeline (compress-on-client, 25MB
    // server-side cap regardless of client checks, media_type inferred from
    // file.type/extension — never trusted verbatim), simplified: no EXIF-
    // filename dedup/window-skip logic (that's a bulk-import concern this
    // capture surface doesn't have) and no server-side section
    // classification (spec's render-time round placement is Step 7, not
    // built here — round_id is stored exactly as sent, NULL if omitted).
    // No PIN — same trust-based model as every other player-facing capture
    // in this app (Scorecard/CttP/photos): event_id + captured_by identify
    // the request, not a shared admin secret.
    // Body fields: event_id (or event_name), round_name?, captured_by, caption?,
    // tagged_players? (JSON array string), captured_at?, file.
    const MEMORIES_MAX_BYTES = 25 * 1024 * 1024;
    if (request.method === 'POST' && url.pathname === '/bfe/memories/upload') {
      try {
        const reqContentType = (request.headers.get('content-type') || '').toLowerCase();
        if (!reqContentType.includes('multipart/form-data')) {
          return new Response(JSON.stringify({ error: 'Expected multipart/form-data' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        let form;
        try { form = await request.formData(); } catch (e) {
          return new Response(JSON.stringify({ error: 'Invalid form data' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const eventIdRaw   = form.get('event_id');
        const eventName    = form.get('event_name');
        const roundNameRaw = form.get('round_name'); // Dev-80 fix — was round_id, see schema comment above
        const capturedBy   = form.get('captured_by');
        const caption      = form.get('caption') || null;
        const taggedRaw    = form.get('tagged_players');
        const capturedAt   = form.get('captured_at');
        let file = form.get('file');
        if (!file || typeof file === 'string') {
          for (const [, v] of form.entries()) {
            if (v && typeof v !== 'string') { file = v; break; }
          }
        }
        if (!capturedBy) {
          return new Response(JSON.stringify({ error: 'Missing captured_by' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (!file || typeof file === 'string') {
          return new Response(JSON.stringify({ error: 'Missing file' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (!env.PHOTOS_BUCKET) {
          return new Response(JSON.stringify({ error: 'PHOTOS_BUCKET binding not configured on this Worker yet' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }

        // event_id can arrive directly (Live Panel already resolved it via
        // the BFE-backed index) or by event_name (widget upload, resolved
        // here) — either is accepted, event_id preferred when both are sent.
        let eventId = eventIdRaw ? Number(eventIdRaw) : null;
        if (!eventId && eventName) {
          const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
          if (!eventRow) {
            return new Response(JSON.stringify({ error: 'Unknown event' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
          }
          eventId = eventRow.id;
        }
        if (!eventId) {
          return new Response(JSON.stringify({ error: 'event_id or event_name is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const roundName = (roundNameRaw !== null && roundNameRaw !== undefined && roundNameRaw !== '') ? String(roundNameRaw) : null;

        const fileBytes = await file.arrayBuffer();
        const fileSize   = file.size;
        const fileName   = file.name || '';
        if (fileSize > MEMORIES_MAX_BYTES) {
          return new Response(JSON.stringify({ error: `File too large (${(fileSize/1024/1024).toFixed(1)}MB) — 25MB max. For video, keep clips short.` }), { status: 413, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }

        const extFromName = (fileName && fileName.includes('.')) ? fileName.split('.').pop().toLowerCase() : '';
        const VIDEO_EXTS = ['mp4', 'mov', 'm4v', 'webm'];
        const looksLikeVideo = (file.type || '').startsWith('video/') || VIDEO_EXTS.includes(extFromName);
        const mediaType = looksLikeVideo ? 'video' : 'image';
        const ext = extFromName || (mediaType === 'video' ? 'mp4' : 'jpg');
        const isSpecificType = /^(image|video)\//.test(file.type || '');
        const storedContentType = isSpecificType ? file.type : (mediaType === 'video' ? 'video/mp4' : 'image/jpeg');
        // Own namespace under the shared bucket (spec's "Ownership" principle
        // — never the main worker's photos/<slug>/<section>/... prefix).
        const key = `bfe/${eventId}/${Date.now()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;

        await env.PHOTOS_BUCKET.put(key, fileBytes, { httpMetadata: { contentType: storedContentType } });

        let taggedPlayers = null;
        if (taggedRaw) {
          try {
            const parsed = JSON.parse(taggedRaw);
            if (Array.isArray(parsed) && parsed.length) taggedPlayers = JSON.stringify(parsed.filter(Boolean));
          } catch (e) { /* malformed tagging list — store nothing rather than fail the whole upload */ }
        }
        const capturedAtFinal = capturedAt || new Date().toISOString();

        const result = await env.DB.prepare(
          `INSERT INTO bfe_event_memories (event_id, round_name, media_type, r2_key, captured_by, caption, tagged_players, curation_status, captured_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 'approved', ?)`
        ).bind(eventId, roundName, mediaType, key, capturedBy, caption, taggedPlayers, capturedAtFinal).run();

        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id, r2_key: key, media_type: mediaType, event_id: eventId, round_name: roundName }), {
          headers: { 'Content-Type': 'application/json', ...corsHeaders }
        });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Upload error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/memories?event=<name>[&event_id=<id>][&round_name=<name>][&pin=]
    // Public callers (no pin) only ever see curation_status='approved',
    // enforced server-side same as GET /photos. Commissioner (pin) sees
    // everything so the curation view (Step 7, not built yet) has something
    // to work with later without this route needing to change.
    if (request.method === 'GET' && url.pathname === '/bfe/memories') {
      try {
        // Pinned to D1 primary — same read-replica-staleness fix already
        // applied to GET /bfe/events-list, GET /bfe/events, POST /bfe/events.
        const db = (typeof env.DB.withSession === 'function') ? env.DB.withSession('first-primary') : env.DB;
        const eventName  = url.searchParams.get('event');
        const eventIdQ   = url.searchParams.get('event_id');
        const roundNameQ = url.searchParams.get('round_name'); // Dev-80 fix — was round_id
        const pin        = url.searchParams.get('pin');
        const isAdmin    = String(pin) === '7797';

        let eventId = eventIdQ ? Number(eventIdQ) : null;
        if (!eventId && eventName) {
          const eventRow = await db.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
          eventId = eventRow ? eventRow.id : null;
        }
        if (!eventId) {
          return new Response(JSON.stringify({ ok: true, memories: [] }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        let sql = `SELECT id, event_id, round_name, media_type, captured_by, caption, tagged_players, section_label, is_trophy_moment, curation_status, captured_at, created_at FROM bfe_event_memories WHERE event_id = ?`;
        const binds = [eventId];
        if (roundNameQ) { sql += ` AND round_name = ?`; binds.push(roundNameQ); }
        if (!isAdmin) { sql += ` AND curation_status = 'approved'`; }
        sql += ` ORDER BY captured_at ASC`;
        const { results } = await db.prepare(sql).bind(...binds).all();
        const memories = results.map(r => ({ ...r, tagged_players: r.tagged_players ? JSON.parse(r.tagged_players) : [] }));
        return new Response(JSON.stringify({ ok: true, memories }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/memories/serve/:id — streams the R2 bytes. Public, no PIN,
    // same posture as GET /photos/serve/:id — nothing sensitive lives in an
    // approved capture that isn't already visible via the list route.
    if (request.method === 'GET' && url.pathname.startsWith('/bfe/memories/serve/')) {
      try {
        const memId = url.pathname.split('/bfe/memories/serve/')[1];
        const row = await env.DB.prepare(`SELECT r2_key, curation_status FROM bfe_event_memories WHERE id = ?`).bind(memId).first();
        if (!row || !env.PHOTOS_BUCKET) {
          return new Response('Not found', { status: 404, headers: corsHeaders });
        }
        const obj = await env.PHOTOS_BUCKET.get(row.r2_key);
        if (!obj) return new Response('Not found', { status: 404, headers: corsHeaders });
        const headers = new Headers(corsHeaders);
        obj.writeHttpMetadata(headers);
        headers.set('etag', obj.httpEtag);
        headers.set('cache-control', 'public, max-age=31536000, immutable');
        return new Response(obj.body, { headers });
      } catch (e) {
        return new Response('Error: ' + String(e.message || e), { status: 500, headers: corsHeaders });
      }
    }

    // PATCH /bfe/memories/notes/:id — Dev-84: commissioner alignment
    // correction for notes, mirroring the photo PATCH just below (round_name
    // only — notes have no curation_status/is_trophy_moment/section_label
    // concept). Notes previously had POST + GET + DELETE but no way to just
    // move a misplaced one to the right round — this is what the Trip
    // Memories alignment widget in BFE-Admin.html calls. Checked BEFORE the
    // broader PATCH /bfe/memories/ handler below — same startsWith
    // collision as the DELETE routes above, so an id of "notes/5" doesn't
    // get swallowed by the generic photo route first.
    if (request.method === 'PATCH' && url.pathname.startsWith('/bfe/memories/notes/')) {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const noteId = url.pathname.split('/bfe/memories/notes/')[1];
      if (String(body.pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (body.round_name === undefined) {
        return new Response(JSON.stringify({ error: 'No recognized fields to update' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        await env.DB.prepare(`UPDATE bfe_event_memory_notes SET round_name = ? WHERE id = ?`)
          .bind(body.round_name === null ? null : String(body.round_name), noteId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // PATCH /bfe/memories/:id — commissioner curation (Step 7 will build the
    // UI that calls this; the route itself is built now so upload/list/serve/
    // delete/PATCH ship as one complete surface). PIN-gated — same admin bar
    // as every other host-only write in this file. Accepts any subset of
    // curation_status ('approved'|'rejected'), is_trophy_moment, round_name
    // (reassign — corrects a mis-timed auto/manual placement), section_label.
    if (request.method === 'PATCH' && url.pathname.startsWith('/bfe/memories/')) {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const memId = url.pathname.split('/bfe/memories/')[1];
      if (String(body.pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const fields = [];
      const binds = [];
      if (body.curation_status !== undefined && ['approved', 'rejected'].includes(body.curation_status)) {
        fields.push('curation_status = ?'); binds.push(body.curation_status);
      }
      if (body.is_trophy_moment !== undefined) { fields.push('is_trophy_moment = ?'); binds.push(body.is_trophy_moment ? 1 : 0); }
      if (body.round_name !== undefined) { fields.push('round_name = ?'); binds.push(body.round_name === null ? null : String(body.round_name)); }
      if (body.section_label !== undefined) { fields.push('section_label = ?'); binds.push(body.section_label || null); }
      if (!fields.length) {
        return new Response(JSON.stringify({ error: 'No recognized fields to update' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        binds.push(memId);
        await env.DB.prepare(`UPDATE bfe_event_memories SET ${fields.join(', ')} WHERE id = ?`).bind(...binds).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /bfe/memories/notes/:id — Dev-104: notes had a POST + GET all
    // along but no way to remove one — surfaced doing pre-event test-data
    // cleanup (real 2026 Wally Cup rehearsal notes needed deleting and there
    // was nowhere to send that request). Same two-path auth as DELETE
    // /bfe/memories/:id: ?pin=7797 (any), or ?requested_by=<name> matching
    // the row's own `player` (verified server-side). No R2 object to clean
    // up — notes are D1-only. Checked BEFORE the broader
    // /bfe/memories/:id DELETE below since that one matches on
    // startsWith('/bfe/memories/') and would otherwise swallow this path
    // first and 404 on an id of "notes/5".
    if (request.method === 'DELETE' && url.pathname.startsWith('/bfe/memories/notes/')) {
      try {
        const noteId      = url.pathname.split('/bfe/memories/notes/')[1];
        const pin         = url.searchParams.get('pin');
        const requestedBy = url.searchParams.get('requested_by');
        const isAdmin     = String(pin) === '7797';
        const row = await env.DB.prepare(`SELECT player FROM bfe_event_memory_notes WHERE id = ?`).bind(noteId).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const norm = s => (s || '').trim().toLowerCase();
        const isOwner = requestedBy && norm(requestedBy) === norm(row.player);
        if (!isAdmin && !isOwner) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        await env.DB.prepare(`DELETE FROM bfe_event_memory_notes WHERE id = ?`).bind(noteId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // DELETE /bfe/memories/:id — same two-path auth as DELETE /photos/:id:
    // ?pin=7797 (any), or ?requested_by=<name> matching the row's own
    // captured_by (verified server-side, never trusted from the client).
    // Permanent — R2 object + D1 row both go, no trash/undo, same posture as
    // /photos.
    if (request.method === 'DELETE' && url.pathname.startsWith('/bfe/memories/')) {
      try {
        const memId       = url.pathname.split('/bfe/memories/')[1];
        const pin         = url.searchParams.get('pin');
        const requestedBy = url.searchParams.get('requested_by');
        const isAdmin     = String(pin) === '7797';
        const row = await env.DB.prepare(`SELECT r2_key, captured_by FROM bfe_event_memories WHERE id = ?`).bind(memId).first();
        if (!row) {
          return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const norm = s => (s || '').trim().toLowerCase();
        const isOwner = requestedBy && norm(requestedBy) === norm(row.captured_by);
        if (!isAdmin && !isOwner) {
          return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        if (env.PHOTOS_BUCKET) { await env.PHOTOS_BUCKET.delete(row.r2_key); }
        await env.DB.prepare(`DELETE FROM bfe_event_memories WHERE id = ?`).bind(memId).run();
        return new Response(JSON.stringify({ ok: true }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Delete error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/memories/notes — same trust model as upload (no PIN, player
    // + event identify the row). Body: event_id|event_name, round_name?,
    // player, note (character cap enforced client-side per spec §9's 500
    // decision — server just stores whatever arrives, same posture as the
    // main worker's own /notes route).
    if (request.method === 'POST' && url.pathname === '/bfe/memories/notes') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { event_id, event_name, round_name, player, note } = body; // Dev-80 fix — was round_id
      if (!player || !note) {
        return new Response(JSON.stringify({ error: 'player and note are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        let eventId = event_id ? Number(event_id) : null;
        if (!eventId && event_name) {
          const eventRow = await env.DB.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(event_name).first();
          eventId = eventRow ? eventRow.id : null;
        }
        if (!eventId) {
          return new Response(JSON.stringify({ error: 'Unknown event' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const result = await env.DB.prepare(
          `INSERT INTO bfe_event_memory_notes (event_id, round_name, player, note) VALUES (?, ?, ?, ?)`
        ).bind(eventId, round_name || null, player, note).run();
        return new Response(JSON.stringify({ ok: true, id: result.meta.last_row_id }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error saving note: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/memories/notes?event=<name>[&event_id=]  — open read, same as
    // GET /bfe/memories (notes carry no curation gate — spec has no
    // reject-by-exception concept for notes, only for photos/video).
    if (request.method === 'GET' && url.pathname === '/bfe/memories/notes') {
      try {
        // Pinned to D1 primary — see matching comment on GET /bfe/memories above.
        const db = (typeof env.DB.withSession === 'function') ? env.DB.withSession('first-primary') : env.DB;
        const eventName = url.searchParams.get('event');
        const eventIdQ  = url.searchParams.get('event_id');
        let eventId = eventIdQ ? Number(eventIdQ) : null;
        if (!eventId && eventName) {
          const eventRow = await db.prepare(`SELECT id FROM bfe_events WHERE event_name = ?`).bind(eventName).first();
          eventId = eventRow ? eventRow.id : null;
        }
        if (!eventId) {
          return new Response(JSON.stringify({ ok: true, notes: [] }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const { results } = await db.prepare(
          `SELECT * FROM bfe_event_memory_notes WHERE event_id = ? ORDER BY created_at ASC`
        ).bind(eventId).all();
        return new Response(JSON.stringify({ ok: true, notes: results }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Database error: ' + String(e.message || e) }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/jotform/submissions?formId=<id>&filter=<url-encoded JSON>&limit=<n>
    // Mirrors api.jotform.com/form/:id/submissions's own contract exactly
    // (same {responseCode, message, content} envelope) so BFE-Admin.html's
    // jfFetchSubmissions() barely changed — just swapped which URL it calls.
    // No PIN: this only ever surfaces the same submission data the Admin
    // panel already displayed with the key sitting in plain client-side JS,
    // so nothing gets MORE exposed by opening it up — same posture as
    // GET /bfe/event-config above.
    if (request.method === 'GET' && url.pathname === '/bfe/jotform/submissions') {
      const formId = url.searchParams.get('formId');
      if (!formId) {
        return new Response(JSON.stringify({ error: 'formId query param is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const filter = url.searchParams.get('filter');
      const limit  = url.searchParams.get('limit') || '1000';
      const jfUrl = `${JF_API}/form/${encodeURIComponent(formId)}/submissions?apiKey=${JOTFORM_API_KEY}&limit=${encodeURIComponent(limit)}` +
                    (filter ? `&filter=${encodeURIComponent(filter)}` : '');
      try {
        const jfRes = await fetch(jfUrl);
        const jfJson = await jfRes.json();
        return new Response(JSON.stringify(jfJson), { status: jfRes.status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Jotform proxy error: ' + String(e.message || e) }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // POST /bfe/jotform/submissions — body: { formId, fields: {qid: value, ...}, pin }
    // PIN-gated like the other admin write routes above: unlike the GET side,
    // a raw client fetch could always READ with the key visible in Network
    // tab, but couldn't WRITE without also copying that key out — so this is
    // a genuinely new capability once proxied, and gets the same 7797 gate
    // event-config/venue-tee-catalog already use rather than being left open.
    if (request.method === 'POST' && url.pathname === '/bfe/jotform/submissions') {
      let body;
      try { body = await request.json(); } catch (e) {
        return new Response(JSON.stringify({ error: 'Invalid JSON' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const { formId, fields, pin } = body;
      if (String(pin) !== '7797') {
        return new Response(JSON.stringify({ error: 'Unauthorized' }), { status: 403, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!formId || !fields || typeof fields !== 'object') {
        return new Response(JSON.stringify({ error: 'formId and fields (object) are required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      const params = new URLSearchParams();
      for (const [qid, value] of Object.entries(fields)) {
        params.set(`submission[${qid}]`, String(value));
      }
      try {
        const jfRes = await fetch(`${JF_API}/form/${encodeURIComponent(formId)}/submissions?apiKey=${JOTFORM_API_KEY}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: params.toString()
        });
        const jfJson = await jfRes.json();
        return new Response(JSON.stringify(jfJson), { status: jfRes.status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'Jotform proxy error: ' + String(e.message || e) }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // ── GolfCourseAPI proxy (Dev-86, venue management — BF_BFE_NextGen_Spec.md
    // §1: "GC-API-first, D1 as cache + fallback"). Unlike JOTFORM_API_KEY above
    // (a known, already-flagged hardcoded-secret gap), this key is a real
    // Worker secret (env.GOLFCOURSE_API_KEY — set via `wrangler secret put` or
    // the Cloudflare dashboard, never committed to this file) — it must never
    // reach a browser. Read-only lookups only: GolfCourseAPI's own write
    // endpoints need a paid tier and aren't part of this proxy. These two
    // routes never write to D1 themselves — Venue Manager (portal.html) uses
    // their results to let the commissioner pick a tee, which is then saved
    // via POST /bfe/venue-tees above (a separate, explicit step) rather than
    // anything here auto-applying data. Confirmed live response shapes
    // against the real API (2026-09-24):
    //   GET /v1/search?search_query=X ->
    //     { courses: [{ id, club_name, course_name,
    //                    location: { city, state, latitude, longitude, ... } }] }
    //   GET /v1/courses/:id ->
    //     { course: { id, club_name, course_name, location: {...},
    //                  tees: { male: [tee...], female: [tee...] } } }
    //     each tee: { tee_name, course_rating, slope_rating, total_yards,
    //                 par_total, holes: [{ par, yardage, handicap } x18] }
    const GC_API_BASE = 'https://api.golfcourseapi.com';

    // GET /bfe/coursedata/search?q=<name>
    if (request.method === 'GET' && url.pathname === '/bfe/coursedata/search') {
      const q = (url.searchParams.get('q') || '').trim();
      if (!q) {
        return new Response(JSON.stringify({ error: 'q (search query) is required' }), { status: 400, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      if (!env.GOLFCOURSE_API_KEY) {
        return new Response(JSON.stringify({ error: 'GolfCourseAPI is not configured on this Worker yet (missing GOLFCOURSE_API_KEY secret)' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const gcRes = await fetch(`${GC_API_BASE}/v1/search?search_query=${encodeURIComponent(q)}`, {
          headers: { 'Authorization': 'Key ' + env.GOLFCOURSE_API_KEY }
        });
        const gcJson = await gcRes.json();
        if (!gcRes.ok) {
          return new Response(JSON.stringify({ error: gcJson.message || `GolfCourseAPI search failed (${gcRes.status})` }), { status: gcRes.status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const courses = (gcJson.courses || []).map(c => ({
          id: c.id,
          club_name: c.club_name,
          course_name: c.course_name,
          city: c.location?.city ?? null,
          state: c.location?.state ?? null,
          latitude: c.location?.latitude ?? null,
          longitude: c.location?.longitude ?? null
        }));
        return new Response(JSON.stringify({ ok: true, courses }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'GolfCourseAPI search error: ' + String(e.message || e) }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    // GET /bfe/coursedata/courses/:id — full tee/hole detail for one course.
    const courseDetailsMatch = url.pathname.match(/^\/bfe\/coursedata\/courses\/([^/]+)$/);
    if (request.method === 'GET' && courseDetailsMatch) {
      const courseId = decodeURIComponent(courseDetailsMatch[1]);
      if (!env.GOLFCOURSE_API_KEY) {
        return new Response(JSON.stringify({ error: 'GolfCourseAPI is not configured on this Worker yet (missing GOLFCOURSE_API_KEY secret)' }), { status: 500, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
      try {
        const gcRes = await fetch(`${GC_API_BASE}/v1/courses/${encodeURIComponent(courseId)}`, {
          headers: { 'Authorization': 'Key ' + env.GOLFCOURSE_API_KEY }
        });
        const gcJson = await gcRes.json();
        if (!gcRes.ok) {
          return new Response(JSON.stringify({ error: gcJson.message || `GolfCourseAPI course lookup failed (${gcRes.status})` }), { status: gcRes.status, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
        }
        const c = gcJson.course || {};
        // Flatten male+female tees into one list with a `gender` tag — Venue
        // Manager's own model (bfe_venue_tee_catalog) is "same tee for
        // everyone" or "by HCP tier", not gendered, so this just gives the
        // commissioner every tee GC-API has on offer to choose from.
        const tees = [
          ...(c.tees?.male || []).map(t => ({ ...t, gender: 'male' })),
          ...(c.tees?.female || []).map(t => ({ ...t, gender: 'female' }))
        ];
        return new Response(JSON.stringify({
          ok: true,
          id: c.id,
          club_name: c.club_name,
          course_name: c.course_name,
          latitude: c.location?.latitude ?? null,
          longitude: c.location?.longitude ?? null,
          tees
        }), { headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      } catch (e) {
        return new Response(JSON.stringify({ error: 'GolfCourseAPI course lookup error: ' + String(e.message || e) }), { status: 502, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
      }
    }

    return new Response(JSON.stringify({ error: 'Not found' }), { status: 404, headers: { 'Content-Type': 'application/json', ...corsHeaders } });
  }
};
