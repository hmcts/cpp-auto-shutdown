import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { WINDOWS, MARKER, checkRequest, loadStacks, renderComment, stackLabel } from "../../scripts/exceptions/check-request.js";

const stacks = [
  { id: "TESTSTE01", environment: "ste" },
  { id: "TESTDEV01", environment: "dev" }
];
const today = "2026-09-02"; // a Wednesday

const form = parse(readFileSync(new URL("../../.github/ISSUE_TEMPLATE/exception-request.yaml", import.meta.url), "utf8"));
const field = id => form.body.find(item => item.id === id);

// 2026-09-04 is a Friday, 2026-09-07 a Monday.
const valid = (overrides = {}) => ({
  form_stack: "DEV - TESTDEV01",
  form_reference: "CPP-4880",
  form_start_date: "2026-09-04",
  form_end_date: "2026-09-07",
  form_weekday_window: "06:00-21:00 (stay up until 21:00)",
  form_weekend_days: ["Saturday", "Sunday"],
  form_weekend_window: "24h (run all day and night)",
  form_justification: "Release weekend soak test",
  ...overrides
});
const noWeekend = { form_weekend_days: [], form_weekend_window: "Not applicable" };
const check = fields => checkRequest(fields, { stacks, today });
const errorsFor = overrides => check(valid(overrides)).errors;

test("a valid Friday to Monday request produces the stored shape", () => {
  const { errors, warnings, request } = check(valid());
  assert.deepEqual(errors, []);
  assert.deepEqual(warnings, []);
  assert.deepEqual(request, {
    stack: "TESTDEV01", environment: "dev", reference: "CPP-4880",
    start: "2026-09-04", end: "2026-09-07", window: "06:00-21:00",
    weekend: { days: ["saturday", "sunday"], window: "24h" },
    justification: "Release weekend soak test"
  });
});

test("a request with no weekend running is valid and has no weekend block", () => {
  const { errors, request } = check(valid({
    form_start_date: "2026-09-08", form_end_date: "2026-09-09", ...noWeekend
  }));
  assert.deepEqual(errors, []);
  assert.equal(Object.hasOwn(request, "weekend"), false);
});

test("valid requests can be mapped to the exception schema with or without weekend hours", () => {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const schema = JSON.parse(readFileSync(new URL("../../schemas/exceptions.schema.json", import.meta.url), "utf8"));
  const validate = ajv.compile(schema);
  for (const fields of [valid(), valid(noWeekend)]) {
    const { request } = check(fields);
    const { stack, environment, ...exception } = request;
    const document = { exceptions: [{
      ...exception, stacks: [stack], request: 1, requester: "requester",
      approver: "approver", approved_at: today, applied: true
    }] };
    assert.equal(validate(document), true, JSON.stringify(validate.errors));
  }
});

test("the checker rejects SIT and NFT stacks even when they exist in configuration", () => {
  for (const environment of ["sit", "nft"]) {
    const stack = { id: "TEST01", environment };
    const result = checkRequest(valid({ form_stack: stackLabel(stack) }), {
      stacks: [...stacks, stack], today
    });
    assert.ok(result.errors.some(error => error.includes("Stack:")));
  }
});

test("a valid date at the end of year 9999 does not throw", () => {
  const result = check(valid({ form_start_date: "9999-12-31", form_end_date: "9999-12-31", ...noWeekend }));
  assert.deepEqual(result.errors, []);
});

