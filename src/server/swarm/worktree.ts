import { execFile } from 'node:child_process';
import path from 'node:path';

export interface WorktreeResult {
  ok: boolean;
  path: string | null;
  branch: string | null;
  error: string | null;
}

function runGit(repoDir: string, args: string[]): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve) => {
    execFile('git', ['-C', repoDir, ...args], { timeout: 30_000, windowsHide: true }, (error, stdout, stderr) => {
      const code = error && typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : error ? 1 : 0;
      resolve({ stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), code });
    });
  });
}

export async function createAgentWorktree(repoDir: string, worktreeRoot: string, agentId: string): Promise<WorktreeResult> {
  const safeId = agentId.replace(/[^A-Za-z0-9._-]/g, '-').slice(0, 60) || 'agent';
  const branch = `apchat/agent-${safeId}`;
  const target = path.join(worktreeRoot, safeId);
  const probe = await runGit(repoDir, ['rev-parse', '--is-inside-work-tree']);
  if (probe.code !== 0) return { ok: false, path: null, branch: null, error: 'not a git work tree' };
  const head = await runGit(repoDir, ['rev-parse', '--verify', 'HEAD']);
  if (head.code !== 0) return { ok: false, path: null, branch: null, error: 'repository has no HEAD commit yet' };
  const existing = await runGit(repoDir, ['worktree', 'list', '--porcelain']);
  if (existing.stdout.includes(target)) return { ok: true, path: target, branch, error: null };
  const added = await runGit(repoDir, ['worktree', 'add', '-b', branch, target, 'HEAD']);
  if (added.code !== 0) {
    const fallback = await runGit(repoDir, ['worktree', 'add', target, 'HEAD']);
    if (fallback.code !== 0) return { ok: false, path: null, branch: null, error: (added.stderr || fallback.stderr || 'git worktree add failed').trim().slice(0, 500) };
    return { ok: true, path: target, branch: null, error: null };
  }
  return { ok: true, path: target, branch, error: null };
}

export async function removeAgentWorktree(repoDir: string, worktreePath: string): Promise<{ ok: boolean; error: string | null }> {
  const removed = await runGit(repoDir, ['worktree', 'remove', '--force', worktreePath]);
  if (removed.code !== 0) return { ok: false, error: (removed.stderr || 'git worktree remove failed').trim().slice(0, 500) };
  return { ok: true, error: null };
}

export async function listAgentWorktreeChanges(worktreePath: string): Promise<string[]> {
  const { stdout, code } = await runGit(worktreePath, ['status', '--porcelain']);
  if (code !== 0) return [];
  return stdout.split('\n').map((l) => l.trim()).filter(Boolean);
}
