const API = "https://api.github.com";

/** Minimal GitHub REST client. Only the documented 404 cases are tolerated; every other failure throws. */
export function githubApi({ token, repo, fetchImpl = fetch }) {
  async function request(method, path, body, allow = []) {
    const response = await fetchImpl(`${API}${path}`, {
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
    if (!response.ok) throw new Error(`GitHub API ${method} ${path} failed with HTTP ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  const issue = number => `/repos/${repo}/issues/${number}`;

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
    updateComment: (id, body) => request("PATCH", `/repos/${repo}/issues/comments/${id}`, { body }),
    addLabels: (number, labels) => request("POST", `${issue(number)}/labels`, { labels }),
    removeLabel: (number, label) => request("DELETE", `${issue(number)}/labels/${encodeURIComponent(label)}`, null, [404]),
    closeIssue: (number, reason) => request("PATCH", issue(number), { state: "closed", state_reason: reason }),
    /** Returns "active", "pending", or null when GitHub cannot confirm membership (404). */
    async teamMembership(org, team, login) {
      const result = await request("GET",
        `/orgs/${org}/teams/${team}/memberships/${encodeURIComponent(login)}`, null, [404]);
      return result?.state ?? null;
    }
  };
}
