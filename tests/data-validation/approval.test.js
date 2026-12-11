import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildEntry, hashBody, processEvent, recordedMarker, DECISION_MARKER } from "../../scripts/exceptions/approval.js";
import { checkRequest } from "../../scripts/exceptions/check-request.js";
import { addEntry, createGit, createStore, loadValidator, parseExceptions } from "../../scripts/exceptions/store.js";

const today = "2026-09-08"; // a Tuesday
const stacks = [{ id: "TESTDEV01", environment: "dev" }, { id: "TESTSTE01", environment: "ste" }];
const SCHEMA = fileURLToPath(new URL("../../schemas/exceptions.schema.json", import.meta.url));
const BODY = "the issue body as submitted";
const BOT = { login: "github-actions[bot]" };

const fields = (overrides = {}) => ({
  form_stack: "DEV - TESTDEV01", form_reference: "CPP-4880",
  form_start_date: "2026-09-09", form_end_date: "2026-09-10",
  form_weekday_window: "06:00-21:00 (stay up until 21:00)",
  form_weekend_days: [], form_weekend_window: "Not applicable",
  form_justification: "Release test", ...overrides
});

const stored = (overrides = {}) => ({
  request: 50, reference: "OLD-1", stacks: ["TESTDEV01"], start: "2026-08-01", end: "2026-08-01",
  window: "06:00-21:00", requester: "someone", approver: "auto", approved_at: "2026-08-01",
  applied: true, justification: "old", ...overrides
});

function setup({ input = fields(), exceptions = [], comments = [], labels = [], membership = "active", holidays, body = BODY, issueBody = body, state = "open" } = {}) {
  const calls = [];
  const issue = { number: 7, state, body: issueBody, user: { login: "Requester" }, labels: labels.map(name => ({ name })) };
  const log = (name, ...args) => calls.push([name, ...args]);
  const thread = [...comments];
  const api = {
    getIssue: async () => issue,
    listComments: async () => thread,
    createComment: async (_n, text) => { log("comment", text); thread.push({ id: 900 + thread.length, user: BOT, body: text }); },
    updateComment: async (id, text) => { log("update", text); const found = thread.find(c => c.id === id); if (found) found.body = text; },
    addLabels: async (_n, names) => log("add", ...names),
    removeLabel: async (_n, name) => log("remove", name),
    closeIssue: async (_n, reason) => log("close", reason)
  };
  const store = {
    writes: 0,
    read: async () => exceptions,
    write: async ({ build }) => {
      const result = await build(exceptions);
      if (result.stop) return result;
      log("write", result.entry);
      exceptions.push(result.entry);
      store.writes++;
      return { written: true, entry: result.entry };
    }
  };
  const context = event => ({
    event, issue, api, store, today,
    checked: checkRequest(input, { stacks, today }),
    payloadHash: hashBody(body),
    holidays: async () => {
      log("holidays");
      return holidays === undefined ? { dates: [], coverageStart: "2026-01-01", coverageEnd: "2026-12-31" } : holidays;
    },
    isApprover: async () => { if (membership instanceof Error) throw membership; return membership; }
  });
  const run = event => processEvent(context(event));
  const has = (name, text) => calls.some(([call, arg]) => call === name && (text === undefined || String(arg).includes(text)));
  return { run, calls, store, has, thread, exceptions };
}

const opened = { action: "opened" };
const approved = { action: "labeled", label: "approved", sender: "Approver" };
const pendingComment = (hash = hashBody(BODY)) =>
  ({ id: 1, user: BOT, body: `${DECISION_MARKER}\n<!-- exception-pending:${hash} -->\nreasons` });
const pendingIssue = { labels: ["pending-approval"], comments: [pendingComment()], input: fields({ form_weekend_days: ["Saturday"], form_weekend_window: "24h (run all day and night)", form_end_date: "2026-09-12" }) };

