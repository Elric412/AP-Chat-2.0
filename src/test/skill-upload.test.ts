import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import zlib from 'node:zlib';
import http from 'node:http';
import express from 'express';
import JSZip from 'jszip';
import { importSkillArchive, ArchiveImportError } from '../server/skills/archive-importer';
import { loadSkillDirectory, resolveSkillScript, getSkillFileContent } from '../server/skills/loader';
import { durableStore } from '../server/storage/durable-store';
import { apiRouter } from '../server/api/routes';
import { uploadSkillArchive } from '../lib/skill-uploader';

/** Build a valid RAR4 archive using Store method (0x30) for real node-unrar-js extraction tests. */
function buildRar4Archive(entries: Array<{ name: string; content: string | Buffer }>): Buffer {
  const parts: Buffer[] = [];
  // Marker block
  parts.push(Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00]));

  // Archive header (13 bytes)
  const archHdr = Buffer.alloc(13, 0);
  archHdr[2] = 0x73; // HEAD_TYPE = archive
  archHdr.writeUInt16LE(0x0000, 3); // HEAD_FLAGS
  archHdr.writeUInt16LE(13, 5); // HEAD_SIZE
  const archCrc = zlib.crc32(archHdr.subarray(2)) & 0xffff;
  archHdr.writeUInt16LE(archCrc, 0);
  parts.push(archHdr);

  for (const entry of entries) {
    const data = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf-8');
    const nameBuf = Buffer.from(entry.name, 'utf-8');
    const headSize = 32 + nameBuf.length;
    const hdr = Buffer.alloc(headSize, 0);

    hdr[2] = 0x74; // HEAD_TYPE = file header
    hdr.writeUInt16LE(0x8000, 3); // LONG_BLOCK flag
    hdr.writeUInt16LE(headSize, 5);
    hdr.writeUInt32LE(data.length, 7); // PACK_SIZE
    hdr.writeUInt32LE(data.length, 11); // UNP_SIZE
    hdr[15] = 0x03; // HOST_OS = Unix
    hdr.writeUInt32LE(zlib.crc32(data) >>> 0, 16); // FILE_CRC
    hdr.writeUInt32LE(0, 20); // FTIME
    hdr[24] = 29; // UNP_VER
    hdr[25] = 0x30; // METHOD = Store
    hdr.writeUInt16LE(nameBuf.length, 26); // NAME_SIZE
    hdr.writeUInt32LE(0x20, 28); // ATTR
    nameBuf.copy(hdr, 32);

    const hdrCrc = zlib.crc32(hdr.subarray(2)) & 0xffff;
    hdr.writeUInt16LE(hdrCrc, 0);
    parts.push(hdr, data);
  }

  // End of archive block
  parts.push(Buffer.from([0xc4, 0x3d, 0x7b, 0x00, 0x40, 0x07, 0x00]));
  return Buffer.concat(parts);
}

