import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { londonClock } from "../../docs/js/time.js";
import { checkRequest, loadStacks, renderComment } from "./check-request.js";

// Malformed parser output throws here, which fails the workflow visibly.
const fields = JSON.parse(process.env.PARSED_ISSUE ?? "");
const justification = readFileSync(process.env.JUSTIFICATION_FILE, "utf8");
if (fields !== null && typeof fields === "object" && !Array.isArray(fields)) {
  fields.form_justification = justification;
}
const result = checkRequest(fields, { stacks: loadStacks(), today: londonClock().date });

writeFileSync(process.env.COMMENT_FILE, renderComment(result));
appendFileSync(process.env.GITHUB_OUTPUT, `result=${result.errors.length ? "invalid" : "valid"}\n`);
