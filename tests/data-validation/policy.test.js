import { test } from "node:test";
import assert from "node:assert/strict";
import { decidePolicy } from "../../scripts/exceptions/policy.js";

const today = "2026-09-08";
const request = (overrides = {}) => ({
  stack: "TESTDEV01", environment: "dev",
  start: "2026-09-09", end: "2026-09-10", window: "06:00-21:00",
  ...overrides
});
const previous = (overrides = {}) => ({
  request: 1, stacks: ["TESTDEV01"], start: "2026-09-06", end: "2026-09-06",
  window: "24h", approved_at: "2026-09-06", applied: true,
  ...overrides
});
const calendar = {
  dates: ["2026-09-10", "2026-09-11"],
  coverageStart: "2026-01-01",
  coverageEnd: "2026-12-31"
};
const normalCalendar = { ...calendar, dates: [] };

test("duration uses inclusive dates and environment limits", () => {
  assert.equal(decidePolicy(request(), [], today).approvalReasons.length, 0);
  assert.equal(decidePolicy(request({ end: "2026-09-11" }), [], today).approvalReasons.length, 1);
  assert.equal(decidePolicy(request({ environment: "ste", end: "2026-09-11" }), [], today).approvalReasons.length, 0);
  assert.equal(decidePolicy(request({ environment: "ste", end: "2026-09-12" }), [], today).approvalReasons.length, 1);
});

test("selected weekend or bank-holiday running needs approval", () => {
  for (const day of ["saturday", "sunday", "bank_holiday"]) {
    const result = decidePolicy(request({ weekend: { days: [day], window: "06:00-19:00" } }), [], today);
    assert.ok(result.approvalReasons.some(reason => reason.includes("weekend or bank-holiday")));
  }
});

test("24-hour history counts approved requests for this stack within seven London dates", () => {
  const prior = [
    previous({ request: 1, start: "2026-09-02", end: "2026-09-02", approved_at: "2026-09-02" }),
    previous({ request: 2, start: "2026-09-12", end: "2026-09-12", approved_at: "2026-09-08", window: "06:00-19:00", weekend: { days: ["saturday"], window: "24h" } }),
    previous({ request: 3, start: "2026-09-08", end: "2026-09-08", approved_at: "2026-09-08" }),
    previous({ request: 4, start: "2026-09-01", end: "2026-09-01", approved_at: "2026-09-01" }),
    previous({ request: 5, stacks: ["TESTSTE01"] }),
    previous({ request: 6, applied: false })
  ];
  const candidate = request({ window: "24h" });
  assert.equal(decidePolicy(candidate, prior.slice(0, 2), today, normalCalendar).approvalReasons.length, 0);
  assert.ok(decidePolicy(candidate, prior, today).approvalReasons.some(reason => reason.includes("three or more")));
  assert.equal(decidePolicy(candidate, [prior[0], ...prior.slice(3)], today, normalCalendar).approvalReasons.length, 0);
  const weekendOnly = request({ end: "2026-09-12", weekend: { days: ["saturday"], window: "24h" } });
  assert.ok(decidePolicy(weekendOnly, prior, today).approvalReasons.some(reason => reason.includes("three or more")));
  const bothWindows = { ...prior[1], window: "24h" };
  assert.equal(decidePolicy(candidate, [prior[0], bothWindows], today, normalCalendar).approvalReasons.length, 0);
});

test("24-hour windows spilling into Saturday or a bank holiday need approval", () => {
  const friday = request({ start: "2026-09-11", end: "2026-09-11", window: "24h" });
  const wednesday = request({ start: "2026-09-09", end: "2026-09-09", window: "24h" });
  for (const [candidate, holidays] of [[friday, normalCalendar], [wednesday, calendar]]) {
    assert.ok(decidePolicy(candidate, [], today, holidays).approvalReasons.some(reason =>
      reason.includes("continues into a weekend or bank holiday")));
  }
  assert.deepEqual(decidePolicy(wednesday, [], today, normalCalendar).approvalReasons, []);
});