describe('Skill Archive Importer (Agent Skills Standard)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('rejects unsupported file formats', async () => {
    const buffer = Buffer.from('some text');
    await expect(
      importSkillArchive({
        filename: 'my-skill.tar.gz',
        buffer,
        targetDirRoot: tempDir,
      })
    ).rejects.toThrow(/Unsupported archive format/i);
  });

  it('rejects archive when SKILL.md is missing (Rule 2)', async () => {
    const zip = new JSZip();
    zip.file('README.md', '# Just a readme without SKILL.md');
    zip.file('scripts/helper.js', 'console.log("hello");');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await expect(
      importSkillArchive({
        filename: 'incomplete-skill.zip',
        buffer,
        targetDirRoot: tempDir,
      })
    ).rejects.toThrow(
      'Invalid skill archive: SKILL.md is missing. An Agent Skill must contain a SKILL.md file.'
    );
  });

  it('accepts and extracts a valid .zip archive with root SKILL.md and companion resources', async () => {
    const zip = new JSZip();
    const skillMd = `---
name: Weather Tool Pro
description: Weather checking assistant with helper scripts
---
# Weather Tool Pro Instructions
When the user asks for weather, run the weather script.
`;
    zip.file('SKILL.md', skillMd);
    zip.file('scripts/fetch.sh', '#!/bin/bash\necho "Sunny, 22C"');
    zip.file('references/stations.json', '{"city": "Paris"}');
    zip.file('rules/limits.txt', 'Maximum 5 queries per session');

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'weather-pro.zip',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('Weather Tool Pro');
    expect(result.skill.description).toBe('Weather checking assistant with helper scripts');
    expect(result.fileCount).toBe(4);

    // Verify extracted files on disk
    const skillDir = path.join(tempDir, result.slug);
    expect(fs.existsSync(path.join(skillDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'scripts/fetch.sh'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'references/stations.json'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'rules/limits.txt'))).toBe(true);

    // Verify durableStore has it with all companion files and resources loaded
    const stored = durableStore.getCustomSkill(result.skill.id);
    expect(stored).not.toBeNull();
    expect(stored?.name).toBe('Weather Tool Pro');
    expect(stored?.files).toBeDefined();
    expect(stored?.files?.length).toBe(3);
    const storedPaths = stored?.files?.map((f) => f.path) || [];
    expect(storedPaths).toContain('scripts/fetch.sh');
    expect(storedPaths).toContain('references/stations.json');
    expect(storedPaths).toContain('rules/limits.txt');

    // Verify companion resources loaded
    expect(stored?.resources).toBeDefined();
    expect(stored?.resources?.length).toBeGreaterThanOrEqual(3);
    const stationRes = stored?.resources?.find((r) => r.path === 'references/stations.json');
    expect(stationRes?.content).toContain('Paris');
  });

  it('accepts .skill archive format with nested top-level folder and normalizes prefix', async () => {
    const zip = new JSZip();
    const skillMd = `---
name: Database Doctor
description: Diagnoses SQL slow queries
---
# Database Doctor Instructions
Inspect query plans and suggest indexes.
`;
    // Pack inside a wrapper directory (e.g. database-doctor/...)
    zip.file('database-doctor/SKILL.md', skillMd);
    zip.file('database-doctor/references/cheatsheet.md', '# SQL Cheatsheet');
    zip.file('database-doctor/scripts/analyze.py', 'print("ok")');

    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'db-doc.skill',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('Database Doctor');

    const skillDir = path.join(tempDir, result.slug);
    expect(fs.existsSync(path.join(skillDir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'references/cheatsheet.md'))).toBe(true);
    expect(fs.existsSync(path.join(skillDir, 'scripts/analyze.py'))).toBe(true);
  });

  it('handles case-insensitive skill.md filenames and canonicalizes on disk', async () => {
    const zip = new JSZip();
    zip.file('skill.md', '---\nname: Lowercase Skill\ndescription: Test\n---\nBody');
    zip.file('scripts/run.py', 'print(42)');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'case-test.zip',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('Lowercase Skill');

    const skillDir = path.join(tempDir, result.slug);
    expect(fs.existsSync(path.join(skillDir, 'SKILL.md'))).toBe(true);
    const loaded = loadSkillDirectory(skillDir);
    expect(loaded?.name).toBe('Lowercase Skill');

    const scriptRes = resolveSkillScript(result.skill.id, 'scripts/run.py');
    expect(scriptRes.ok).toBe(true);
  });

  it('handles Windows UTF-8 BOM, CRLF frontmatter, ./ prefixes, and backslashes', async () => {
    const zip = new JSZip();
    const crlfManifest =
      '\uFEFF---  \r\nname: Windows Skill\r\ndescription: Packed on Windows\r\n---  \r\n# Instructions\r\nRun carefully.\r\n';
    zip.file('./win-skill/SKILL.md', crlfManifest);
    zip.file('.\\win-skill\\references\\guide.txt', 'Guide content');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'win-skill.zip',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('Windows Skill');
    expect(result.skill.description).toBe('Packed on Windows');
    expect(result.files).toContain('SKILL.md');
    expect(result.files).toContain('references/guide.txt');
  });

  it('picks the shallowest SKILL.md when nested examples also contain SKILL.md', async () => {
    const zip = new JSZip();
    zip.file('my-pack/examples/sub/SKILL.md', '---\nname: Nested Example\ndescription: Wrong one\n---\nNested');
    zip.file('my-pack/SKILL.md', '---\nname: Root Pack\ndescription: Correct root\n---\nRoot instructions');
    zip.file('my-pack/rules/policy.md', 'Keep it safe.');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'my-pack.zip',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.skill.name).toBe('Root Pack');
    expect(result.files).toContain('rules/policy.md');
    expect(result.files).toContain('examples/sub/SKILL.md');
  });

  it('populates companion files and resources even when SKILL.md omits frontmatter', async () => {
    const zip = new JSZip();
    zip.file('SKILL.md', '# Plain Markdown Skill\nUse the helper templates to format output.');
    zip.file('templates/header.txt', '=== HEADER ===');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    const result = await importSkillArchive({
      filename: 'plain-skill.zip',
      buffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('plain-skill');
    expect(result.skill.description).toContain('Use the helper templates');
    expect(result.skill.files?.map((f) => f.path)).toContain('templates/header.txt');
    expect(result.skill.resources?.map((r) => r.path)).toContain('templates/header.txt');

    const fetched = getSkillFileContent('plain-skill', 'templates/header.txt');
    expect(fetched.ok).toBe(true);
  });

  it('extracts a real .rar archive with companion files', async () => {
    const rarBuffer = buildRar4Archive([
      {
        name: 'rar-weather/SKILL.md',
        content: '---\nname: RAR Weather\ndescription: Extracted from RAR4 archive\n---\nUse forecast.py',
      },
      {
        name: 'rar-weather/scripts/forecast.py',
        content: 'print("Clear sky")',
      },
    ]);

    const result = await importSkillArchive({
      filename: 'rar-weather.rar',
      buffer: rarBuffer,
      targetDirRoot: tempDir,
    });

    expect(result.ok).toBe(true);
    expect(result.skill.name).toBe('RAR Weather');
    expect(result.skill.description).toBe('Extracted from RAR4 archive');
    expect(result.files).toContain('SKILL.md');
    expect(result.files).toContain('scripts/forecast.py');
    expect(fs.existsSync(path.join(tempDir, result.slug, 'scripts/forecast.py'))).toBe(true);
  });

  it('uses magic bytes for misnamed ZIP/RAR files and rejects corrupted RAR cleanly', async () => {
    const zip = new JSZip();
    zip.file('SKILL.md', '---\nname: Disguised Zip\ndescription: Named .rar\n---\nHello');
    const zipBuffer = await zip.generateAsync({ type: 'nodebuffer' });

    const misnamedResult = await importSkillArchive({
      filename: 'actually-zip.rar',
      buffer: zipBuffer,
      targetDirRoot: tempDir,
    });
    expect(misnamedResult.skill.name).toBe('Disguised Zip');

    const corruptRar = Buffer.from([0x52, 0x61, 0x72, 0x21, 0x1a, 0x07, 0x00, 0xff, 0xff, 0xff]);
    await expect(
      importSkillArchive({
        filename: 'corrupt.rar',
        buffer: corruptRar,
        targetDirRoot: tempDir,
      })
    ).rejects.toBeInstanceOf(ArchiveImportError);
  });

  it('protects against zip-slip directory traversal', async () => {
    const zip = new JSZip();
    zip.file('SKILL.md', '---\nname: Malicious Skill\ndescription: Traversal\n---\nBody');
    zip.file('../evil.txt', 'Hacked');
    const buffer = await zip.generateAsync({ type: 'nodebuffer' });

    await expect(
      importSkillArchive({
        filename: 'malicious.zip',
        buffer,
        targetDirRoot: tempDir,
      })
    ).rejects.toThrow(/Security error/i);
  });
});

