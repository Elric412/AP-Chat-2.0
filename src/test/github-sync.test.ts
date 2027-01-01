import { describe, it, expect, vi } from 'vitest';
import { fetchGitHubProjectSnapshot, parseGitHubRepoUrl } from '../research/github-sync';

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  } as unknown as Response;
}

function textResponse(text: string, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => ({}),
    text: async () => text,
  } as unknown as Response;
}

describe('parseGitHubRepoUrl', () => {
  it('accepts full, hostless and shorthand repository references', () => {
    for (const input of [
      'https://github.com/owner/repo',
      'https://www.github.com/owner/repo.git',
      'github.com/owner/repo/',
      'owner/repo',
    ]) {
      expect(parseGitHubRepoUrl(input)).toMatchObject({ slug: 'owner/repo', url: 'https://github.com/owner/repo' });
    }
  });

  it('rejects non-GitHub and incomplete references', () => {
    expect(parseGitHubRepoUrl('https://gitlab.com/owner/repo')).toBeNull();
    expect(parseGitHubRepoUrl('https://github.com/owner')).toBeNull();
    expect(parseGitHubRepoUrl('')).toBeNull();
  });
});

describe('fetchGitHubProjectSnapshot', () => {
  it('returns repository status and the README', async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith('/readme')
        ? textResponse('# Project\n\nReadme body.')
        : jsonResponse({
            full_name: 'owner/repo',
            description: 'A repository',
            default_branch: 'main',
            stargazers_count: 42,
            open_issues_count: 7,
            pushed_at: '2026-02-03T04:05:06Z',
          }),
    );

    const snapshot = await fetchGitHubProjectSnapshot('https://github.com/owner/repo', fetchImpl);

    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(snapshot).toMatchObject({
      fullName: 'owner/repo',
      description: 'A repository',
      defaultBranch: 'main',
      stars: 42,
      openIssues: 7,
      pushedAt: '2026-02-03T04:05:06Z',
      readme: '# Project\n\nReadme body.',
    });
  });

  it('explains a missing or private repository', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({ message: 'Not Found' }, 404));

    await expect(fetchGitHubProjectSnapshot('owner/repo', fetchImpl)).rejects.toThrow(
      'was not found, or it is private',
    );
  });

  it('rejects an invalid repository reference before fetching', async () => {
    const fetchImpl = vi.fn();

    await expect(fetchGitHubProjectSnapshot('not a repo', fetchImpl)).rejects.toThrow(
      'Enter a GitHub repository URL',
    );
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