test("a 24-hour weekday window does not start on an unselected bank holiday", () => {
  const friday = request({ start: "2026-09-11", end: "2026-09-11", window: "24h" });
  assert.deepEqual(decidePolicy(friday, [], today, calendar).approvalReasons, []);
});

test("the last requested day can spill into a bank holiday in the next year", () => {
  const candidate = request({ start: "2026-12-30", end: "2026-12-31", window: "24h" });
  const holidays = {
    dates: ["2027-01-01"], coverageStart: "2026-01-01", coverageEnd: "2027-01-02"
  };
  assert.ok(decidePolicy(candidate, [], today, holidays).approvalReasons.some(reason =>
    reason.includes("continues into a weekend or bank holiday")));
});

test("missing or out-of-coverage holiday data requires human approval", () => {
  const candidate = request({ start: "2026-12-31", end: "2026-12-31", window: "24h" });
  for (const holidays of [null, normalCalendar]) {
    assert.ok(decidePolicy(candidate, [], today, holidays).approvalReasons.some(reason =>
      reason.includes("classification is unavailable")));
  }
  assert.throws(() => decidePolicy(candidate, [], today, { dates: [], coverageStart: "bad", coverageEnd: "2026-12-31" }), /Invalid bank-holiday/);
});

test("overlap includes shared start or end dates, but not another stack or unapplied entry", () => {
  const entries = [
    previous({ request: 1, start: "2026-09-08", end: "2026-09-09" }),
    previous({ request: 2, start: "2026-09-10", end: "2026-09-12" }),
    previous({ request: 3, start: "2026-09-08", end: "2026-09-08" }),
    previous({ request: 4, start: "2026-09-09", end: "2026-09-10", stacks: ["TESTSTE01"] }),
    previous({ request: 5, start: "2026-09-09", end: "2026-09-10", applied: false })
  ];
  assert.deepEqual(decidePolicy(request(), entries, today).overlappingRequests, [1, 2]);
});

test("missing, malformed or future approval dates fail rather than undercount", () => {
  for (const approved_at of [undefined, "2026-02-30", "2026-09-09"]) {
    assert.throws(() => decidePolicy(request(), [previous({ approved_at })], today), /invalid approval date/);
  }
});

test("duplicate approved issue numbers fail rather than being counted twice", () => {
  assert.throws(() => decidePolicy(request(), [previous(), previous()], today), /appears more than once/);
});

test("bank-holiday data is needed only for a weekday 24-hour request no other rule has caught", () => {
  const wednesday = { start: "2026-09-09", end: "2026-09-09", window: "24h" };
  assert.equal(decidePolicy(request(wednesday), [], today).needsHolidayData, true);
  for (const overrides of [
    { ...wednesday, window: "06:00-21:00" },
    { ...wednesday, end: "2026-09-11" },
    { ...wednesday, weekend: { days: ["saturday"], window: "24h" } }
  ]) {
    assert.equal(decidePolicy(request(overrides), [], today).needsHolidayData, false, JSON.stringify(overrides));
  }
});

test("a busy stack needs no holiday data, and still reports a weekend spill-over without it", () => {
  const busy = [1, 2, 3].map(number => previous({ request: number, start: "2026-09-0" + number, end: "2026-09-0" + number }));
  const wednesday = decidePolicy(request({ start: "2026-09-09", end: "2026-09-09", window: "24h" }), busy, today, null);
  assert.equal(wednesday.needsHolidayData, false);
  assert.equal(wednesday.approvalReasons.length, 1);
  assert.ok(wednesday.approvalReasons[0].includes("three or more"));

  const friday = decidePolicy(request({ start: "2026-09-11", end: "2026-09-11", window: "24h" }), busy, today, null);
  assert.equal(friday.needsHolidayData, false);
  assert.equal(friday.approvalReasons.length, 2);
  assert.ok(friday.approvalReasons.some(reason => reason.includes("continues into a weekend")));
  assert.ok(friday.approvalReasons.some(reason => reason.includes("three or more")));
});
