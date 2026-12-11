# Environment Board — build spec (v1)

Design output for the dashboard build story.

In this repo:
- `docs/index.html` — the page (markup only)
- `docs/styles.css` — design system
- `docs/js/` — ES modules, no bundler and no framework:
  - `time.js` Europe/London clock helpers
  - `schedule.js` schedule resolution — pure, unit tested
  - `model.js` config/state join, staleness, drift, exception lifecycle — pure, unit tested
  - `data.js` fetching and normalising `config/stacks.yaml` and
    `config/exceptions.yaml`, and separately loading environment state JSON
  - `dom.js` escaping helpers
  - `render.js` DOM output
  - `main.js` wiring
- `tests/` — dashboard unit tests, `npm run test:dashboard` (Node's built-in runner, no
  dependencies); CI: `.github/workflows/dashboard-tests.yaml`
- `tests/data-validation/` — schema and data validation, `npm run test:data` (test-only
  schema dependencies); CI: `.github/workflows/data-validation.yaml`, triggered by changes
  to `config/**`, `config-test/**`, `state/environments/**`, `schemas/**` or the exception
  request files listed in §10
- `config/stacks.yaml` — sample stack configuration (declared intent)
- `config/exceptions.yaml` — sample dated exception requests (workflow-owned)
- `config-test/stacks.yaml` — fictional stacks for the exception request form (§10)
- `config-test/exceptions.yaml` — fictional exceptions written by the approval workflow (§11)
- `schemas/stacks.schema.json` — stack configuration contract
- `schemas/exceptions.schema.json` — exception request contract
- `schemas/environment-state.schema.json` — observed-state contract
- `state/environments/dev.json`, `ste.json` — sample observed state

Run locally with `npm run serve` and open http://localhost:8000.
Add `?ref=BRANCH` to read data from a branch before it is merged.

## 1. Purpose and audience

Delivery Managers, not engineers. It answers four questions: is my stack up, when does it
shut down, whose is it, and is my exception request actually going to take effect.

It replaces the manually maintained EA Confluence "Environment Status" table.

## 2. Hosting and data flow

Static site, GitHub Pages, public. No framework, no build step.

Because the repo is public the browser fetches source files directly — there is no
server-side merge, no generated `data.json`, and no rebuild when state changes:

    https://raw.githubusercontent.com/hmcts/cpp-auto-shutdown/main/config/stacks.yaml
    https://raw.githubusercontent.com/hmcts/cpp-auto-shutdown/main/config/exceptions.yaml
    https://raw.githubusercontent.com/hmcts/cpp-auto-shutdown/main/state/environments/<env>.json

- The browser loads both configuration files and joins them into the unchanged internal
  `{ stacks, exceptions }` model before combining that intent with observed state.
- `raw.githubusercontent.com` sends `access-control-allow-origin: *` and `cache-control: max-age=300`.
- Poll every 60s AND on `visibilitychange` (a DM may leave the tab open all day).
- Source-data changes require no Pages rebuild; redeploy is only needed when the HTML/JS
  itself changes.
- Freshness ceiling is ~5 min (CDN), but the state file itself only changes every 30–60 min
  (379 every 30 min, 416 hourly), so this is as fresh as the data ever gets.
- Both configuration files are YAML, parsed in the browser with `js-yaml` 4.1.0 from cdnjs.
  DECIDED: YAML stays, because config is what humans read and review in PRs, and it carries
  explanatory comments that JSON cannot. Note that js-yaml turns an unquoted `2026-09-08`
  into a `Date`; `toIsoDate()` normalises it.
- Bank holidays come from `https://www.gov.uk/bank-holidays.json` (england-and-wales), which
  sends `access-control-allow-origin: *`. If it is unavailable the board carries on and simply
  treats the day as an ordinary weekday.

On fetch failure: keep the last good render, show a banner stating the data could not be
refreshed and when it last loaded. Never silently show stale data as if it were current.

## 3. Data contract

The two configuration documents are combined and then joined to observed state on stack ID.
The dashboard is read-only; it writes to none of these files.

**config/stacks.yaml** — declared stack intent. It requires `defaults`,
`exception_windows`, and `stacks`. Defaults require `timezone`, `startup`, `shutdown`,
`weekdays_only`, and `bank_holidays_source`. Each stack requires `id`, `environment`,
`components`, `owner`, `used_for`, `urls`, and `notes`. `environment` is `dev` or `ste`;
component values are `AKS`, `IaaS`, or `PaaS`; and available exception windows are
`06:00-19:00`, `06:00-21:00`, `06:00-23:00`, and `24h`. It carries the baseline defaults,
available exception windows, and stack definitions, but no dated requests.