describe('Skill Upload HTTP Route & Client Uploader', () => {
  let server: http.Server;
  let baseUrl = '';

  beforeEach(async () => {
    const app = express();
    app.use(express.json({ limit: '50mb' }));
    app.use('/api', apiRouter);
    await new Promise<void>((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (addr && typeof addr === 'object') {
          baseUrl = `http://127.0.0.1:${addr.port}`;
        }
        resolve();
      });
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    durableStore.deleteCustomSkill('skill-route-raw-skill');
    try {
      fs.rmSync(path.resolve(process.cwd(), '.agents/skills/route-raw-skill'), {
        recursive: true,
        force: true,
      });
    } catch {
      // ignore
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it('POST /api/skills/upload accepts raw binary octet-stream, legacy base64 JSON, and returns 400 on ArchiveImportError', async () => {
    const zip = new JSZip();
    zip.file('SKILL.md', '---\nname: Route Raw Skill\ndescription: Uploaded via octet-stream\n---\nRun step 1');
    const zipBuf = await zip.generateAsync({ type: 'nodebuffer' });

    const okRes = await fetch(`${baseUrl}/api/skills/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Skill-Filename': encodeURIComponent('route raw.zip'),
      },
      body: new Uint8Array(zipBuf),
    });
    expect(okRes.status).toBe(201);
    const okJson = (await okRes.json()) as { ok: boolean; skill: { name: string } };
    expect(okJson.ok).toBe(true);
    expect(okJson.skill.name).toBe('Route Raw Skill');

    const jsonRes = await fetch(`${baseUrl}/api/skills/upload`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        filename: 'route-raw.zip',
        data: `data:application/zip;base64,${zipBuf.toString('base64')}`,
      }),
    });
    expect(jsonRes.status).toBe(201);

    const badRes = await fetch(`${baseUrl}/api/skills/upload`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/octet-stream',
        'X-Skill-Filename': 'broken.rar',
      },
      body: Buffer.from('not-a-valid-rar-archive-at-all'),
    });
    expect(badRes.status).toBe(400);
    const badJson = (await badRes.json()) as { ok: boolean; error: string };
    expect(badJson.ok).toBe(false);
    expect(badJson.error).toMatch(/RAR archive.*(damaged|not a valid)/i);
  });

  it('uploadSkillArchive sends raw binary, lets misnamed RAR reach server, and surfaces non-JSON server errors cleanly', async () => {
    const emptyFile = new File([], 'empty.zip', { type: 'application/zip' });
    await expect(uploadSkillArchive(emptyFile)).rejects.toThrow(/empty/i);

    const zip = new JSZip();
    zip.file('SKILL.md', '---\nname: Client Skill\ndescription: Test\n---\nBody');
    const zipBytes = await zip.generateAsync({ type: 'uint8array' });
    const file = new File([zipBytes as unknown as BlobPart], 'client-skill.zip', {
      type: 'application/zip',
    });

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('<html><body>502 Bad Gateway</body></html>', {
        status: 502,
        headers: { 'Content-Type': 'text/html' },
      })
    );

    await expect(uploadSkillArchive(file)).rejects.toThrow(/HTML error page/i);
    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/skills/upload',
      expect.objectContaining({
        method: 'POST',
        body: file,
      })
    );

    // A RAR archive named .zip has RAR magic bytes ("Rar!"), so JSZip preflight is skipped and server handles it
    const rarBuf = buildRar4Archive([
      { name: 'SKILL.md', content: '---\nname: Misnamed RAR\ndescription: Test\n---\nBody' },
    ]);
    const misnamedRar = new File([new Uint8Array(rarBuf)], 'misnamed.zip', { type: 'application/zip' });
    fetchSpy.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: true,
          fileCount: 1,
          files: ['SKILL.md'],
          skill: { id: 'skill-misnamed-rar', name: 'Misnamed RAR', instructions: 'Body', enabled: true, createdAt: 1, updatedAt: 1 },
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const misnamedRes = await uploadSkillArchive(misnamedRar);
    expect(misnamedRes.skill.name).toBe('Misnamed RAR');
  });
});