test("each rule has its own error", () => {
  const cases = [
    ["unknown stack", { form_stack: "DEV - NOSUCH01" }, /Stack:/],
    ["stack with the wrong environment label", { form_stack: "STE - TESTDEV01" }, /Stack:/],
    ["reference with spaces", { form_reference: "CPP 4880" }, /reference/],
    ["reference that tries markdown", { form_reference: "[x](http://evil)" }, /reference/],
    ["impossible date", { form_start_date: "2026-02-30" }, /start date: use the format/],
    ["invalid month", { form_start_date: "2026-99-99" }, /start date: use the format/],
    ["wrong date format", { form_end_date: "07/09/2026" }, /end date: use the format/],
    ["end before start", { form_end_date: "2026-09-03" }, /must not be before/],
    ["end already past", { form_start_date: "2026-08-01", form_end_date: "2026-09-01" }, /already past/],
    ["unknown weekday hours", { form_weekday_window: "00:00-23:59" }, /Weekday shutdown/],
    ["unknown weekend hours", { form_weekend_window: "overnight" }, /Weekend shutdown/],
    ["days ticked but Not applicable", { form_weekend_window: "Not applicable" }, /ticked weekend days/],
    ["hours chosen but no days ticked", { form_weekend_days: [] }, /ticked no days/],
    ["unknown day ticked", { form_weekend_days: ["Monday"] }, /unknown day/],
    ["prototype property ticked", { form_weekend_days: ["constructor"] }, /unknown day/],
    ["duplicate day ticked", { form_weekend_days: ["Saturday", "Saturday"] }, /more than once/],
    ["ticked days not an array", { form_weekend_days: "Saturday" }, /could not be read/],
    ["Saturday ticked but not in range", { form_start_date: "2026-09-07", form_end_date: "2026-09-09", form_weekend_days: ["Saturday"] }, /no saturday/],
    ["Sunday ticked but not in range", { form_start_date: "2026-09-07", form_end_date: "2026-09-09", form_weekend_days: ["Sunday"] }, /no sunday/],
    ["empty justification", { form_justification: "  " }, /Justification/]
  ];
  for (const [name, overrides, pattern] of cases) {
    const errors = errorsFor(overrides);
    assert.ok(errors.some(e => pattern.test(e)), `${name}: got ${JSON.stringify(errors)}`);
  }
});

test("all errors are reported together, not just the first", () => {
  const errors = errorsFor({
    form_stack: "nope", form_reference: "a b", form_start_date: "x", form_end_date: "y",
    form_weekday_window: "z", form_justification: ""
  });
  for (const pattern of [/Stack:/, /reference/, /start date/, /end date/, /Weekday/, /Justification/]) {
    assert.ok(errors.some(e => pattern.test(e)), `${pattern}: ${JSON.stringify(errors)}`);
  }
});

test("reference length and character boundaries", () => {
  const accepted = ["A", "1", "CPP-4880", "9abc", "a".repeat(60), "A.b_c:d/e#f-g"];
  const rejected = ["", "a".repeat(61), "-abc", ".abc", "_abc", ":abc", "/abc", "#abc", "a b", "a\tb", "a\nb", "a`b", "a<b", "a@b"];
  for (const reference of accepted) {
    assert.deepEqual(errorsFor({ form_reference: reference }), [], JSON.stringify(reference));
  }
  for (const reference of rejected) {
    assert.ok(errorsFor({ form_reference: reference }).some(e => /reference/.test(e)), JSON.stringify(reference));
  }
});

test("every listed weekday and weekend hour is accepted", () => {
  for (const option of field("form_weekday_window").attributes.options) {
    assert.deepEqual(errorsFor({ form_weekday_window: option }), [], option);
  }
  for (const option of field("form_weekend_window").attributes.options.filter(o => o !== "Not applicable")) {
    assert.deepEqual(errorsFor({ form_weekend_window: option }), [], option);
  }
});

test("bank holidays ticked are accepted without a date check", () => {
  const { errors } = check(valid({
    form_start_date: "2027-08-30", form_end_date: "2027-08-30",
    form_weekend_days: ["Bank holidays"], form_weekend_window: "06:00-19:00 (normal hours)"
  }));
  assert.deepEqual(errors, []);
});

test("a start of today or earlier warns but is valid; a future start does not warn", () => {
  const warned = check(valid({ form_start_date: today, form_end_date: "2026-09-07" }));
  assert.deepEqual(warned.errors, []);
  assert.equal(warned.warnings.length, 1);
  assert.match(warned.warnings[0], /never applied retrospectively/);
  assert.deepEqual(check(valid()).warnings, []);
});