**config/exceptions.yaml** — workflow-owned dated exception requests. It requires an
`exceptions` array. Every request requires `request`, `reference`, `stacks`, `start`, `end`,
`window`, `requester`, `approver`, `applied`, and `justification`. Dates use `YYYY-MM-DD`;
`approver` may be a string or `null`; and `window` uses the same four values as
`exception_windows`. An exception may start and end on the same day, but its `end`
must not precede its `start`. CI checks this ordering after schema validation because
the schema validates the two dates independently.

Two further fields:
- `approved_at` (`YYYY-MM-DD`) is the London date approval was recorded, not the requested
  start date. It is required when `applied` is `true` and optional otherwise; it is never
  `null` — omit it. Nothing is written to the file without approval.
- `weekend` is optional; omit it for a weekday-only exception (never `null`). It requires
  `days` (a non-empty, duplicate-free list of `saturday`, `sunday`, `bank_holiday`) and
  `window` (the same four values), and allows no other properties.

```yaml
- request: 123
  reference: TEST-123
  stacks: [DEVCCM99]
  start: "2027-06-11"        # Friday
  end: "2027-06-14"          # Monday, inclusive
  window: "06:00-21:00"      # weekday hours
  weekend: { days: [saturday], window: "24h" }
  requester: example-requester
  approver: example-approver
  approved_at: "2027-06-01"
  applied: true
  justification: "Testing over the weekend."
```

**state/environments/<env>.json** — observed state. One record per stack, replaced in place,
never appended. The document requires `environment` (`dev` or `ste`) and `stacks`. Every
stack record requires `stack`, `stackComponents`, `aggregateStatus`, `observedAt`,
`sourcePipeline`, `sourceRunId`, and `components`. `stackComponents` uses `AKS`, `IaaS`, and
`PaaS`; aggregate status is `started`, `stopped`, or `partial`. All component keys (`aks`,
`iaas`, and `paas`) are present: membership in `stackComponents` determines whether a
component is used. A listed component is an object requiring `requested`, `status`,
`verified`, and `reason`; an unlisted component is literal `null`. Component status is
`started` or `stopped`. Per the observed-state design:

    {
      "stack": "steccm13",
      "stackComponents": ["AKS"],
      "aggregateStatus": "started",         // started | stopped | partial
      "observedAt": "2026-09-03T04:12:25Z", // last SUCCESSFUL verified observation
      "sourcePipeline": 402,
      "sourceRunId": 825735,
      "components": {
        "paas": null,                       // null = not part of this stack
        "iaas": null,
        "aks": { "requested": true, "status": "started",
                 "verified": true, "reason": "All requested AKS workloads ready" }
      }
    }

The data-validation workflow (`tests/data-validation/`) validates both YAML configuration
files and every `state/environments/*.json` file against the three schemas.

Invariants the UI must respect:
- A failed or missing verification writes NOTHING. The old record stays and `observedAt`
  stops advancing. `unknown` is never persisted. So a failed check is only detectable as age.
- `null` component means "not part of this stack" — not "stopped", not "missing".

Join edge cases:
- In config, no state record  -> "Never checked".
- In state, not in config     -> orphan; show with a "no longer in configuration" marker
                                 rather than dropping silently. Whether pipeline 167
                                 deletes the record or writes a tombstone is still open.
- `stackComponents` disagreeing with config's declared components -> surface as inconsistency.

## 4. Views

Three tabs, single page, shared filter state:

1. **Environments** (default) — the board.
2. **Calendar** — month grid, exceptions as bars spanning their date range, bank holidays marked.
3. **Exceptions** — Active now / Upcoming / Finished, grouped, with requester, approver and status.

Environment switcher: DEV, STE (SIT and NFT present but disabled, "reserved for expansion").

## 5. Environments tab — six columns

| # | Column        | Source                                                        |
|---|---------------|---------------------------------------------------------------|
| 1 | Stack         | config — id + component chips, lit by state                    |
| 2 | Owner (DM)    | config                                                         |
| 3 | Used for      | config                                                         |
| 4 | State now     | **state** — aggregateStatus + age flags                        |
| 5 | Shuts down    | baseline, or an applied exception covering today               |
| 6 | Exception req | exceptions — lifecycle state + date window + request link      |

Stack definitions and exceptions supply five columns. Only column 4 comes from state.

