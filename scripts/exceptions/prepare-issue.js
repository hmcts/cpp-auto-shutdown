import { randomUUID } from "node:crypto";
import { appendFileSync, writeFileSync } from "node:fs";

// Justification is the last form field, so everything after its heading belongs to it.
// The parser splits on "###", so the real text is kept aside and restored by run-check.js.
const body = process.env.ISSUE_BODY ?? "";
const heading = /^### Justification[ \t]*\r?\n\r?\n/m.exec(body);
const original = heading ? body.slice(heading.index + heading[0].length).trim() : "";
const justification = original.toLowerCase() === "_no response_" ? "" : original;
const sanitized = heading
  ? `${body.slice(0, heading.index)}### Justification\n\nEXCEPTION_JUSTIFICATION`
  : body;

writeFileSync(process.env.JUSTIFICATION_FILE, justification);
let delimiter = randomUUID();
while (sanitized.split(/\r?\n/).includes(delimiter)) delimiter = randomUUID();
appendFileSync(process.env.GITHUB_OUTPUT, `body<<${delimiter}\n${sanitized}\n${delimiter}\n`);
