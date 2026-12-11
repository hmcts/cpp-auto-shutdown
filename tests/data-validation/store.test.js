import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { addEntry, createGit, createStore, loadValidator, parseExceptions, writeException } from "../../scripts/exceptions/store.js";
import { githubApi } from "../../scripts/exceptions/github-api.js";

const SCHEMA = fileURLToPath(new URL("../../schemas/exceptions.schema.json", import.meta.url));
const validate = loadValidator(SCHEMA);
const FILE = "config-test/exceptions.yaml";
const HEADER = "# TEST DATA only.\n# Keep this comment.\nexceptions: []\n";

const entry = (overrides = {}) => ({
  request: 1, reference: "CPP-4880", stacks: ["TESTDEV01"], start: "2026-09-09", end: "2026-09-10",
  window: "06:00-21:00", weekend: { days: ["saturday"], window: "24h" },
  requester: "requester", approver: "auto", approved_at: "2026-09-08", applied: true,
  justification: "Line one\nLine two", ...overrides
});

test("addEntry keeps comments, writes a block list and quotes dates and hours", () => {
  const updated = addEntry(HEADER, entry(), validate);
  assert.ok(updated.startsWith("# TEST DATA only.\n# Keep this comment.\n"));
  assert.doesNotMatch(updated, /\[\s*\{/);
  for (const line of ['start: "2026-09-09"', 'end: "2026-09-10"', 'window: "06:00-21:00"', 'approved_at: "2026-09-08"']) {
    assert.ok(updated.includes(line), line);
  }
  assert.deepEqual(parseExceptions(updated, validate), [entry()]);
  assert.equal(parseExceptions(addEntry(updated, entry({ request: 2 }), validate), validate).length, 2);
});

test("addEntry refuses an entry that breaks the schema", () => {
  assert.throws(() => addEntry(HEADER, entry({ window: "00:00-23:59" }), validate), /invalid/);
});

test("the issue number, not the justification, identifies an entry", () => {
  const updated = addEntry(HEADER, entry({ justification: "# not a comment\n- x: y" }), validate);
  assert.equal(parseExceptions(updated, validate)[0].justification, "# not a comment\n- x: y");
});

function repository() {
  const root = mkdtempSync(join(tmpdir(), "store-test-"));
  const git = (dir, ...args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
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
  writeFileSync(join(seed, FILE), HEADER);
  git(seed, "add", "-A");
  git(seed, "commit", "--quiet", "-m", "seed");
  git(seed, "push", "--quiet", "origin", "main");
  return { root, git, clone, remoteFile: () => git(root, "--git-dir=remote.git", "show", `main:${FILE}`) };
}

test("a write is pushed to main without force", async () => {
  const repo = repository();
  try {
    const dir = repo.clone("worker");
    const store = createStore({ dir, file: FILE, schemaPath: SCHEMA, git: createGit({ dir }) });
    const result = await store.write({ message: "Record #1", build: async () => ({ entry: entry() }) });
    assert.equal(result.written, true);
    assert.deepEqual(parseExceptions(repo.remoteFile(), validate), [entry()]);
    assert.equal(repo.git(repo.root, "--git-dir=remote.git", "rev-list", "--count", "main").trim(), "2");
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a rejected push is retried against the new main and keeps the other writer's entry", async () => {
  const repo = repository();
  try {
    const dir = repo.clone("worker");
    const other = repo.clone("other");
    const git = createGit({ dir });
    let calls = 0;
    const seen = [];
    const result = await writeException({
      git, filePath: join(dir, FILE), file: FILE, validate, message: "Record #2",
      build: async exceptions => {
        seen.push(exceptions.map(item => item.request));
        if (++calls === 1) {
          const path = join(other, FILE);
          writeFileSync(path, addEntry(readFileSync(path, "utf8"), entry({ request: 1, stacks: ["TESTSTE01"] }), validate));
          repo.git(other, "commit", "--quiet", "-am", "competing write");
          repo.git(other, "push", "--quiet", "origin", "main");
        }
        return { entry: entry({ request: 2 }) };
      }
    });
    assert.equal(result.written, true);
    assert.deepEqual(seen, [[], [1]]);
    assert.deepEqual(parseExceptions(repo.remoteFile(), validate).map(item => item.request), [1, 2]);
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a stopped build writes nothing, and persistent push rejection fails after three attempts", async () => {
  const repo = repository();
  try {
    const dir = repo.clone("worker");
    const other = repo.clone("other");
    const git = createGit({ dir });
    const stopped = await writeException({
      git, filePath: join(dir, FILE), file: FILE, validate, message: "x", build: async () => ({ stop: "overlap" })
    });
    assert.equal(stopped.stop, "overlap");
    assert.equal(repo.git(repo.root, "--git-dir=remote.git", "rev-list", "--count", "main").trim(), "1");

    let attempts = 0;
    await assert.rejects(writeException({
      git, filePath: join(dir, FILE), file: FILE, validate, message: "x",
      build: async () => {
        attempts++;
        const path = join(other, FILE);
        writeFileSync(path, addEntry(readFileSync(path, "utf8"), entry({ request: 100 + attempts }), validate));
        repo.git(other, "commit", "--quiet", "-am", "competing");
        repo.git(other, "push", "--quiet", "origin", "main");
        return { entry: entry({ request: 5 }) };
      }
    }), /after 3 attempts/);
    assert.equal(attempts, 3);
    assert.ok(!parseExceptions(repo.remoteFile(), validate).some(item => item.request === 5));
  } finally {
    rmSync(repo.root, { recursive: true, force: true });
  }
});

test("a git failure that is not a rejected push is reported, not retried", () => {
  for (const stderr of [
    "fatal: unable to access",
    " ! [remote rejected] HEAD -> main (protected branch hook declined)\nremote: error: GH006: Protected branch update failed"
  ]) {
    const git = createGit({
      dir: ".",
      run: (_command, args) => {
        if (args.includes("push")) throw Object.assign(new Error("failed"), { stderr });
        return args.includes("diff") ? FILE : "";
      }
    });
    assert.throws(() => git.commitAndPush(FILE, "message"), /failed/, stderr);
  }
});

test("the GitHub client rejects unsafe URL parts before any request is made", async () => {
  let requests = 0;
  const fetchImpl = async () => { requests++; return { status: 200, ok: true, json: async () => ({}) }; };
  const api = githubApi({ token: "t", repo: "o/r", fetchImpl });
  const bad = [
    () => api.getIssue("1/../2"), () => api.getIssue(0), () => api.getIssue(1.5), () => api.getIssue(-3),
    () => api.updateComment("9/../../x", "text"),
    () => api.removeLabel(1, ".."), () => api.removeLabel(1, "a/b"), () => api.removeLabel(1, "a?b=c"),
    () => api.teamMembership("o", "..", "someone"), () => api.teamMembership("o/x", "team", "someone"),
    () => api.teamMembership("o", "team", "../../user"), () => api.teamMembership("o", "team", "a%2e%2e")
  ];
  for (const call of bad) await assert.rejects(Promise.resolve().then(call), /Invalid GitHub|not allowed/);
  for (const repo of ["o", "o/r/extra", "../r", "o/..", "o/r?x=1", ""]) {
    assert.throws(() => githubApi({ token: "t", repo, fetchImpl }), /Invalid GitHub/, repo);
  }
  assert.equal(requests, 0, "no request may be sent with an unsafe value");

  const urls = [];
  const record = async url => { urls.push(String(url)); return { status: 204, ok: true }; };
  const safe = githubApi({ token: "t", repo: "hmcts/cpp-auto-shutdown", fetchImpl: record });
  await safe.removeLabel(7, "pending-approval");
  await safe.removeLabel(7, "Needs Review");
  await safe.teamMembership("hmcts", "cpp-auto-shutdown-approvers", "Some-User_1");
  assert.deepEqual(urls, [
    "https://api.github.com/repos/hmcts/cpp-auto-shutdown/issues/7/labels/pending-approval",
    "https://api.github.com/repos/hmcts/cpp-auto-shutdown/issues/7/labels/Needs%20Review",
    "https://api.github.com/orgs/hmcts/teams/cpp-auto-shutdown-approvers/memberships/Some-User_1"
  ]);
});

test("git is never run with an unsafe file path or commit message", () => {
  const commands = [];
  const git = createGit({ dir: ".", run: (_command, args) => { commands.push(args); return ""; } });
  for (const file of ["--force", "-x", "../outside.yaml", "a/../b.yaml", "/etc/passwd", "a b.yaml", "a\nb", "", undefined]) {
    assert.throws(() => git.commitAndPush(file, "Record #1"), /plain relative path/, String(file));
  }
  for (const message of ["--amend", "-m", " leading space", "two\nlines", "nul\0byte", "", "x".repeat(201), undefined]) {
    assert.throws(() => git.commitAndPush(FILE, message), /single line/, JSON.stringify(message));
  }
  assert.deepEqual(commands, [], "nothing may reach git");
  for (const file of ["../outside.yaml", "-x", "/etc/passwd"]) {
    assert.throws(() => createStore({ dir: ".", file, schemaPath: SCHEMA, git }), /plain relative path/, file);
  }
});

test("the GitHub client tolerates only the documented 404s", async () => {
  const respond = (status, body) => async () => ({ status, ok: status < 400, json: async () => body });
  const api = fetchImpl => githubApi({ token: "t", repo: "o/r", fetchImpl });
  assert.equal(await api(respond(404)).teamMembership("o", "team", "someone"), null);
  assert.equal(await api(respond(200, { state: "active" })).teamMembership("o", "team", "someone"), "active");
  await assert.rejects(api(respond(500)).teamMembership("o", "team", "someone"), /HTTP 500/);
  await assert.rejects(api(respond(401)).getIssue(1), /HTTP 401/);
  assert.equal(await api(respond(404)).removeLabel(1, "approved"), null);

  const pages = [Array.from({ length: 100 }, (_, id) => ({ id })), [{ id: 100 }]];
  const comments = await api(async () => ({ status: 200, ok: true, json: async () => pages.shift() })).listComments(1);
  assert.equal(comments.length, 101);
});
