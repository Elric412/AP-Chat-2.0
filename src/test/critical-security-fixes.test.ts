import { describe, it, expect, afterEach } from 'vitest';
import { serverSandbox, validateSandboxId } from '../server/sandbox/server-sandbox-manager';
import { durableStore } from '../server/storage/durable-store';
import { runManager } from '../server/runtime/run-manager';
import { serverCredentials } from '../server/security/credentials';
import { serverToolExecutor } from '../server/tools/server-tool-executor';
import { DEFAULT_PARAMETERS } from '../constants/default-parameters';
import type { Conversation } from '../types/conversations';

describe('Critical Security Fixes Verification', () => {
  const testUserId1 = 'user_sec_test_1';
  const testUserId2 = 'user_sec_test_2';
  const conversationId1 = 'sec_conv_valid_1';

  afterEach(async () => {
    serverSandbox.cleanup(conversationId1);
  });

  describe('C-04: Sandbox Path Traversal & Identifier Validation', () => {
    it('validates and rejects malicious conversationIds', () => {
      expect(validateSandboxId('valid-conv_123')).toBe('valid-conv_123');
      expect(() => validateSandboxId('../etc')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('..\\windows')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('/root/dir')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('foo/bar')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('foo..bar')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('conv;rm -rf /')).toThrow(/path traversal/i);
      expect(() => validateSandboxId('')).toThrow(/non-empty/i);
    });

    it('rejects path traversal attempts when accessing files', async () => {
      serverSandbox.writeFile(conversationId1, 'safe.txt', 'hello safe world');

      // Attempting to read outside the sandbox directory must be blocked
      expect(() =>
        serverSandbox.readFile(conversationId1, '../package.json')
      ).toThrow(/Path traversal detected/);

      expect(() =>
        serverSandbox.readFile(conversationId1, '../../../../etc/passwd')
      ).toThrow(/Path traversal detected/);

      expect(() =>
        serverSandbox.writeFile(conversationId1, '../escape.txt', 'evil')
      ).toThrow(/Path traversal detected/);

      expect(() =>
        serverSandbox.editFile(conversationId1, '../escape.txt', 'old', 'new')
      ).toThrow(/Path traversal detected/);
    });

    it('allows normal safe files within the sandbox', async () => {
      serverSandbox.writeFile(conversationId1, 'nested/sub/file.txt', 'nested content');
      const content = serverSandbox.readFile(conversationId1, 'nested/sub/file.txt');
      expect(content).toBe('nested content');

      const files = serverSandbox.listFiles(conversationId1);
      expect(files.some((f) => f.path.includes('file.txt'))).toBe(true);
    });
  });

  describe('C-02: Sandbox Arbitrary Code Execution & Shell Guardrails', () => {
    it('blocks dangerous Python modules and system calls', async () => {
      const evilPython1 = `
import os
os.system('id')
`;
      const res1 = await serverSandbox.execute({
        sessionId: conversationId1,
        language: 'python',
        code: evilPython1,
      });
      expect(res1.status).toBe('error');
      expect(res1.stderr).toContain('Security Error');

      const evilPython2 = `
import subprocess
subprocess.check_output(['whoami'])
`;
      const res2 = await serverSandbox.execute({
        sessionId: conversationId1,
        language: 'python',
        code: evilPython2,
      });
      expect(res2.status).toBe('error');
      expect(res2.stderr).toContain('Security Error');
    });

    it('blocks dangerous JavaScript host escapes and unauthorized globals', async () => {
      const evilJs1 = `
const fs = require('fs');
fs.readFileSync('/etc/passwd');
`;
      const res1 = await serverSandbox.execute({
        sessionId: conversationId1,
        language: 'javascript',
        code: evilJs1,
      });
      expect(res1.status).toBe('error');
      expect(res1.stderr).toContain('Security Error');

      const evilJs2 = `
process.exit(1);
`;
      const res2 = await serverSandbox.execute({
        sessionId: conversationId1,
        language: 'javascript',
        code: evilJs2,
      });
      expect(res2.status).toBe('error');
      expect(res2.stderr).toContain('Security Error');
    });

    it('blocks dangerous shell commands and shell operator chaining', async () => {
      // Semicolon chaining
      const res1 = await serverSandbox.runShell(conversationId1, 'ls; id');
      expect(res1.status).toBe('error');
      expect(res1.stderr).toContain('Security Error');

      // Pipe chaining
      const res2 = await serverSandbox.runShell(conversationId1, 'cat file | bash');
      expect(res2.status).toBe('error');
      expect(res2.stderr).toContain('Security Error');

      // Unwhitelisted command (e.g. nc, curl, bash, python)
      const res3 = await serverSandbox.runShell(conversationId1, 'curl https://evil.com');
      expect(res3.status).toBe('error');
      expect(res3.stderr).toContain('Security Error');

      // Traversal argument
      const res4 = await serverSandbox.runShell(conversationId1, 'cat ../../package.json');
      expect(res4.status).toBe('error');
      expect(res4.stderr).toContain('Security Error');
    });

    it('blocks tool execution when sandbox is disabled', async () => {
      const toolCall = {
        id: 'call_test_1',
        toolName: 'run_code',
        arguments: { language: 'javascript', code: 'console.log("hi");' },
        status: 'executing' as const,
      };

      const result = await serverToolExecutor.executeTool(
        toolCall,
        conversationId1,
        undefined,
        true,
        false // sandboxEnabled = false
      );

      expect(result.isError).toBe(true);
      expect(result.output).toContain('disabled');
    });
  });

  describe('C-03: Provider API Key Protection & Leak Prevention', () => {
    it('scrubs API keys and credentials from run configuration and stored run', async () => {
      const secretKey = 'sk-proj-supersecretkey1234567890';
      const created = await runManager.createRun(
        {
          conversationId: conversationId1,
          type: 'chat',
          config: {
            modelId: 'gpt-6-astra',
            providerId: 'openai',
            parameters: DEFAULT_PARAMETERS,
            credentials: {
              openai: secretKey,
            },
          },
          input: {
            text: 'hello model',
            parentId: null,
            rootNodeId: 'root',
          },
        },
        testUserId1
      );

      const run = await runManager.getRun(created.id, testUserId1);
      expect(run).toBeDefined();

      // Ensure credentials and apiKey are completely scrubbed from run.config
      expect(run?.config.credentials).toBeUndefined();
      expect((run?.config as Record<string, unknown>).apiKey).toBeUndefined();

      // Ensure events emitted during creation do not contain cleartext credentials
      const events = await durableStore.getEvents(created.id);
      const startEvent = events.find((e) => e.type === 'run_started');
      expect(startEvent).toBeDefined();
      const payloadStr = JSON.stringify(startEvent?.payload || {});
      expect(payloadStr).not.toContain(secretKey);

      // Verify that the secret was securely stored in encrypted credentials
      const resolved = await serverCredentials.resolveApiKey('openai', testUserId1);
      expect(resolved).toBe(secretKey);
    });

    it('allows securely deleting credentials', async () => {
      await serverCredentials.setKey(testUserId1, 'anthropic', 'sk-ant-testsecret999');
      const beforeDelete = await serverCredentials.resolveApiKey('anthropic', testUserId1);
      expect(beforeDelete).toBe('sk-ant-testsecret999');

      await serverCredentials.deleteKey(testUserId1, 'anthropic');
      const afterDelete = await serverCredentials.resolveApiKey('anthropic', testUserId1);
      expect(afterDelete).toBeNull();
    });
  });

  describe('C-01: Multi-Tenant Data Isolation', () => {
    it('isolates conversations between different users', async () => {
      const convUser1: Conversation = {
        id: 'conv_user_1_secret',
        title: 'User 1 Confidential Strategy',
        rootNodeId: 'root_user_1',
        activeLeafId: 'root_user_1',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tags: [],
        totalCost: 0,
        totalTokens: { input: 0, output: 0, thinking: 0 },
        isArchived: false,
        _clock: 1,
        _deleted: false,
        userId: testUserId1,
      };

      const convUser2: Conversation = {
        id: 'conv_user_2_public',
        title: 'User 2 Public Notes',
        rootNodeId: 'root_user_2',
        activeLeafId: 'root_user_2',
        createdAt: Date.now(),
        updatedAt: Date.now(),
        tags: [],
        totalCost: 0,
        totalTokens: { input: 0, output: 0, thinking: 0 },
        isArchived: false,
        _clock: 1,
        _deleted: false,
        userId: testUserId2,
      };

      await durableStore.putConversation(convUser1);
      await durableStore.putConversation(convUser2);

      const list1 = await durableStore.listConversations(testUserId1);
      expect(list1.some((c) => c.id === 'conv_user_1_secret')).toBe(true);
      expect(list1.some((c) => c.id === 'conv_user_2_public')).toBe(false);

      const list2 = await durableStore.listConversations(testUserId2);
      expect(list2.some((c) => c.id === 'conv_user_2_public')).toBe(true);
      expect(list2.some((c) => c.id === 'conv_user_1_secret')).toBe(false);
    });

    it('isolates runs between different users', async () => {
      const runUser1 = await runManager.createRun(
        {
          conversationId: 'conv_u1',
          type: 'chat',
          config: { modelId: 'gpt-6.1-sol', providerId: 'openai', parameters: DEFAULT_PARAMETERS },
          input: { text: 'User 1 run', parentId: null, rootNodeId: 'root' },
        },
        testUserId1
      );

      const runUser2 = await runManager.createRun(
        {
          conversationId: 'conv_u2',
          type: 'chat',
          config: { modelId: 'gpt-6.1-sol', providerId: 'openai', parameters: DEFAULT_PARAMETERS },
          input: { text: 'User 2 run', parentId: null, rootNodeId: 'root' },
        },
        testUserId2
      );

      const runsForUser1 = await durableStore.listRuns({ userId: testUserId1 });
      expect(runsForUser1.some((r) => r.id === runUser1.id)).toBe(true);
      expect(runsForUser1.some((r) => r.id === runUser2.id)).toBe(false);

      const runsForUser2 = await durableStore.listRuns({ userId: testUserId2 });
      expect(runsForUser2.some((r) => r.id === runUser2.id)).toBe(true);
      expect(runsForUser2.some((r) => r.id === runUser1.id)).toBe(false);
    });
  });
});
