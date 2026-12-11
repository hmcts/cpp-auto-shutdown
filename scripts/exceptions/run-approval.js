import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { londonClock } from "../../docs/js/time.js";
import { hashBody, processEvent } from "./approval.js";
import { fetchBankHolidays } from "./bank-holidays.js";
import { checkRequest, loadStacks } from "./check-request.js";
import { githubApi } from "./github-api.js";
import { createGit, createStore } from "./store.js";

// The cutover ticket changes this to config/exceptions.yaml.
const EXCEPTIONS_FILE = "config-test/exceptions.yaml";
const SCHEMA = fileURLToPath(new URL("../../schemas/exceptions.schema.json", import.meta.url));
const ROOT = fileURLToPath(new URL("../../", import.meta.url));

const env = process.env;
const number = Number(env.ISSUE);
if (!Number.isInteger(number) || number < 1) throw new Error("ISSUE must be an issue number");

const fields = JSON.parse(env.PARSED_ISSUE ?? "");
if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
  fields.form_justification = readFileSync(env.JUSTIFICATION_FILE, "utf8");
}
const today = londonClock().date;
const checked = checkRequest(fields, { stacks: loadStacks(), today });

const api = githubApi({ token: env.GITHUB_TOKEN, repo: env.REPO });
const appApi = githubApi({ token: env.APP_TOKEN, repo: env.REPO });
const issue = await api.getIssue(number);

let calendar;
const result = await processEvent({
  event: { action: env.ACTION, label: env.LABEL, sender: env.SENDER },
  issue, checked, today, api,
  payloadHash: hashBody(env.ISSUE_BODY),
  store: createStore({ dir: ROOT, file: EXCEPTIONS_FILE, schemaPath: SCHEMA, git: createGit({ dir: ROOT, token: env.APP_TOKEN }) }),
  holidays: async () => (calendar ??= { value: await fetchBankHolidays() }).value,
  isApprover: login => appApi.teamMembership(env.ORG, env.APPROVER_TEAM, login)
});
console.log(`Outcome: ${result.outcome}`);