test("an invalid request is labelled and nothing is written", async () => {
  const t = setup({ input: fields({ form_start_date: "nonsense" }), labels: ["pending-approval"] });
  assert.equal((await t.run(opened)).outcome, "invalid");
  assert.equal(t.store.writes, 0);
  assert.ok(t.has("add", "error-in-form"));
  assert.ok(t.has("remove", "pending-approval"));
});

test("an ordinary request is auto-approved: written once, then confirmed, labelled and closed", async () => {
  const t = setup();
  const result = await t.run(opened);
  assert.equal(result.outcome, "recorded");
  assert.equal(t.store.writes, 1);
  assert.deepEqual(t.exceptions[0], {
    request: 7, reference: "CPP-4880", stacks: ["TESTDEV01"], start: "2026-09-09", end: "2026-09-10",
    window: "06:00-21:00", requester: "Requester", approver: "auto", approved_at: today, applied: true,
    justification: "Release test"
  });
  const order = t.calls.map(([name, arg]) => name === "comment" && String(arg).includes(recordedMarker(7)) ? "confirmation" : name);
  assert.ok(order.indexOf("write") < order.indexOf("confirmation"));
  assert.ok(order.indexOf("confirmation") < order.indexOf("close"));
  assert.ok(t.has("comment", recordedMarker(7)));
  assert.ok(t.has("add", "auto-approved"));
});

test("rules that need a person send the request to pending-approval with a hash and every reason", async () => {
  const t = setup({ input: fields({ form_end_date: "2026-09-12", form_weekend_days: ["Saturday"], form_weekend_window: "24h (run all day and night)" }) });
  const result = await t.run(opened);
  assert.equal(result.outcome, "pending");
  assert.equal(t.store.writes, 0);
  assert.ok(t.has("add", "pending-approval"));
  const body = t.thread.find(c => c.body.startsWith(DECISION_MARKER)).body;
  assert.ok(body.includes(`<!-- exception-pending:${hashBody(BODY)} -->`));
  assert.ok(body.includes("duration limit") && body.includes("weekend or bank-holiday"));
});

test("a Friday 24-hour request spilling into Saturday needs approval", async () => {
  const t = setup({ input: fields({ form_start_date: "2026-09-11", form_end_date: "2026-09-11", form_weekday_window: "24h (run all day and night)" }) });
  const result = await t.run(opened);
  assert.equal(result.outcome, "pending");
  assert.ok(result.reasons.some(reason => reason.includes("continues into a weekend")));
});

test("unavailable bank-holiday data sends a 24-hour weekday request for approval", async () => {
  const t = setup({ input: fields({ form_start_date: "2026-09-09", form_end_date: "2026-09-09", form_weekday_window: "24h (run all day and night)" }), holidays: null });
  const result = await t.run(opened);
  assert.equal(result.outcome, "pending");
  assert.ok(result.reasons.some(reason => reason.includes("classification is unavailable")));
});

test("the bank-holiday feed is fetched only when no other rule has caught the request", async () => {
  const plain = setup({ input: fields({ form_start_date: "2026-09-09", form_end_date: "2026-09-09", form_weekday_window: "24h (run all day and night)" }) });
  assert.equal((await plain.run(opened)).outcome, "recorded");
  assert.equal(plain.has("holidays"), true, "needed for a plain weekday 24h request");

  const caught = [
    ["weekend days selected", fields({ form_weekday_window: "24h (run all day and night)", form_weekend_days: ["Saturday"], form_weekend_window: "24h (run all day and night)", form_end_date: "2026-09-12" })],
    ["over the duration limit", fields({ form_weekday_window: "24h (run all day and night)", form_end_date: "2026-09-11" })],
    ["not a 24h weekday window", fields()]
  ];
  for (const [name, input] of caught) {
    const t = setup({ input });
    await t.run(opened);
    assert.equal(t.has("holidays"), false, name);
  }

  const busy = [1, 2, 3].map(request => stored({ request, start: `2026-09-0${request}`, end: `2026-09-0${request}`, window: "24h", approved_at: "2026-09-06" }));
  const history = setup({ exceptions: busy, input: fields({ form_start_date: "2026-09-09", form_end_date: "2026-09-09", form_weekday_window: "24h (run all day and night)" }) });
  assert.equal((await history.run(opened)).outcome, "pending");
  assert.equal(history.has("holidays"), false, "three recent 24-hour requests");
});