test("date boundaries around today", () => {
  const cases = [
    ["starts yesterday", { form_start_date: "2026-09-01", form_end_date: "2026-09-07" }, 1],
    ["starts and ends today", { form_start_date: today, form_end_date: today, ...noWeekend }, 1],
    ["starts tomorrow", { form_start_date: "2026-09-03", form_end_date: "2026-09-07" }, 0]
  ];
  for (const [name, overrides, warnings] of cases) {
    const result = check(valid(overrides));
    assert.deepEqual(result.errors, [], name);
    assert.equal(result.warnings.length, warnings, name);
  }
  assert.ok(errorsFor({ form_start_date: "2026-09-01", form_end_date: "2026-09-01", ...noWeekend })
    .some(e => /already past/.test(e)), "ends yesterday");
});

test("justification length boundary, headings and paragraphs are kept", () => {
  assert.deepEqual(errorsFor({ form_justification: "x".repeat(2000) }), []);
  assert.ok(errorsFor({ form_justification: "x".repeat(2001) }).some(e => /Justification/.test(e)));
  const text = "First paragraph\n\n### Stack\n\nSecond paragraph\n### Details";
  assert.equal(check(valid({ form_justification: text })).request.justification, text);
});

test("justification line breaks are normalised before the length check", () => {
  const lines = Array(1000).fill("a").join("\r\n"); // 1,999 characters as typed, 2,998 as stored
  const { errors, request } = check(valid({ form_justification: lines }));
  assert.deepEqual(errors, []);
  assert.equal(request.justification, Array(1000).fill("a").join("\n"));
  assert.ok(errorsFor({ form_justification: `${lines}\r\nab` }).some(e => /Justification/.test(e)));
});

test("nonsense input is reported, never thrown", () => {
  for (const input of [null, {}, { form_weekend_days: 5 }, { form_stack: ["x"], form_reference: 7 }]) {
    const { errors, request } = check(input);
    assert.ok(errors.length > 0);
    assert.equal(request, null);
  }
});

test("the comment echoes only checked values", () => {
  const ok = renderComment(check(valid({ form_justification: "@everyone <script>x</script>" })));
  assert.ok(ok.startsWith(MARKER));
  assert.match(ok, /form is valid/);
  assert.match(ok, /does not approve/);
  assert.ok(!ok.includes("@everyone"));
  const bad = renderComment(check(valid({ form_reference: "@everyone please", form_end_date: "@everyone" })));
  assert.match(bad, /has a problem/);
  assert.ok(!bad.includes("@everyone"));
});

test("the form's stack dropdown lists exactly the stacks in the stacks file", () => {
  const expected = loadStacks()
    .filter(stack => ["dev", "ste"].includes(stack.environment))
    .map(stackLabel).sort();
  assert.deepEqual([...field("form_stack").attributes.options].sort(), expected,
    "Edit the options of form_stack in .github/ISSUE_TEMPLATE/exception-request.yaml to match the stacks file");
});

test("the form's field ids and hours match what the checker reads", () => {
  assert.deepEqual(form.body.filter(item => item.id).map(item => item.id), [
    "form_stack", "form_reference", "form_start_date", "form_end_date", "form_weekday_window",
    "form_weekend_days", "form_weekend_window", "form_justification"
  ]);
  const options = id => field(id).attributes.options.map(o => o.split(" (")[0]);
  assert.deepEqual(options("form_weekday_window"), WINDOWS);
  assert.deepEqual(options("form_weekend_window"), ["Not applicable", ...WINDOWS]);
  assert.deepEqual(field("form_weekend_days").attributes.options.map(o => o.label),
    ["Saturday", "Sunday", "Bank holidays"]);
  assert.deepEqual(form.labels, ["exception-request"]);
});

