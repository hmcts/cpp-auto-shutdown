import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { addDays, dayOfWeek } from "../../docs/js/time.js";

export const MARKER = "<!-- exception-request-check -->";
export const WINDOWS = ["06:00-19:00", "06:00-21:00", "06:00-23:00", "24h"];
export const NOT_APPLICABLE = "Not applicable";
const WEEKEND_DAYS = { "Saturday": "saturday", "Sunday": "sunday", "Bank holidays": "bank_holiday" };
const REFERENCE = /^[A-Za-z0-9][A-Za-z0-9._:/#-]{0,59}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_JUSTIFICATION = 2000;

export function stackLabel(stack) {
  return `${stack.environment.toUpperCase()} - ${stack.id}`;
}

export function loadStacks() {
  return parse(readFileSync(new URL("../../config-test/stacks.yaml", import.meta.url), "utf8")).stacks;
}

const isRealDate = value => {
  if (!DATE.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
};

/** "06:00-21:00 (stay up until 21:00)" -> "06:00-21:00". */
const valueOf = label => label.split(" (")[0].trim();

/** Day names present in start..end; a week is enough to contain them all. */
function dayNamesIn(start, end) {
  const names = new Set();
  const dayNames = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
  for (let date = start, i = 0; date <= end && i < 7; i++) {
    names.add(dayNames[dayOfWeek(date)]);
    if (date === end) break;
    date = addDays(date, 1);
  }
  return names;
}

/**
 * `fields` is the form as github-issue-parser returns it, keyed by field id.
 * `today` is the London date, "YYYY-MM-DD". Never throws on bad input.
 * Returns { errors, warnings, request }; `request` is null when there are errors.
 */
export function checkRequest(fields, { stacks, today }) {
  const errors = [];
  const warnings = [];
  const text = key => (typeof fields?.[key] === "string" ? fields[key].trim() : "");

  const stack = stacks.find(s =>
    ["dev", "ste"].includes(s.environment) && stackLabel(s) === text("form_stack"));
  if (!stack) errors.push("Stack: choose a stack from the list. The one submitted is not a known stack.");

  const reference = text("form_reference");
  if (!REFERENCE.test(reference)) {
    errors.push("Change or Jira reference: required, no spaces, up to 60 characters (for example CPP-4880).");
  }

  const dateError = name => `${name}: use the format YYYY-MM-DD and a real date, for example 2026-09-04.`;
  const start = text("form_start_date");
  const end = text("form_end_date");
  const startOk = isRealDate(start);
  const endOk = isRealDate(end);
  if (!startOk) errors.push(dateError("Exemption start date"));
  if (!endOk) errors.push(dateError("Exemption end date"));
  if (startOk && endOk && end < start) errors.push("Exemption end date: must not be before the start date.");
  if (endOk && end < today) errors.push(`Exemption end date: already past (today is ${today}, London time).`);
  else if (startOk && start <= today) {
    warnings.push("The start date is today or earlier. An exemption is never applied retrospectively.");
  }

  const weekdayWindow = valueOf(text("form_weekday_window"));
  if (!WINDOWS.includes(weekdayWindow)) errors.push("Weekday shutdown exemption: choose one of the listed hours.");

  const ticked = fields?.form_weekend_days;
  const days = [];
  const daysUnreadable = ticked !== undefined && !Array.isArray(ticked);
  if (daysUnreadable) {
    errors.push("Weekend requirements: the ticked days could not be read. Re-tick them.");
  } else {
    for (const label of ticked ?? []) {
      if (typeof label !== "string" || !Object.hasOwn(WEEKEND_DAYS, label)) {
        errors.push("Weekend requirements: an unknown day was ticked.");
      } else if (days.includes(WEEKEND_DAYS[label])) {
        errors.push("Weekend requirements: a day was selected more than once.");
      } else {
        days.push(WEEKEND_DAYS[label]);
      }
    }
  }
  const weekendRaw = valueOf(text("form_weekend_window"));
  const weekendWindow = weekendRaw === NOT_APPLICABLE ? null : weekendRaw;
  if (weekendRaw !== NOT_APPLICABLE && !WINDOWS.includes(weekendRaw)) {
    errors.push("Weekend shutdown exemption: choose one of the listed hours, or Not applicable.");
  } else if (days.length && !weekendWindow) {
    errors.push("Weekend shutdown exemption: you ticked weekend days, so choose their hours. Not applicable means no weekend running.");
  } else if (!days.length && weekendWindow && !daysUnreadable) {
    errors.push("Weekend requirements: you chose weekend hours but ticked no days. Tick the days, or choose Not applicable.");
  }

  if (startOk && endOk && start <= end) {
    const present = dayNamesIn(start, end);
    for (const day of ["saturday", "sunday"]) {
      if (days.includes(day) && !present.has(day)) {
        errors.push(`Weekend requirements: ${day[0].toUpperCase()}${day.slice(1)} is ticked but your dates contain no ${day}.`);
      }
    }
  }

  const justification = text("form_justification").replace(/\r\n?/g, "\n");
  if (!justification || justification.length > MAX_JUSTIFICATION) {
    errors.push(`Justification: required, up to ${MAX_JUSTIFICATION} characters.`);
  }

  if (errors.length) return { errors, warnings, request: null };
  const order = ["saturday", "sunday", "bank_holiday"];
  return {
    errors, warnings,
    request: {
      stack: stack.id, environment: stack.environment, reference, start, end,
      window: weekdayWindow,
      ...(days.length ? { weekend: { days: order.filter(d => days.includes(d)), window: weekendWindow } } : {}),
      justification
    }
  };
}

/** The issue comment. Only checked values are echoed, never the raw submission. */
export function renderComment({ errors, warnings, request }) {
  const lines = [MARKER];
  if (errors.length) {
    lines.push("**Exception request check: this form has a problem.** Edit the issue to fix it and the check will run again.", "");
    lines.push(...errors.map(e => `- ${e}`));
  } else {
    const weekend = request.weekend
      ? `${request.weekend.days.join(", ")} ${request.weekend.window}`
      : "none";
    lines.push("**Exception request check: the form is valid.** This check does not approve anything.", "",
      "| | |", "|---|---|",
      `| Stack | \`${request.stack}\` (${request.environment.toUpperCase()}) |`,
      `| Reference | \`${request.reference}\` |`,
      `| Dates | ${request.start} to ${request.end} inclusive |`,
      `| Weekday hours | ${request.window} |`,
      `| Weekend | ${weekend} |`);
  }
  if (warnings.length) lines.push("", ...warnings.map(w => `- Note: ${w}`));
  return `${lines.join("\n")}\n`;
}
