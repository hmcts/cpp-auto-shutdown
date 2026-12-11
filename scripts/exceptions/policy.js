import { addDays, dayOfWeek } from "../../docs/js/time.js";

function isDate(value) {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

function is24Hours(exception) {
  return exception.window === "24h" || exception.weekend?.window === "24h";
}

const UNAVAILABLE = "Bank-holiday classification is unavailable; human approval is required.";

// Only a weekday 24h request that rules 1 and 2 have not already caught can spill over (rule 3).
const spilloverPossible = (request, days) =>
  request.window === "24h" && !request.weekend?.days.length &&
  days <= (request.environment === "ste" ? 3 : 2);

/** weekendOnly skips bank holidays, for when the feed is not needed because rule 4 already applies. */
function spilloverReason(request, days, holidayCalendar, weekendOnly = false) {
  if (!spilloverPossible(request, days)) return null;

  if (!weekendOnly && holidayCalendar !== null &&
      (!Array.isArray(holidayCalendar.dates) ||
       !holidayCalendar.dates.every(isDate) ||
       !isDate(holidayCalendar.coverageStart) ||
       !isDate(holidayCalendar.coverageEnd) ||
       holidayCalendar.coverageStart > holidayCalendar.coverageEnd)) {
    throw new Error("Invalid bank-holiday calendar");
  }

  const holidays = new Set(weekendOnly ? [] : holidayCalendar?.dates);
  for (let offset = 0; offset < days; offset++) {
    const start = offset === 0 ? request.start : addDays(request.start, offset);
    if (start === "9999-12-31") return weekendOnly ? null : UNAVAILABLE;
    const next = addDays(start, 1);
    if (!weekendOnly && (holidayCalendar === null || start < holidayCalendar.coverageStart ||
        next > holidayCalendar.coverageEnd)) {
      return UNAVAILABLE;
    }
    const day = dayOfWeek(start);
    if (day === 0 || day === 6 || holidays.has(start)) continue;
    const nextDay = dayOfWeek(next);
    if (nextDay === 0 || nextDay === 6 || holidays.has(next)) {
      return "A 24-hour window continues into a weekend or bank holiday.";
    }
  }
  return null;
}

// request has already passed checkRequest; exceptions have passed the schema.
// holidayCalendar is null when reliable bank-holiday data is unavailable or was not fetched.
// needsHolidayData is true only when rule 3 depends on the feed: a weekday 24h request that no
// other rule has caught. Callers fetch the feed only then, and call again with the result.
export function decidePolicy(request, exceptions, today, holidayCalendar = null) {
  if (!isDate(today)) throw new Error("Policy requires a valid London date");
  const applied = exceptions.filter(exception => exception.applied);
  const requestNumbers = new Set();
  for (const exception of applied) {
    if (!isDate(exception.approved_at) || exception.approved_at > today) {
      throw new Error(`Request ${exception.request} has an invalid approval date`);
    }
    if (requestNumbers.has(exception.request)) {
      throw new Error(`Request ${exception.request} appears more than once`);
    }
    requestNumbers.add(exception.request);
  }

  const stackExceptions = applied.filter(exception => exception.stacks.includes(request.stack));
  const overlappingRequests = stackExceptions
    .filter(exception => request.start <= exception.end && exception.start <= request.end)
    .map(exception => exception.request);

  const days = (Date.parse(`${request.end}T00:00:00Z`) -
    Date.parse(`${request.start}T00:00:00Z`)) / 86400000 + 1;
  const approvalReasons = [];
  if (days > (request.environment === "ste" ? 3 : 2)) {
    approvalReasons.push("The request exceeds the environment's duration limit.");
  }
  if (request.weekend?.days.length) {
    approvalReasons.push("The request includes weekend or bank-holiday running.");
  }
  const oldest = addDays(today, -6);
  const recent24Hours = stackExceptions.filter(exception =>
    is24Hours(exception) && exception.approved_at >= oldest && exception.approved_at <= today
  ).length;
  const busyStack = is24Hours(request) && recent24Hours >= 3;

  const needsHolidayData = spilloverPossible(request, days) && !busyStack;
  const spillover = spilloverReason(request, days, holidayCalendar, !needsHolidayData);
  if (spillover) approvalReasons.push(spillover);
  if (busyStack) {
    approvalReasons.push("This stack has three or more approved 24-hour requests in the last seven London dates.");
  }

  return { overlappingRequests, approvalReasons, needsHolidayData };
}