test("the form says it is for testing and explains London time and 24h windows", () => {
  const notice = form.body.find(item => item.type === "markdown").attributes.value;
  assert.match(notice, /TEST ONLY/);
  assert.match(notice, /cannot change live schedules/);
  assert.match(notice, /London time/);
  assert.match(notice, /24h window starts at 06:00 .* ends at 06:00 the next day/);
});

test("run-check.js reports invalid forms and fails explicitly for malformed parser output", () => {
  const directory = mkdtempSync(join(tmpdir(), "run-check-"));
  try {
    const script = fileURLToPath(new URL("../../scripts/exceptions/run-check.js", import.meta.url));
    const run = parsed => {
      const env = {
        ...process.env, COMMENT_FILE: join(directory, "comment.md"), GITHUB_OUTPUT: join(directory, "out"),
        JUSTIFICATION_FILE: join(directory, "justification")
      };
      if (parsed !== undefined) env.PARSED_ISSUE = parsed;
      return spawnSync(process.execPath, [script], { env, encoding: "utf8" });
    };
    writeFileSync(join(directory, "justification"), "Test justification");
    assert.notEqual(run("not json").status, 0);
    assert.notEqual(run(undefined).status, 0);
    const result = run("null");
    assert.equal(result.status, 0, result.stderr);
    const comment = readFileSync(join(directory, "comment.md"), "utf8");
    const output = readFileSync(join(directory, "out"), "utf8");
    assert.match(output, /result=invalid/);
    assert.ok(comment.startsWith(MARKER));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prepare-issue preserves headings in the justification without exposing them to the parser", () => {
  const directory = mkdtempSync(join(tmpdir(), "prepare-issue-"));
  try {
    const body = "### Stack\n\nDEV - TESTDEV01\n\n### Justification\n\nRelease test\n### Stack\n\nother value";
    const output = join(directory, "out");
    const justification = join(directory, "justification");
    const result = spawnSync(process.execPath, [
      fileURLToPath(new URL("../../scripts/exceptions/prepare-issue.js", import.meta.url))
    ], {
      env: { ...process.env, ISSUE_BODY: body, GITHUB_OUTPUT: output, JUSTIFICATION_FILE: justification },
      encoding: "utf8"
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(justification, "utf8"), "Release test\n### Stack\n\nother value");
    const sanitized = readFileSync(output, "utf8");
    assert.ok(sanitized.includes("EXCEPTION_JUSTIFICATION"));
    assert.ok(!sanitized.includes("other value"));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("run-check validates the complete original justification", () => {
  const directory = mkdtempSync(join(tmpdir(), "run-check-"));
  try {
    const justification = join(directory, "justification");
    writeFileSync(justification, "Release test\n### Details\nMore information");
    const fields = valid({
      form_start_date: "9999-12-31", form_end_date: "9999-12-31", ...noWeekend,
      form_justification: "EXCEPTION_JUSTIFICATION"
    });
    const run = () => spawnSync(process.execPath, [
      fileURLToPath(new URL("../../scripts/exceptions/run-check.js", import.meta.url))
    ], {
      env: {
        ...process.env, PARSED_ISSUE: JSON.stringify(fields), JUSTIFICATION_FILE: justification,
        COMMENT_FILE: join(directory, "comment.md"), GITHUB_OUTPUT: join(directory, "out")
      },
      encoding: "utf8"
    });
    const result = run();
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(join(directory, "out"), "utf8"), /result=valid/);
    assert.ok(!readFileSync(join(directory, "comment.md"), "utf8").includes("EXCEPTION_JUSTIFICATION"));
    writeFileSync(justification, "x".repeat(2001));
    writeFileSync(join(directory, "out"), "");
    const tooLong = run();
    assert.equal(tooLong.status, 0, tooLong.stderr);
    assert.match(readFileSync(join(directory, "out"), "utf8"), /result=invalid/);
    assert.match(readFileSync(join(directory, "comment.md"), "utf8"), /2,000|2000/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