Each column answers exactly one question. Column 5 must NOT restate the exception (which
request, whose, what dates) — that belongs to column 6. It says only what time the stack goes
off today: `19:00 · today` on the baseline, with the qualifier `changed by exception` when an
applied exception is what moved it, or `Stays on · Running 24h by exception`.

Baseline days carry no qualifier at all. 19:00 is simply what every stack does, so there is
nothing to explain — and a qualifier there would read as though something had altered the
schedule when nothing had.

Summary tiles above the table: Up now / Shut down / Needs attention.
Filters: free-text search, owner select, and a single "Needs attention only" toggle.

## 6. Derivation rules

**Baseline applies to every stack**: 06:00–19:00, weekdays only, Europe/London.

There are no permanent per-stack alterations. The always-on stacks that exist on the EA
Confluence page do not carry over — after the migration, an applied exception is the only
thing that can change any stack's hours, and exceptions always carry start and end dates, so
they expire and have to be re-justified.

The stack entries hold identity and ownership only (id, environment, components, owner,
used_for, urls, notes). The baseline is shared and exceptions live in their own file.

**Exception windows**: `06:00-19:00`, `06:00-21:00`, `06:00-23:00`, `24h`.

**Exception day rules** (agreed target — the dashboard and scheduler do not implement these
yet and still treat weekends and bank holidays as part of the date range; later tickets change them):
- An exception applies from `start` through `end`, both inclusive. A window can start on each
  eligible date in that range.
- Each date is classified bank holiday first, then Saturday/Sunday, otherwise weekday. A
  weekday uses `window`. A Saturday, Sunday or bank holiday uses `weekend.window`, but only if
  that day is in `weekend.days`.
- A bank holiday must be listed as `bank_holiday` to start a window. Otherwise — including
  when there is no `weekend` block, and even if it falls on a weekday or a selected Saturday
  or Sunday — no new window starts that day and the stack normally stays shut down.
- A `24h` window runs from 06:00 London time until 06:00 the next day, even if that day is
  not selected or is after `end`. A `24h` window started the previous day therefore still
  continues until 06:00 on an unselected day, including a bank holiday.
- Outside a window the baseline applies. The next day's own schedule takes effect at 06:00.

In the example in §3, Friday runs until 21:00, Saturday runs from 06:00 until 06:00 on Sunday,
Sunday is not selected so it then reverts to the baseline (shut down), and Monday runs until 21:00.

**Bank holidays**: from https://www.api.gov.uk/gds/bank-holidays/ (England & Wales).
Stacks stay down on a bank holiday unless an applied exception lists `bank_holiday`. Cache
the response; it changes yearly.

**State now** — from the state record, never inferred from the clock:
- `started` -> "Up"
- `stopped` -> "Shut down"
- `partial` -> "Partly up" (warning colour) — components disagree
- no record -> "Not known" + flag "Never checked"

**Component chips** sit in column 1 and carry the per-component reading. Only the components
a stack actually has are rendered — an STE stack shows `AKS` alone, never a greyed-out IaaS
and PaaS it will never have — and each chip is lit when that component is up, dim when it is
down or unverified.

So a `partial` stack reads "Partly up" with `AKS` and `IaaS` lit and `PaaS` dim, and the
missing piece is visible without expanding the row. The detail panel still gives each
component's status, verified flag and `reason` string.

**Staleness** — measured in scheduled transitions, NOT in hours.

`observedAt` only advances when something *acts* on a stack: 416 triggers only the stacks
requiring action, and 379 invokes 375 only on a mismatch. Under healthy operation a stack is
therefore observed about twice a day, at startup and at shutdown. That rules out a flat
threshold: anything short enough to be useful flags every stack overnight, and the gaps that
are legitimately long are very long —

| Gap with nothing wrong                        | Duration |
|-----------------------------------------------|----------|
| Weekday shutdown 19:00 -> next startup 06:00   | 11h      |
| Friday shutdown -> Monday startup              | 59h      |
| Friday -> Tuesday, bank holiday Monday         | 83h      |

The rule:

> A record is stale once **two consecutive scheduled transitions** have passed with no new
> observation.

One missed transition is deliberately tolerated. The pipeline already fails, alerts and
retries on the next run, so flagging at the first miss duplicates an alert the platform team
already has and flaps on failures that self-heal. Two misses means it has not self-healed,
which is the thing only this board can say.

Days on which a stack never runs contribute no transitions, so weekends and bank holidays are
skipped without special-casing.

**Backstop**: a stack under a long 24h exception never transitions, so nothing can be counted
for it, and since nothing acts on it nothing observes it either. Those fall back to
`MAX_OBSERVATION_AGE_HOURS` (72) — three days with no verification at all means we have lost
sight of it. The same fallback covers a stack too newly added to have two transitions behind
it.

