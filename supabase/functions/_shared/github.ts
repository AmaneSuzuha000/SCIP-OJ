// supabase/functions/_shared/github.ts
// GitHub Actions workflow_dispatch 触发助手

export async function dispatchGitHubWorkflow(
  submissionId: string,
  problemId: string,
  callbackUrl: string,
  token: string,
  repo: string,
  gradingId: string,
): Promise<void> {
  if (!token || !repo) {
    throw new Error("GitHub 配置缺失：GITHUB_TOKEN 或 GITHUB_REPO 未设置");
  }

  const url = `https://api.github.com/repos/${repo}/actions/workflows/grade-submission.yml/dispatches`;
  const res = await fetch(url, {
    signal: AbortSignal.timeout(15_000),
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: {
        submission_id: submissionId,
        grading_id: gradingId,
        problem_id: problemId,
        callback_url: callbackUrl,
      },
    }),
  });

  if (!res.ok) {
    const errText = await res.text();
    // 日志不泄露 token
    console.error(`[GitHub] workflow_dispatch 失败 HTTP ${res.status}: ${errText.slice(0, 200)}`);
    throw new Error(`GitHub Actions 评测任务触发失败 (${res.status})`);
  }
}

const REVISION_TTL_MS = 10_000;
const revisionCache = new Map<string, { sha: string; expiresAt: number }>();
const inFlight = new Map<string, Promise<string>>();

async function tokenFingerprint(token: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  return Array.from(new Uint8Array(digest, 0, 12), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Resolve a trusted revision before accepting a new grading snapshot. */
export async function resolveGraderRevision(token: string, repo: string): Promise<string> {
  if (!token.trim() || !/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error("评测服务配置缺失");
  const key = `${repo}:${await tokenFingerprint(token)}`;
  const cached = revisionCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.sha;
  revisionCache.delete(key);

  const pending = inFlight.get(key);
  if (pending) return pending;

  const request = fetchGraderRevision(token, repo).then((sha) => {
    revisionCache.set(key, { sha, expiresAt: Date.now() + REVISION_TTL_MS });
    return sha;
  }).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, request);
  return request;
}

async function fetchGraderRevision(token: string, repo: string): Promise<string> {
  const res = await fetch(`https://api.github.com/repos/${repo}/git/ref/heads/main`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" },
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error("暂时无法确定评分器版本，请保留代码后重试");
  const sha = (await res.json()).object?.sha;
  if (typeof sha !== "string" || !/^[0-9a-f]{40}$/.test(sha)) throw new Error("评分器版本无效");
  return sha;
}
