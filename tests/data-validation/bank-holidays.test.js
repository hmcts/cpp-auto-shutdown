import { test } from "node:test";
import assert from "node:assert/strict";
import { fetchBankHolidays } from "../../scripts/exceptions/bank-holidays.js";

test("validates and sorts England and Wales dates and returns their bounds", async () => {
  const result = await fetchBankHolidays({
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({ "england-and-wales": { events: [
        { date: "2027-01-01" }, { date: "2026-01-01" }, { date: "2027-01-01" }
      ] } })
    })
  });
  assert.deepEqual(result, {
    dates: ["2026-01-01", "2027-01-01"],
    coverageStart: "2026-01-01",
    coverageEnd: "2027-01-01"
  });
});

test("returns null with a warning for unavailable and malformed feeds", async () => {
  const cases = [
    async () => { throw new TypeError("network failure"); },
    async () => ({ ok: false, status: 503 }),
    async () => ({ ok: true, json: async () => { throw new SyntaxError("invalid JSON"); } }),
    async () => ({ ok: true, json: async () => ({ "england-and-wales": { events: [{ date: "2026-02-30" }] } }) }),
    async () => ({ ok: true, json: async () => ({ "england-and-wales": { events: [] } }) })
  ];
  for (const fetchImpl of cases) {
    const warnings = [];
    assert.equal(await fetchBankHolidays({ fetchImpl, warn: message => warnings.push(message) }), null);
    assert.equal(warnings.length, 1);
  }
});

test("does not hide unexpected programming errors", async () => {
  await assert.rejects(
    fetchBankHolidays({ fetchImpl: async () => { throw new Error("unexpected"); } }),
    /unexpected/
  );
});
