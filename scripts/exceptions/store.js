import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { isSeq, parse, parseDocument, visit } from "yaml";

export function loadValidator(schemaPath) {
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  const validate = ajv.compile(JSON.parse(readFileSync(schemaPath, "utf8")));
  return document => {
    if (!validate(document)) throw new Error(`Exception file is invalid: ${JSON.stringify(validate.errors)}`);
  };
}

export function parseExceptions(text, validate) {
  const document = parseDocument(text);
  if (document.errors.length) throw new Error(`Exception file is not valid YAML: ${document.errors[0].message}`);
  const data = document.toJS();
  validate(data);
  return data.exceptions;
}

const QUOTED = new Set(["start", "end", "window", "approved_at"]);

/** Appends one entry, keeping the file's comments, and validates the result before returning it. */
export function addEntry(text, entry, validate) {
  const document = parseDocument(text);
  if (document.errors.length) throw new Error(`Exception file is not valid YAML: ${document.errors[0].message}`);
  const exceptions = document.get("exceptions", true);
  if (!isSeq(exceptions)) throw new Error("Exception file has no exceptions list");
  exceptions.flow = false;
  const node = document.createNode(entry);
  visit(node, {
    Pair(_, pair) {
      if (QUOTED.has(String(pair.key?.value)) && typeof pair.value?.value === "string") pair.value.type = "QUOTE_DOUBLE";
    }
  });
  exceptions.add(node);
  const updated = String(document);
  validate(parse(updated));
  return updated;
}

// A push refused because main moved is retried. "remote rejected" (for example a branch
// protection failure) is a different problem and must fail at once.
const REJECTED = /\[rejected\]|non-fast-forward|fetch first/i;

// Values that reach a git command line are checked first. Git runs without a shell, but a
// leading dash would still be read as an option and ".." would leave the repository.
const SAFE_FILE = /^(?!-)(?!.*\.\.)[\w./-]+$/;
const SAFE_MESSAGE = /^[^\s-][^\r\n\0]{0,199}$/;

function safeFile(file) {
  if (typeof file !== "string" || !SAFE_FILE.test(file) || file.startsWith("/")) {
    throw new Error("Exception file must be a plain relative path");
  }
  return file;
}

function safeMessage(message) {
  if (typeof message !== "string" || !SAFE_MESSAGE.test(message)) {
    throw new Error("Commit message must be a single line that does not start with a dash");
  }
  return message;
}

/** Plain git, run without a shell. The token reaches git only through GIT_ASKPASS. */
export function createGit({ dir, token, run = execFileSync }) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (token) {
    const askpass = join(mkdtempSync(join(tmpdir(), "askpass-")), "askpass");
    writeFileSync(askpass, '#!/bin/sh\ncase "$1" in\n  *Username*) printf "%s\\n" x-access-token ;;\n  *) printf "%s\\n" "$EXCEPTION_APP_TOKEN" ;;\nesac\n', { mode: 0o700 });
    Object.assign(env, { GIT_ASKPASS: askpass, EXCEPTION_APP_TOKEN: token });
  }
  const git = (...args) => run("git", ["-c", "credential.helper=", ...args], {
    cwd: dir, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"]
  });
  return {
    sync() {
      git("fetch", "--quiet", "origin", "main");
      git("reset", "--hard", "--quiet", "origin/main");
    },
    /** Returns false when main moved and the push was rejected. Never forces. */
    commitAndPush(file, message) {
      const path = safeFile(file);
      const subject = safeMessage(message);
      git("add", "--", path);
      if (git("diff", "--cached", "--name-only").trim() !== path) throw new Error("Unexpected staged files");
      git("-c", "user.name=exception-automation", "-c", "user.email=noreply@github.com", "commit", "--quiet", `--message=${subject}`);
      try {
        git("push", "--quiet", "origin", "HEAD:refs/heads/main");
        return true;
      } catch (error) {
        if (REJECTED.test(String(error.stderr))) return false;
        throw error;
      }
    }
  };
}

/**
 * `build(exceptions)` runs against the latest main on every attempt. It returns
 * { entry } to write, or { stop, ... } to stop without writing.
 */
export async function writeException({ git, filePath, file, validate, build, message, maxAttempts = 3 }) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    git.sync();
    const text = readFileSync(filePath, "utf8");
    const result = await build(parseExceptions(text, validate));
    if (result.stop) return result;
    writeFileSync(filePath, addEntry(text, result.entry, validate));
    if (git.commitAndPush(file, message)) return { written: true, entry: result.entry };
  }
  throw new Error(`Could not push the exception after ${maxAttempts} attempts`);
}

export function createStore({ dir, file, schemaPath, git }) {
  const filePath = join(dir, safeFile(file));
  const validate = loadValidator(schemaPath);
  return {
    read: async () => parseExceptions(readFileSync(filePath, "utf8"), validate),
    write: options => writeException({ git, filePath, file, validate, ...options })
  };
}
