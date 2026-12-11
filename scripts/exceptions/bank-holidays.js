const URL = "https://www.gov.uk/bank-holidays.json";
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isDate(value) {
  if (typeof value !== "string" || !DATE.test(value)) return false;
  const timestamp = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === value;
}

export async function fetchBankHolidays({ fetchImpl = fetch, warn = console.warn, timeoutMs = 10000 } = {}) {
  let response;
  try {
    response = await fetchImpl(URL, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    if (!(error instanceof TypeError) && error?.name !== "TimeoutError" && error?.name !== "AbortError") throw error;
    warn(`Bank-holiday feed unavailable: ${error.message}`);
    return null;
  }
  if (!response.ok) {
    warn(`Bank-holiday feed returned HTTP ${response.status}`);
    return null;
  }
  let data;
  try {
    data = await response.json();
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    warn("Bank-holiday feed contains invalid JSON");
    return null;
  }
  const events = data?.["england-and-wales"]?.events;
  if (!Array.isArray(events) || events.length === 0 || !events.every(event => isDate(event?.date))) {
    warn("Bank-holiday feed has missing or invalid dates");
    return null;
  }
  const dates = [...new Set(events.map(event => event.date))].sort((a, b) => (a < b ? -1 : 1));
  return { dates, coverageStart: dates[0], coverageEnd: dates[dates.length - 1] };
}