The cap deliberately does **not** apply to stacks that do transition: a legitimate
Friday-to-Tuesday gap over a bank holiday runs to ~83 hours, so an age cap there would flag
healthy stacks every long weekend — which is precisely why the primary rule counts
transitions rather than hours.

Flag text: "Last checked Xh ago — expected updates have not arrived". The value shown is
still real, just no longer being maintained.

**Drift**: observed status != what config expects right now, on a non-stale, non-partial
record. Shown as a quiet per-row flag, "Not what the schedule says — ask the platform team".
NOT a summary tile and NOT a filter in v1.

Drift and staleness are complementary, and the one-transition tolerance is what makes them
so. A startup that fails at 06:00 leaves the record one transition behind — still fresh — so
the row reports drift immediately (config expects `started`, the record says `stopped`).
Staleness only follows later if nothing recovers. A shorter staleness window would suppress
drift in exactly the case that matters most.

## 7. Exception lifecycle

Driven by whether the change is approved, whether it has been applied, and whether its dates
have arrived.

| State                   | Condition                                | Warning on the row                                          |
|-------------------------|------------------------------------------|-------------------------------------------------------------|
| Not approved            | not applied, no approver, window ahead   | Won't apply — stack still shuts down. Needs approving by <date> |
| Not approved            | not applied, no approver, window open    | Window has opened and this is still not approved             |
| Approved, pending apply | not applied, approver set, window ahead  | none                                                         |
| Approved, not applied   | not applied, approver set, window open   | Window has opened but this is not in effect                  |
| Approved from <date>    | applied, window in the future            | none                                                         |
| Active now              | applied, today inside window             | none                                                         |
| Ended                   | window has passed                        | none                                                         |

**Approved and still ahead of its dates carries no warning.** The start and shutdown jobs
apply it themselves, so it is a normal in-flight state with nothing for anyone to do. Marking
it as a problem would train DMs to ignore the colour.

**The same state after the window opens is a problem**, because the stack is shutting down
during a window someone approved. That is when it earns a warning — and note the two open-
window states need different people: one needs an approver, the other has been approved and
has still not taken effect.

On the word "yet": it belongs only where something really is in motion. "Not applied to the
schedule yet" is honest for a pending-apply request, because the jobs will pick it up.
Anywhere a human has to act first it would imply progress that is not happening.

Automation reads only applied configuration, so an unapplied request has no effect. That is
the one piece of pipeline mechanics a DM has to understand, so it stays on the row.

Calendar and Exceptions tab must derive their labels from the same function as the table so
the three views cannot drift apart.

## 8. Detail row (expand per stack)

- Per-component verification: component, status, verified flag, and the `reason` string
- `observedAt` age, with the stale explanation if applicable
- `sourcePipeline` and `sourceRunId`, linked to the ADO run
- URLs and notes from config

## 9. Acceptance criteria

- [ ] Three tabs: Environments, Calendar, Exceptions
- [ ] Environments shows the six columns above, sourced as specified
- [ ] State is read from the state file and never inferred from the clock
- [ ] `partial` renders as "Partly up", with the down component's chip visibly dim
- [ ] Stale and never-checked render differently and are not conflated
- [ ] Exception states use the outcome wording in §7, with consequence text on blocked states
- [ ] Baseline, exception windows, selected weekend/bank-holiday days (§6) and bank-holiday
      suppression all honoured
- [ ] Data refreshes without a redeploy; failed fetch keeps last good render and warns
- [ ] Works on a laptop screen without horizontal page scroll; light and dark themes
- [ ] No secrets or tokens in client-side code
- [ ] All user-written text (owner, used_for, notes, justification) is HTML-escaped before
      it reaches the DOM — these fields originate in issue forms
- [ ] Tabs follow the APG tablist pattern: arrow keys, Home/End, roving tabindex
- [ ] Schedule rules covered by unit tests, including BST boundaries

## 10. Exception request form (TEST ONLY until cutover)

A GitHub issue form collects a request for one DEV or STE stack and a workflow checks it.
Approval and recording are described in §11. The check never trusts the `request-valid`
label: every event re-validates the issue.

- `.github/ISSUE_TEMPLATE/exception-request.yaml` — the form. It collects the stack,
  reference, inclusive start and end dates, weekday hours, optional weekend/bank-holiday days
  with their hours, and a justification. Times are London time.
