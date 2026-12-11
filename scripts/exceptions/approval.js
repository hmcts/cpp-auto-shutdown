import { createHash } from "node:crypto";
import { MARKER as CHECK_MARKER, renderComment } from "./check-request.js";
import { decidePolicy } from "./policy.js";

export const DECISION_MARKER = "<!-- exception-decision -->";
export const recordedMarker = number => `<!-- exception-recorded:${number} -->`;
const pendingMarker = hash => `<!-- exception-pending:${hash} -->`;
const PENDING = /<!-- exception-pending:([0-9a-f]{64}) -->/;

export const hashBody = body =>
  createHash("sha256").update(String(body ?? "").replace(/\r\n/g, "\n").trim()).digest("hex");

const isBot = comment => comment.user?.login === "github-actions[bot]";
const sameLogin = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

export function buildEntry(request, issue, approver, today) {
  return {
    request: issue.number, reference: request.reference, stacks: [request.stack],
    start: request.start, end: request.end, window: request.window,
    ...(request.weekend ? { weekend: request.weekend } : {}),
    requester: issue.user.login, approver, approved_at: today, applied: true,
    justification: request.justification
  };
}

const signature = entry => JSON.stringify([
  entry.reference, entry.stacks, entry.start, entry.end, entry.window,
  entry.weekend ? [entry.weekend.days, entry.weekend.window] : null,
  String(entry.requester).toLowerCase(), entry.justification
]);
const matchesIssue = (entry, request, issue) =>
  Boolean(request) && signature(entry) === signature(buildEntry(request, issue, null, null));

/**
 * Handles one issue event. `checked` is checkRequest's result for the issue body
 * the event carried; `payloadHash` is that body's hash. Throws, so the run fails
 * visibly, when comments or membership cannot be checked or a write cannot be completed.
 */