test("an overlapping request is marked as an error and not written", async () => {
  const t = setup({ exceptions: [stored({ request: 3, start: "2026-09-10", end: "2026-09-11" })] });
  const result = await t.run(opened);
  assert.equal(result.outcome, "overlap");
  assert.deepEqual(result.overlaps, [3]);
  assert.equal(t.store.writes, 0);
  assert.ok(t.has("add", "error-in-form") && t.has("remove", "request-valid"));
});

test("an authorised approver's approval is written, with the trigger label removed first and restored after", async () => {
  const t = setup(pendingIssue);
  const result = await t.run(approved);
  assert.equal(result.outcome, "recorded");
  assert.equal(t.exceptions[0].approver, "Approver");
  const order = t.calls.map(([name, arg]) => `${name}:${typeof arg === "string" ? arg : ""}`);
  assert.ok(order.indexOf("remove:approved") < order.indexOf("write:"));
  assert.ok(order.indexOf("write:") < order.indexOf("add:approved"));
  assert.ok(t.has("close", "completed"));
});

test("self-approval is rejected whatever the capitalisation", async () => {
  const t = setup(pendingIssue);
  const result = await t.run({ ...approved, sender: "REQUESTER" });
  assert.equal(result.outcome, "self-approval");
  assert.equal(t.store.writes, 0);
});

test("a person who is not an active team member, or cannot be verified, cannot approve", async () => {
  for (const [membership, wording] of [[null, "could not be verified"], ["pending", "not an active member"]]) {
    const t = setup({ ...pendingIssue, membership });
    const result = await t.run(approved);
    assert.equal(result.outcome, "not-authorised");
    assert.ok(t.has("comment", wording));
    assert.equal(t.store.writes, 0);
  }
});

test("a membership API failure fails the run and approves nothing", async () => {
  const t = setup({ ...pendingIssue, membership: new Error("HTTP 500") });
  await assert.rejects(t.run(approved), /HTTP 500/);
  assert.equal(t.store.writes, 0);
});

test("approval of a request that is not pending, or that changed since review, writes nothing", async () => {
  const notPending = setup({ input: pendingIssue.input });
  assert.equal((await notPending.run(approved)).outcome, "not-pending");
  const changed = setup({ ...pendingIssue, comments: [pendingComment(hashBody("an earlier body"))] });
  assert.equal((await changed.run(approved)).outcome, "changed");
  const editedSince = setup({ ...pendingIssue, issueBody: "edited after the label was added" });
  assert.equal((await editedSince.run(approved)).outcome, "changed");
  for (const t of [notPending, changed, editedSince]) assert.equal(t.store.writes, 0);
});

test("an issue edited just before the write is not recorded", async () => {
  const t = setup({ issueBody: "edited during the run" });
  assert.equal((await t.run(opened)).outcome, "changed");
  assert.equal(t.store.writes, 0);
});

test("a denial closes the issue without recording anything", async () => {
  const t = setup(pendingIssue);
  const result = await t.run({ action: "labeled", label: "denied", sender: "Approver" });
  assert.equal(result.outcome, "denied");
  assert.ok(t.has("close", "not_planned"));
  assert.equal(t.store.writes, 0);
});

test("a recorded issue is never written again, even after its entry is pruned", async () => {
  const marker = { id: 5, user: BOT, body: `${recordedMarker(7)}\nrecorded` };
  const present = setup({ exceptions: [stored({ request: 7 })], comments: [marker], state: "closed" });
  assert.equal((await present.run({ action: "edited" })).outcome, "already-recorded");
  const pruned = setup({ comments: [marker], state: "open" });
  assert.equal((await pruned.run({ action: "edited" })).outcome, "already-recorded");
  assert.ok(pruned.has("update") || pruned.has("comment", "no longer") || pruned.has("comment", "removed"));
  assert.ok(pruned.has("close"));
  const approvedAgain = setup({ ...pendingIssue, comments: [marker, pendingComment()], state: "open" });
  assert.equal((await approvedAgain.run(approved)).outcome, "already-recorded");
  for (const t of [present, pruned, approvedAgain]) assert.equal(t.store.writes, 0);
});