- `config-test/stacks.yaml` — fictional stacks. The checker reads this file, not
  `config/stacks.yaml`. The form's stack dropdown is maintained by hand, and a data test
  fails if it differs from the DEV/STE stacks in this file. SIT and NFT are never eligible.
- `scripts/exceptions/` — `prepare-issue.js` keeps the justification aside because the parser
  splits on `###`; `check-request.js` validates and formats the result. `run-check.js` is no
  longer called by the workflow (`run-approval.js` replaced it) and is kept for now.
- `.github/workflows/exception-request-check.yaml` — on a labelled issue being opened or
  edited, or `approved`/`denied` being added: parse (`github-issue-parser`, pinned to a
  commit), then `run-approval.js` checks, decides and records (§11). If an opened or edited
  request cannot be checked, the run fails, `request-valid` is removed, `error-in-form` is
  added and the comment says so. Issue text reaches scripts only through environment
  variables. The workflow token has `contents: read` and `issues: write`.
- Issue forms and issue workflows run only from the default branch.

Checks: stack in the file and DEV/STE; reference 1-60 characters, no spaces, starting with a
letter or number; real dates with the end not before the start or in the past; a start of
today or earlier is valid with a warning, because exceptions are never applied
retrospectively; hours from the four windows; weekend hours chosen only with weekend days,
and a ticked Saturday or Sunday must fall within the dates; justification 1-2,000 characters.
Bank holidays are not looked up by the form check. Cutover points the checker and dropdown at
the real DEV/STE stacks and removes the test-only wording.

## 11. Exception approval and recording (TEST ONLY until cutover)

A valid, non-overlapping request is auto-approved or held for a person, then recorded as an
exception. Slack messages and housekeeping are separate. The writer reads and writes
`config-test/exceptions.yaml` only (the one `EXCEPTIONS_FILE` setting in `run-approval.js`);
cutover changes it to `config/exceptions.yaml`. The scheduler and dashboard do not read the
test file.

**Human approval is needed when any applies** (every reason is listed in the comment):
1. The request exceeds 2 days (DEV) or 3 days (STE), counting both dates.
2. It selects Saturday, Sunday or bank-holiday running.
3. Its weekday window is `24h` and continues into an unselected Saturday, Sunday or bank
   holiday. A bank holiday takes precedence, and a weekday window does not start on an
   unselected bank holiday.
4. Either window is `24h` and the stack already has three or more applied 24-hour requests
   approved today or in the previous six London dates.
5. Rule 3 cannot be decided because the GOV.UK England and Wales bank-holiday data is
   unavailable, invalid or does not cover the dates. The feed is fetched only for a weekday
   `24h` request that no other rule has caught, and a bad feed never auto-approves.

A request overlapping an applied exception for the same stack is a conflict: it is not
written or sent for approval, and the comment names the overlapping issues.

**Flow.** No rule applies: write, then comment, add `auto-approved` and close. A rule
applies: add `pending-approval` and comment with every reason and a hash of the issue body.
An approver adds `approved` or `denied`. For `approved`, the label is removed first; the
request must be pending and unchanged since review; the approver must not be the requester
and must be an **active** member of `cpp-auto-shutdown-approvers`, checked through the API
(a 404 means not verified). Any other API failure fails the run and approves nothing. The
label is added back only after a successful write. `denied` closes the request as not
planned and records nothing. Editing a reviewed request withdraws any approval.

**Recorded once.** After a write, the bot's confirmation carries `<!-- exception-recorded:N -->`.
If that marker or a stored entry exists, no second entry is ever written, even after pruning.
A failed write never confirms or closes the issue.

**Writing.** The entry holds the issue number, reference, stack, dates, windows, requester,
approver (`auto` or the approver's login), `approved_at` and the full justification. Comments
in the file are kept and the result is validated against the schema. The push goes to `main`
as a dedicated GitHub App, never forced. On every attempt the latest file is re-read and the
entries, overlap, policy and issue body re-checked; a rejected push is retried up to three
times, and any other git failure fails at once. The token reaches git only through
`GIT_ASKPASS`.

**Access.** A dedicated GitHub App (Contents read/write, Organization members read, no
webhooks) is installed only on this repository and is on the `main` pull-request bypass list.
Its ID and key are secrets `EXCEPTION_APP_ID` and `EXCEPTION_APP_PRIVATE_KEY` in the
`exception-automation` environment, restricted to `main`. `CODEOWNERS` gives the approvers
the workflow, scripts, form, schemas, test data and package files. Labels used: `exception-request`,
`request-valid`, `error-in-form`, `pending-approval`, `approved`, `auto-approved`, `denied`.
