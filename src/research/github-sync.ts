/**
 * GitHub sync for research projects.
 *
 * Fetches public repository status and the README through GitHub's REST API.
 * No token is used: private repositories and rate-limited requests fail with a
 * message the user can act on.
 */

export interface GitHubRepoTarget {
  owner: string;
  repo: string;
  /** `owner/repo` */
  slug: string;
  url: string;
}

export interface GitHubProjectSnapshot {
  target: GitHubRepoTarget;
  fullName: string;
  description: string | null;
  defaultBranch: string;
  stars: number;
  openIssues: number;
  pushedAt: string | null;
  readme: string;
  fetchedAt: number;
}

export type GitHubFetch = (input: string, init?: RequestInit) => Promise<Response>;

const API_ROOT = 'https://api.github.com';
const README_LIMIT = 20_000;

function makeTarget(owner: string, repo: string): GitHubRepoTarget | null {
  const cleanOwner = owner.trim();
  const cleanRepo = repo.trim().replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9-]+$/.test(cleanOwner)) return null;
  if (!/^[A-Za-z0-9._-]+$/.test(cleanRepo) || cleanRepo === '.' || cleanRepo === '..') return null;
  return {
    owner: cleanOwner,
    repo: cleanRepo,
    slug: `${cleanOwner}/${cleanRepo}`,
    url: `https://github.com/${cleanOwner}/${cleanRepo}`,
  };
}

/** Accepts a full GitHub URL, a hostless URL, or `owner/repo`. */
export function parseGitHubRepoUrl(input: string): GitHubRepoTarget | null {
  const raw = input.trim();
  if (!raw) return null;

  const shorthand = /^([A-Za-z0-9-]+)\/([A-Za-z0-9._-]+)$/.exec(raw);
  if (shorthand && !raw.includes('://')) return makeTarget(shorthand[1], shorthand[2]);

  let url: URL;
  try {
    url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }

  if (!/^(www\.)?github\.com$/i.test(url.hostname)) return null;
  const [owner, repo] = url.pathname.split('/').filter(Boolean);
  if (!owner || !repo) return null;
  return makeTarget(owner, repo);
}

interface GitHubRepoResponse {
  full_name?: string;
  description?: string | null;
  default_branch?: string;
  stargazers_count?: number;
  open_issues_count?: number;
  pushed_at?: string | null;
}

export async function fetchGitHubProjectSnapshot(
  input: string,
  fetchImpl: GitHubFetch = fetch,
): Promise<GitHubProjectSnapshot> {
  const target = parseGitHubRepoUrl(input);
  if (!target) {
    throw new Error('Enter a GitHub repository URL like https://github.com/owner/repo.');
  }

  const repoResponse = await fetchImpl(`${API_ROOT}/repos/${target.owner}/${target.repo}`, {
    headers: { Accept: 'application/vnd.github+json' },
  });
  if (!repoResponse.ok) {
    if (repoResponse.status === 404) {
      throw new Error(`Repository ${target.slug} was not found, or it is private.`);
    }
    if (repoResponse.status === 403 || repoResponse.status === 429) {
      throw new Error('GitHub rate limit reached. Try again in a few minutes.');
    }
    throw new Error(`GitHub returned HTTP ${repoResponse.status} for ${target.slug}.`);
  }

  const repo = (await repoResponse.json()) as GitHubRepoResponse;

  let readme = '';
  const readmeResponse = await fetchImpl(`${API_ROOT}/repos/${target.owner}/${target.repo}/readme`, {
    headers: { Accept: 'application/vnd.github.raw' },
  });
  if (readmeResponse.ok) {
    const text = await readmeResponse.text();
    readme = text.length > README_LIMIT ? `${text.slice(0, README_LIMIT)}\n\n…` : text;
  }

  return {
    target,
    fullName: typeof repo.full_name === 'string' ? repo.full_name : target.slug,
    description: typeof repo.description === 'string' ? repo.description : null,
    defaultBranch: typeof repo.default_branch === 'string' ? repo.default_branch : 'main',
    stars: typeof repo.stargazers_count === 'number' ? repo.stargazers_count : 0,
    openIssues: typeof repo.open_issues_count === 'number' ? repo.open_issues_count : 0,
    pushedAt: typeof repo.pushed_at === 'string' ? repo.pushed_at : null,
    readme,
    fetchedAt: Date.now(),
  };
}
