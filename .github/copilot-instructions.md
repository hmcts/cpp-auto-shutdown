# Copilot instructions

## Commands

- Install test-only dependencies with `npm ci --ignore-scripts` (or `npm install --ignore-scripts`), then run all
  tests with `npm test`. Run only dashboard unit tests (`tests/dashboard/**/*.test.js`, no dependencies)
  with `npm run test:dashboard`, or only data validation (`tests/data-validation/**/*.test.js`) with
  `npm run test:data`. Run offline authentication checks (`tests/authentication/`) with
  `npm run test:auth`. Each CI workflow runs only its own suite. `npm test` never runs
  the manual GitHub App write probe.
- Run one test file with `node --test tests/dashboard/model.test.js` or
  `node --test tests/data-validation/schema.test.js`.
- Filter to one test by name, for example:
  `node --test --test-name-pattern="baseline boundaries are inclusive" tests/dashboard/schedule.test.js`.
- Serve the dashboard locally with `npm run serve`, then open
  `http://localhost:8000`.
- There is no separate build or lint script. Run the configured repository checks with
  `pre-commit run --all-files --show-diff-on-failure`.

## Architecture

This is a static, framework-free dashboard served from `docs/`; browser ES modules are
used directly without a build step. `docs/js/data.js` fetches the YAML configuration,
per-environment observed-state JSON, and England/Wales bank holidays. `model.js` joins
configured stack identity with observations and derives row status; `schedule.js` and
`time.js` resolve schedules and London wall-clock dates; `render.js` generates the board,
calendar, and exception views; `main.js` wires loading, refresh, filters, and navigation.

`config/stacks.yaml` describes declared stack intent; workflow-owned dated requests live in
`config/exceptions.yaml`; and `state/environments/*.json` records the last successful live
observation. Their contracts are defined by `schemas/stacks.schema.json`,
`schemas/exceptions.schema.json`, and `schemas/environment-state.schema.json`; `npm run test:data`
validates both YAML files and every environment JSON file. Keep these contracts separate:
the dashboard is read-only, and a failed verification leaves the last observed record in
place. CI is split: `dashboard-tests.yaml` runs dashboard unit tests on `docs/js/**` and `tests/dashboard/**`
changes, and `data-validation.yaml` runs data validation on `config/**`,
`state/environments/**`, and `schemas/**` changes. The Pages workflow publishes `docs/` on pushes to `main` that change `docs/**`;
state/config changes are read from the public repository at runtime and do not require a
Pages rebuild.

`authentication-tests.yaml` runs offline tests for the probe script and workflow using
dummy credentials and stubbed Git. `github-app-write-probe.yaml` is manual-only and
privileged. Never run it during tests or development. It uses the existing
`cpp-github-management` App and a protected administrator-configured environment.
See the README for prerequisites and the distinction from ADO authentication proof.

## Codebase conventions

- Keep schedule and model rules as pure functions, with explicit time/context inputs.
  Put London timezone and date helpers in `time.js`; do not use the machine's local
  timezone for schedule decisions. Cover BST/GMT boundaries in `tests/dashboard/schedule.test.js`.
- Every stack uses the weekday baseline of 06:00–19:00 Europe/London. An applied,
  date-bounded exception is the only override and takes precedence over weekends and
  bank holidays; unapplied exceptions do not affect the schedule. The exception schema now
  also has an optional `weekend` block and an `approved_at` date, with day rules in
  `docs/DESIGN.md` §6; the dashboard does not apply them yet.
- Preserve the intent/observation distinction: missing records mean “never checked,”
  `partial` is a known mixed result, and `null` components mean the stack does not have
  that component. Staleness is based on missed scheduled transitions, with the 72-hour
  backstop only when fewer than two due transitions are available.
- Centralize exception lifecycle wording/derivation in `model.js` so all dashboard views
  agree. Add or update tests in `tests/dashboard/model.test.js` when changing derived states.
- Owner, usage, notes, justification, and other issue-form values are user-written even
  when they arrive through repository files. Never interpolate them unescaped into
  `innerHTML`: use `esc()` in HTML templates or the escaping `html` tagged template from
  `dom.js`. Use `safeUrl()` for `href` values; it permits only HTTP(S) URLs.
- Keep browser data requests on the public raw-file URLs in `data.js`; do not switch to
  `api.github.com`, whose unauthenticated rate limit is shared by dashboard viewers.
- Data-validation tests treat the schemas as the contract. Validate the checked-in
  `config/*.yaml` and `state/environments/*.json` as-is, but build contract-test inputs
  inline (`stacksDocument()`, `exceptionsDocument()`, `stateDocument()` in
  `tests/data-validation/schema.test.js`), because workflows rewrite those files at runtime.
  Tests that write invalid files must use a `mkdtemp()` copy, never the real directories.
- Empty data is valid: `stacks: {}` in environment state and `exceptions: []` in
  `config/exceptions.yaml`. Write the empty list explicitly; a bare `exceptions:` parses
  as YAML `null` and fails the schema.
- Follow `security.md` for vulnerability reports; do not report vulnerabilities in
  public issues or pull requests.
- Run state-writer tests with `npm run test:state`; run one file with
  `node --test tests/state/<file>.test.js`. `npm test` includes state tests through
  npm's `posttest` lifecycle.
- State-writer scripts are Bash and must remain compatible with Bash 3.2 on macOS
  and ubuntu-latest. Validate new scripts with `bash -n`; parse workflow/action YAML
  using the installed `yaml` package.
- State tests must be offline and isolated with `mkdtemp()`. Use local bare Git
  repositories and dummy credentials; never use network remotes or real tokens.
- Tests must never write checked-in `config/**` or `state/**`; use temporary copies
  and remove their temp directories. Workflow contract tests belong in
  `tests/state/workflow-contracts.test.js`.
