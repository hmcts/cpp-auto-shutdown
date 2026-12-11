const API = "https://api.github.com";

// Every dynamic part of a URL is checked before it is used. A dot-only value such as ".."
// is rejected because encoding does not stop it being read as a path traversal.
const NAME = /^[\w.-]+$/;
const LABEL = /^[\w .-]+$/;
const dotsOnly = value => /^\.+$/.test(value);

function segment(value, name, pattern = NAME) {
  const text = String(value);
  if (!pattern.test(text) || dotsOnly(text.trim())) throw new Error(`Invalid GitHub ${name}`);
  return encodeURIComponent(text);
}

function positiveInteger(value, name) {
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`Invalid GitHub ${name}`);
  return String(value);
}

function repositoryPath(repo) {
  const parts = String(repo).split("/");
  if (parts.length !== 2) throw new Error("Invalid GitHub repository");
  return `${segment(parts[0], "repository owner")}/${segment(parts[1], "repository name")}`;
}

// Last line of defence: the final URL must stay on the API host with no dot segments.
function checkedUrl(path) {
  const url = new URL(`${API}${path}`);
  if (url.origin !== API || url.pathname.split("/").some(part => part === "." || part === "..")) {
    throw new Error("GitHub API path is not allowed");
  }
  return url;
}

/** Minimal GitHub REST client. Only the documented 404 cases are tolerated; every other failure throws. */
export function githubApi({ token, repo, fetchImpl = fetch }) {
  const repository = repositoryPath(repo);
  async function request(method, path, body, allow = []) {
    const url = checkedUrl(path);
    const response = await fetchImpl(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(body ? { "Content-Type": "application/json" } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(30000)
    });
    if (allow.includes(response.status)) return null;
    if (!response.ok) throw new Error(`GitHub API ${method} ${url.pathname} failed with HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  const issue = number => `/repos/${repository}/issues/${positiveInteger(number, "issue number")}`;

  return {
    getIssue: number => request("GET", issue(number)),
    async listComments(number) {
      const comments = [];
      for (let page = 1; ; page++) {
        const batch = await request("GET", `${issue(number)}/comments?per_page=100&page=${page}`);
        comments.push(...batch);
        if (batch.length < 100) return comments;
      }
    },
    createComment: (number, body) => request("POST", `${issue(number)}/comments`, { body }),
    updateComment: (id, body) =>
      request("PATCH", `/repos/${repository}/issues/comments/${positiveInteger(id, "comment id")}`, { body }),
    addLabels: (number, labels) => request("POST", `${issue(number)}/labels`, { labels }),
    removeLabel: (number, label) =>
      request("DELETE", `${issue(number)}/labels/${segment(label, "label", LABEL)}`, null, [404]),
    closeIssue: (number, reason) => request("PATCH", issue(number), { state: "closed", state_reason: reason }),
    /** Returns "active", "pending", or null when GitHub cannot confirm membership (404). */
    async teamMembership(org, team, login) {
      const result = await request("GET",
        `/orgs/${segment(org, "organisation")}/teams/${segment(team, "team")}/memberships/${segment(login, "login")}`,
        null, [404]);
      return result?.state ?? null;
    }
  };
}