export async function processEvent({ event, issue, checked, payloadHash, api, store, holidays, isApprover, today }) {
  const number = issue.number;
  const comments = await api.listComments(number);
  const botComments = comments.filter(isBot);
  const hasMarker = botComments.some(comment => comment.body.includes(recordedMarker(number)));
  const checkComment = botComments.find(comment => comment.body.startsWith(CHECK_MARKER));
  const decisionComment = botComments.find(comment => comment.body.startsWith(DECISION_MARKER));
  const { request } = checked;

  const upsert = (existing, body) => existing ? api.updateComment(existing.id, body) : api.createComment(number, body);
  const setLabels = async (add, remove) => {
    if (add.length) await api.addLabels(number, add);
    for (const label of remove) await api.removeLabel(number, label);
  };
  const decide = async exceptions => {
    const first = decidePolicy(request, exceptions, today, null);
    if (!first.needsHolidayData) return first;
    return decidePolicy(request, exceptions, today, await holidays());
  };

  const confirmationText = entry => [
    recordedMarker(number),
    entry.approver === "auto"
      ? "**Exception recorded: auto-approved.**"
      : `**Exception recorded: approved by \`${entry.approver}\`.**`,
    "", `Stack \`${entry.stacks[0]}\`, ${entry.start} to ${entry.end} inclusive. Approved on ${entry.approved_at}.`
  ].join("\n");

  async function finishRecorded(entry, text) {
    if (text) await api.createComment(number, text);
    await setLabels([entry.approver === "auto" ? "auto-approved" : "approved"], ["pending-approval", "error-in-form"]);
    if (issue.state !== "closed") await api.closeIssue(number, "completed");
  }

  async function settleRecorded(existing) {
    if (existing && !hasMarker) {
      const text = matchesIssue(existing, request, issue)
        ? confirmationText(existing)
        : `${recordedMarker(number)}\nA decision was already recorded for this issue and the form no longer matches it. The recorded decision is unchanged. Open a new request for changes.`;
      await finishRecorded(existing, text);
      return { outcome: "recovered" };
    }
    if (event.action === "labeled") return { outcome: "already-recorded" };
    await upsert(decisionComment, `${DECISION_MARKER}\nThe decision recorded for this issue is unchanged${existing ? "" : " and its exception has since been removed from the file"}. Open a new request for any changes.`);
    if (existing) await finishRecorded(existing);
    else if (issue.state !== "closed") await api.closeIssue(number, "completed");
    return { outcome: "already-recorded" };
  }

  async function markOverlap(overlaps) {
    await upsert(decisionComment, `${DECISION_MARKER}\n**This request overlaps applied request${overlaps.length > 1 ? "s" : ""} ${overlaps.map(n => `#${n}`).join(", ")} for the same stack.** Change the dates and edit this issue.`);
    await setLabels(["error-in-form"], ["request-valid", "pending-approval", "approved"]);
    return { outcome: "overlap", overlaps };
  }

  async function markPending(reasons) {
    await upsert(decisionComment, [
      DECISION_MARKER, pendingMarker(payloadHash), "**Human approval is needed:**",
      ...reasons.map(reason => `- ${reason}`), "",
      "An approver adds the `approved` label to approve or `denied` to reject. Editing this issue requires a fresh approval."
    ].join("\n"));
    await setLabels(["pending-approval"], ["approved"]);
    return { outcome: "pending", reasons };
  }

  async function write(approver) {
    const result = await store.write({
      message: `Record exception request #${number}`,
      build: async exceptions => {
        const prior = exceptions.find(entry => entry.request === number);
        if (prior) return { stop: "recorded", existing: prior };
        const fresh = await api.getIssue(number);
        if (hashBody(fresh.body) !== payloadHash) return { stop: "changed" };
        const decision = await decide(exceptions);
        if (decision.overlappingRequests.length) return { stop: "overlap", overlaps: decision.overlappingRequests };
        if (approver === "auto" && decision.approvalReasons.length) return { stop: "needs-approval", reasons: decision.approvalReasons };
        return { entry: buildEntry(request, fresh, approver, today) };
      }
    });
    if (result.written) {
      await finishRecorded(result.entry, confirmationText(result.entry));
      return { outcome: "recorded", entry: result.entry };
    }
    if (result.stop === "recorded") return settleRecorded(result.existing);
    if (result.stop === "overlap") return markOverlap(result.overlaps);
    if (result.stop === "needs-approval") return markPending(result.reasons);
    if (approver !== "auto") await api.createComment(number, "This request changed while it was being approved. It will be rechecked and needs a fresh approval.");
    return { outcome: "changed" };
  }

  const exceptions = await store.read();
  const existing = exceptions.find(entry => entry.request === number);
  if (hasMarker || existing) return settleRecorded(existing);
  if (issue.state === "closed") return { outcome: "closed" };

  if (event.action === "labeled" && event.label === "denied") {
    await api.createComment(number, `This request was denied by \`${event.sender}\`. No exception was recorded.`);
    await setLabels([], ["pending-approval", "approved"]);
    await api.closeIssue(number, "not_planned");
    return { outcome: "denied" };
  }

  if (event.action === "labeled" && event.label === "approved") {
    await api.removeLabel(number, "approved");
    const pending = PENDING.exec(decisionComment?.body ?? "")?.[1];
    const reject = async (text, outcome) => {
      await api.createComment(number, text);
      return { outcome };
    };
    if (!issue.labels.some(label => label.name === "pending-approval") || !pending) {
      return reject("This request is not awaiting approval.", "not-pending");
    }
    if (sameLogin(event.sender, issue.user.login)) {
      return reject(`\`${event.sender}\` raised this request and cannot approve it.`, "self-approval");
    }
    const membership = await isApprover(event.sender);
    if (membership !== "active") {
      return reject(membership === null
        ? `Membership of the approvers team could not be verified for \`${event.sender}\`. The request stays pending.`
        : `\`${event.sender}\` is not an active member of the approvers team. The request stays pending.`, "not-authorised");
    }
    if (!request || payloadHash !== pending || hashBody(issue.body) !== pending) {
      return reject("This request changed after it was reviewed. It will be rechecked and needs a fresh approval.", "changed");
    }
    return write(event.sender);
  }

  await upsert(checkComment, renderComment(checked));
  if (!request) {
    if (decisionComment) await upsert(decisionComment, `${DECISION_MARKER}\nThis request is invalid, so it is not awaiting approval.`);
    await setLabels(["error-in-form"], ["request-valid", "pending-approval", "approved"]);
    return { outcome: "invalid" };
  }
  await setLabels(["request-valid"], ["error-in-form"]);
  const decision = await decide(exceptions);
  if (decision.overlappingRequests.length) return markOverlap(decision.overlappingRequests);
  if (decision.approvalReasons.length) return markPending(decision.approvalReasons);
  if (decisionComment) await upsert(decisionComment, `${DECISION_MARKER}\nNo human approval is needed for the current request.`);
  return write("auto");
}