test("a stored entry whose confirmation failed is confirmed without a second write", async () => {
  const request = checkRequest(fields(), { stacks, today }).request;
  const entry = buildEntry(request, { number: 7, user: { login: "Requester" } }, "auto", today);
  const t = setup({ exceptions: [entry] });
  assert.equal((await t.run(opened)).outcome, "recovered");
  assert.equal(t.store.writes, 0);
  assert.ok(t.has("comment", recordedMarker(7)));
  assert.ok(t.has("close"));

  const differs = setup({ exceptions: [{ ...entry, end: "2026-09-30" }] });
  assert.equal((await differs.run(opened)).outcome, "recovered");
  assert.ok(differs.has("comment", "unchanged"));
  assert.equal(differs.store.writes, 0);
});

test("if comments cannot be checked the run fails and nothing is written", async () => {
  const t = setup();
  const context = { event: opened, issue: {}, api: { listComments: async () => { throw new Error("HTTP 403"); } } };
  await assert.rejects(processEvent(context), /HTTP 403/);
  assert.equal(t.store.writes, 0);
});

test("with real git, a concurrent overlapping approval is not written after the retry", async () => {
  const root = mkdtempSync(join(tmpdir(), "approval-test-"));
  const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const FILE = "config-test/exceptions.yaml";
  const validate = loadValidator(SCHEMA);
  try {
    git(root, "init", "--bare", "-b", "main", "remote.git");
    const clone = name => {
      git(root, "clone", "--quiet", "remote.git", name);
      git(join(root, name), "config", "user.name", "test");
      git(join(root, name), "config", "user.email", "test@example.com");
      return join(root, name);
    };
    const seed = clone("seed");
    git(seed, "checkout", "-b", "main");
    execFileSync("mkdir", ["-p", join(seed, "config-test")]);
    writeFileSync(join(seed, FILE), "exceptions: []\n");
    git(seed, "add", "-A");
    git(seed, "commit", "--quiet", "-m", "seed");
    git(seed, "push", "--quiet", "origin", "main");

    const dir = clone("worker");
    const other = clone("other");
    const real = createStore({ dir, file: FILE, schemaPath: SCHEMA, git: createGit({ dir }) });
    let competed = false;
    const store = {
      read: real.read,
      write: options => real.write({
        ...options,
        build: async exceptions => {
          const result = await options.build(exceptions);
          if (!competed) {
            competed = true;
            const path = join(other, FILE);
            writeFileSync(path, addEntry(readFileSync(path, "utf8"), stored({ request: 3, start: "2026-09-10", end: "2026-09-11" }), validate));
            git(other, "commit", "--quiet", "-am", "competing approval");
            git(other, "push", "--quiet", "origin", "main");
          }
          return result;
        }
      })
    };
    const t = setup();
    const result = await processEvent({
      event: opened, issue: { number: 7, state: "open", body: BODY, user: { login: "Requester" }, labels: [] },
      checked: checkRequest(fields(), { stacks, today }), payloadHash: hashBody(BODY), today,
      api: { listComments: async () => [], getIssue: async () => ({ number: 7, body: BODY, user: { login: "Requester" } }),
        createComment: async () => {}, updateComment: async () => {}, addLabels: async () => {}, removeLabel: async () => {}, closeIssue: async () => {} },
      store, holidays: async () => null, isApprover: async () => "active"
    });
    assert.equal(result.outcome, "overlap");
    assert.deepEqual(result.overlaps, [3]);
    assert.deepEqual(parseExceptions(git(root, "--git-dir=remote.git", "show", `main:${FILE}`), validate).map(item => item.request), [3]);
    assert.equal(t.store.writes, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
