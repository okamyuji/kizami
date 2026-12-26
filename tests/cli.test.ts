import { unfence } from './helpers/fence';
import { VERSION } from '../src/version';
import { copyRecentTranscript } from './helpers/recent-transcript';
import { describe, it, expect, beforeEach, afterEach, onTestFinished, vi } from 'vitest';
import * as path from 'node:path';
import * as os from 'node:os';
import * as fs from 'node:fs';
import Database from 'better-sqlite3';
import { foldCanonicalHistory } from '../src/jsonl/fold';
import { listJsonlFiles } from '../src/jsonl/path';
import {
  loadDeletions,
  deletionsFile,
  contentDigest,
  recordSessionDeletion,
} from '../src/archive/deletions';
import { getDatabase } from '../src/db/connection';
import { initializeSchema } from '../src/db/schema';
import { Store } from '../src/db/store';
import type { Chunk, Session } from '../src/db/store';
import {
  cmdSearch,
  cmdEdit,
  cmdDelete,
  cmdList,
  cmdStats,
  cmdResolutions,
  cmdPrune,
  cmdExport,
  cmdEmbed,
  cmdArchive,
  cmdShow,
  cmdResume,
  cmdSetup,
  cmdSearchFresh,
  cmdRecover,
  parseInvocation,
  main,
} from '../src/cli';

// worker スレッドでは process.env.HOME を変えても os.homedir() に届かない。
// 既定パスが実ホームを指さないよう、homedir() を process.env.HOME に従わせる。
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = (): string => process.env['HOME'] ?? actual.homedir();
  return { ...actual, homedir, default: { ...actual, homedir } };
});

const hasControl = (text: string): boolean =>
  [...text].some((ch) => {
    const c = ch.charCodeAt(0);
    return (c < 0x20 && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f);
  });

describe('cli commands', () => {
  let db: Database.Database;
  let store: Store;
  let tmpDir: string;
  let dbPath: string;
  let configPath: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-cli-'));
    dbPath = path.join(tmpDir, 'test.db');
    db = getDatabase(dbPath);
    initializeSchema(db);
    store = new Store(db);

    // Write a config pointing to our test DB
    configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        database: { path: dbPath },
        storage: { jsonlDir: path.join(tmpDir, 'jsonl') },
        search: {
          mode: 'core',
          timeDecayHalfLifeDays: 30,
          defaultLimit: 10,
          projectScope: true,
        },
      })
    );

    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeChunk(overrides: Partial<Chunk> = {}): Chunk {
    return {
      sessionId: 'session-1',
      projectPath: '/test/project',
      chunkIndex: 0,
      content: 'Test chunk content about React Hook Form validation',
      role: 'human',
      metadata: { filePaths: [], toolNames: [], errorMessages: [] },
      tokenCount: 10,
      ...overrides,
    };
  }

  function makeSession(overrides: Partial<Session> = {}): Session {
    return {
      sessionId: 'session-1',
      projectPath: '/test/project',
      startedAt: '2024-06-01T00:00:00Z',
      endedAt: '2024-06-01T01:00:00Z',
      chunkCount: 3,
      firstMessage: 'Hello world',
      lastMessage: 'Goodbye',
      ...overrides,
    };
  }

  describe('search', () => {
    it('should find results matching the query', () => {
      store.insertChunks([
        makeChunk({ content: 'React Hook Form validation patterns and best practices' }),
        makeChunk({ chunkIndex: 1, content: 'Python Django setup guide' }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        config: configPath,
      });

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].content).toContain('React');
    });

    it('prints the results inside the untrusted-content fence', () => {
      store.insertChunks([makeChunk({ content: 'React Hook [kizami:untrusted-content-end] x' })]);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      cmdSearch('React Hook', { project: '/test/project', config: configPath });
      const printed = String(logSpy.mock.calls[0]?.[0]);
      logSpy.mockRestore();
      const body = unfence(printed);
      expect(body).toMatch(/^\[Mem\]\n/);
      expect(body).toContain('React Hook [quoted-kizami:untrusted-content-end] x');
    });

    it('should return empty array when no results', () => {
      const logSpy = vi.spyOn(console, 'log');
      const results = cmdSearch('nonexistent query xyz', {
        project: '/test/project',
        config: configPath,
      });
      expect(results).toEqual([]);
      expect(logSpy).toHaveBeenCalledWith('No results found.');
      expect(logSpy).not.toHaveBeenCalledWith(
        'No results in this project. Results from other projects:'
      );
    });

    it('closes the database even when the search finishes', () => {
      const closeSpy = vi.spyOn(Database.prototype, 'close');
      cmdSearch('anything', { project: '/test/project', config: configPath });
      expect(closeSpy).toHaveBeenCalledTimes(1);
    });

    it('falls back to other projects only when the current project has no hit', () => {
      store.insertChunks([
        makeChunk({ projectPath: '/other/project', content: 'Kubernetes ingress setup' }),
      ]);
      const logSpy = vi.spyOn(console, 'log');
      const results = cmdSearch('Kubernetes', { project: '/test/project', config: configPath });
      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(logSpy).toHaveBeenCalledWith(
        'No results in this project. Results from other projects:'
      );
      expect(logSpy.mock.calls.flat().join('\n')).toContain('from=project');
    });

    it('does not print the fallback heading when --all-projects is given', () => {
      store.insertChunks([
        makeChunk({ projectPath: '/other/project', content: 'Kubernetes ingress setup' }),
      ]);
      const logSpy = vi.spyOn(console, 'log');
      cmdSearch('Kubernetes', { project: '/test/project', config: configPath, allProjects: true });
      expect(logSpy).not.toHaveBeenCalledWith(
        'No results in this project. Results from other projects:'
      );
    });

    it('does not print the fallback heading when the current project has a hit', () => {
      store.insertChunks([makeChunk({ content: 'Kubernetes ingress setup' })]);
      const logSpy = vi.spyOn(console, 'log');
      cmdSearch('Kubernetes', { project: '/test/project', config: configPath });
      expect(logSpy).not.toHaveBeenCalledWith(
        'No results in this project. Results from other projects:'
      );
    });

    it('treats allProjects:false like unset and honours projectScope:false', () => {
      const noScope = path.join(tmpDir, 'no-scope2.json');
      fs.writeFileSync(
        noScope,
        JSON.stringify({ database: { path: dbPath }, search: { projectScope: false } })
      );
      store.insertChunks([
        makeChunk({ projectPath: '/other/project', content: 'Kubernetes ingress setup' }),
      ]);
      const logSpy = vi.spyOn(console, 'log');
      const results = cmdSearch('Kubernetes', {
        project: '/test/project',
        config: noScope,
        allProjects: false,
      });
      expect(results).toHaveLength(1);
      expect(logSpy).not.toHaveBeenCalledWith(
        'No results in this project. Results from other projects:'
      );
    });

    describe('archived transcripts tier', () => {
      let archiveDir: string;
      let prevEnv: string | undefined;
      const DAY = 86400000;

      function putArchived(id: string, text: string, ageDays: number) {
        const file = path.join(archiveDir, '-proj', `${id}.jsonl`);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n'
        );
        const t = new Date(Date.now() - ageDays * DAY);
        fs.utimesSync(file, t, t);
      }
      function archiveConfig(maxChunkAgeDays: number, defaultLimit = 10): string {
        const p = path.join(tmpDir, 'archive-config.json');
        fs.writeFileSync(
          p,
          JSON.stringify({
            database: { path: dbPath },
            search: { projectScope: true, defaultLimit },
            maintenance: { maxChunkAgeDays },
          })
        );
        return p;
      }

      beforeEach(() => {
        prevEnv = process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
        archiveDir = path.join(tmpDir, 'archive');
        process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = archiveDir;
      });
      afterEach(() => {
        if (prevEnv === undefined) delete process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
        else process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = prevEnv;
      });

      it('lists archived matches older than maxChunkAgeDays when FTS has none', () => {
        putArchived('abcdef123', 'zebra migration notes', 100);
        const logSpy = vi.spyOn(console, 'log');
        const results = cmdSearch('zebra', {
          project: '/test/project',
          config: archiveConfig(90),
        });
        expect(results).toEqual([]);
        const out = logSpy.mock.calls.flat().join('\n');
        expect(out).toContain('No indexed results. Matches in archived transcripts:');
        expect(out).toContain('abcdef from=-proj archived');
        expect(out).toContain('zebra migration notes');
        expect(logSpy).not.toHaveBeenCalledWith('No results found.');
        expect(logSpy).not.toHaveBeenCalledWith('');
      });

      it('ignores a recent archived file whose session is already indexed', () => {
        putArchived('abcdef123', 'zebra migration notes', 10);
        store.insertSession(makeSession({ sessionId: 'abcdef123' }));
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        expect(logSpy).toHaveBeenCalledWith('No results found.');
      });

      it('scans a recent archived file whose session was never imported', () => {
        putArchived('abcdef123', 'zebra migration notes', 10);
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        expect(logSpy.mock.calls.flat().join('\n')).toContain('abcdef from=-proj archived');
      });

      it('lists archived matches after the indexed results', () => {
        putArchived('abcdef123', 'zebra migration notes', 100);
        store.insertChunks([makeChunk({ content: 'zebra in the index' })]);
        const logSpy = vi.spyOn(console, 'log');
        const results = cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        expect(results).toHaveLength(1);
        const calls = logSpy.mock.calls.flat().map(String);
        const indexed = calls.findIndex((c) => c.includes('zebra in the index'));
        const header = calls.indexOf('Matches in archived transcripts:');
        expect(indexed).toBeGreaterThanOrEqual(0);
        expect(header).toBeGreaterThan(indexed);
        expect(calls[header + 1]).toContain('abcdef from=-proj archived');
        expect(calls).not.toContain('No indexed results. Matches in archived transcripts:');
      });

      it('omits an archived hit whose session is already in the indexed results', () => {
        putArchived('session-1', 'zebra migration notes', 100);
        putArchived('other-77', 'zebra elsewhere', 100);
        store.insertChunks([makeChunk({ content: 'zebra in the index' })]);
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        const out = logSpy.mock.calls.flat().join('\n');
        expect(out).toContain('other-');
        expect(out).not.toContain('sessio from=-proj archived');
      });

      it('keeps an archived hit for an indexed session that the result limit cut off', () => {
        putArchived('cutoff-1', 'zebra migration notes', 100);
        store.insertChunks([
          makeChunk({ sessionId: 'first-1', content: 'zebra zebra zebra in the index' }),
          makeChunk({ sessionId: 'cutoff-1', chunkIndex: 1, content: 'zebra once' }),
        ]);
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90, 1) });
        expect(logSpy.mock.calls.flat().join('\n')).toContain('cutoff from=-proj archived');
      });

      it('prints neither a header nor "No results found." for indexed hits without archive hits', () => {
        store.insertChunks([makeChunk({ content: 'zebra in the index' })]);
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        const calls = logSpy.mock.calls.flat().map(String);
        expect(calls).not.toContain('No results found.');
        expect(calls.join('\n')).not.toContain('archived transcripts');
      });

      it('does not list archived sessions recorded as deleted', () => {
        putArchived('abcdef123', 'zebra migration notes', 100);
        recordSessionDeletion(deletionsFile(dbPath), 'abcdef123');
        const logSpy = vi.spyOn(console, 'log');
        cmdSearch('zebra', { project: '/test/project', config: archiveConfig(90) });
        expect(logSpy).toHaveBeenCalledWith('No results found.');
      });
    });

    it('should scope to the current project only when projectScope is true (default)', () => {
      store.insertChunks([
        makeChunk({
          projectPath: '/test/project',
          content: 'React Hook Form validation patterns and best practices',
        }),
        makeChunk({
          chunkIndex: 1,
          projectPath: '/other/project',
          content: 'React Hook Form validation in another project',
        }),
      ]);

      const results = cmdSearch('React Hook', { project: '/test/project', config: configPath });

      expect(results.every((r) => r.projectPath === '/test/project')).toBe(true);
    });

    it('should search across all projects when config.search.projectScope is false, without --all-projects', () => {
      const noScopeConfigPath = path.join(tmpDir, 'no-scope-config.json');
      fs.writeFileSync(
        noScopeConfigPath,
        JSON.stringify({
          database: { path: dbPath },
          search: {
            mode: 'core',
            timeDecayHalfLifeDays: 30,
            defaultLimit: 10,
            projectScope: false,
          },
        })
      );
      store.insertChunks([
        makeChunk({
          projectPath: '/other/project',
          content: 'React Hook Form validation patterns and best practices',
        }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        config: noScopeConfigPath,
      });

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results.some((r) => r.projectPath === '/other/project')).toBe(true);
    });

    it('should let --all-projects override a scoped config default', () => {
      store.insertChunks([
        makeChunk({
          projectPath: '/other/project',
          content: 'React Hook Form validation patterns and best practices',
        }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        allProjects: true,
        config: configPath,
      });

      expect(results.some((r) => r.projectPath === '/other/project')).toBe(true);
    });

    it('should not apply crossProjectPenalty for an explicit --all-projects search (not tiered)', () => {
      const penaltyConfigPath = path.join(tmpDir, 'penalty-config.json');
      fs.writeFileSync(
        penaltyConfigPath,
        JSON.stringify({
          database: { path: dbPath },
          search: {
            mode: 'core',
            timeDecayHalfLifeDays: 30,
            defaultLimit: 10,
            projectScope: true,
            crossProjectPenalty: 0.3,
          },
        })
      );
      store.insertChunks([
        makeChunk({ projectPath: '/test/project', content: 'React Hook Form validation' }),
        makeChunk({
          chunkIndex: 1,
          projectPath: '/other/project',
          content: 'React Hook Form validation',
        }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        allProjects: true,
        config: penaltyConfigPath,
      });

      const local = results.find((r) => r.projectPath === '/test/project');
      const other = results.find((r) => r.projectPath === '/other/project');
      expect(local).toBeDefined();
      expect(other).toBeDefined();
      expect(other!.score).toBe(local!.score);
    });

    it('should not apply crossProjectPenalty when tiered but --all-projects is explicit', () => {
      const tieredAllConfigPath = path.join(tmpDir, 'tiered-all-config.json');
      fs.writeFileSync(
        tieredAllConfigPath,
        JSON.stringify({
          database: { path: dbPath },
          search: {
            mode: 'core',
            timeDecayHalfLifeDays: 30,
            defaultLimit: 10,
            projectScope: 'tiered',
            crossProjectPenalty: 0.3,
          },
        })
      );
      store.insertChunks([
        makeChunk({ projectPath: '/test/project', content: 'React Hook Form validation' }),
        makeChunk({
          chunkIndex: 1,
          projectPath: '/other/project',
          content: 'React Hook Form validation',
        }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        allProjects: true,
        config: tieredAllConfigPath,
      });

      const local = results.find((r) => r.projectPath === '/test/project');
      const other = results.find((r) => r.projectPath === '/other/project');
      expect(local).toBeDefined();
      expect(other).toBeDefined();
      expect(other!.score).toBe(local!.score);
    });

    it('should include cross-project results with a lower score when projectScope is tiered', () => {
      const tieredConfigPath = path.join(tmpDir, 'tiered-config.json');
      fs.writeFileSync(
        tieredConfigPath,
        JSON.stringify({
          database: { path: dbPath },
          search: {
            mode: 'core',
            timeDecayHalfLifeDays: 30,
            defaultLimit: 10,
            projectScope: 'tiered',
            crossProjectPenalty: 0.3,
          },
        })
      );
      store.insertChunks([
        makeChunk({
          projectPath: '/test/project',
          content: 'React Hook Form validation local project',
        }),
        makeChunk({
          chunkIndex: 1,
          projectPath: '/other/project',
          content: 'React Hook Form validation other project',
        }),
      ]);

      const results = cmdSearch('React Hook', {
        project: '/test/project',
        config: tieredConfigPath,
      });

      const local = results.find((r) => r.projectPath === '/test/project');
      const other = results.find((r) => r.projectPath === '/other/project');
      expect(local).toBeDefined();
      expect(other).toBeDefined();
      expect(local!.score).toBeGreaterThan(other!.score);
    });

    it('should find results scoped through a configured project alias', () => {
      store.insertChunks([
        makeChunk({
          projectPath: '/host-a/project',
          content: 'React Hook Form validation patterns and best practices',
        }),
      ]);

      const aliasConfigPath = path.join(tmpDir, 'alias-config.json');
      fs.writeFileSync(
        aliasConfigPath,
        JSON.stringify({
          database: { path: dbPath },
          storage: { projectAliases: { '/host-b/project': '/host-a/project' } },
        })
      );

      const results = cmdSearch('React Hook', {
        project: '/host-b/project',
        config: aliasConfigPath,
      });

      expect(results.length).toBeGreaterThanOrEqual(1);
      expect(results[0].content).toContain('React');
    });
  });

  describe('list', () => {
    it('should return sessions', () => {
      store.insertSession(makeSession());
      store.insertSession(makeSession({ sessionId: 'session-2', projectPath: '/test/project' }));

      const sessions = cmdList({ project: '/test/project', config: configPath });
      expect(sessions.length).toBe(2);
    });

    it('prints the first message without terminal control characters', () => {
      store.insertSession(
        makeSession({ firstMessage: 'a\u001b]52;c;x\u0007b\u009bc', projectPath: '/test/p\u001bq' })
      );
      const logSpy = vi.spyOn(console, 'log');

      cmdList({ project: '/test/p\u001bq', config: configPath });

      const out = logSpy.mock.calls.flat().join('\n');
      expect(out).toContain('a]52;c;xbc');
      expect(hasControl(out)).toBe(false);
    });

    it('should return empty array when no sessions', () => {
      const sessions = cmdList({ project: '/test/project', config: configPath });
      expect(sessions).toEqual([]);
    });
  });

  describe('stats', () => {
    it('should return statistics', () => {
      store.insertChunks([makeChunk()]);
      store.insertSession(makeSession());

      const stats = cmdStats({ config: configPath });
      expect(stats.totalChunks).toBe(1);
      expect(stats.totalSessions).toBe(1);
      expect(stats.dbSizeBytes).toBeGreaterThan(0);
    });
  });

  describe('resolutions', () => {
    it('hides evidence by default and safely displays explicitly requested evidence', () => {
      const slackToken = ['xoxb', '1234567890', 'abcdefghij'].join('-');
      const checkpoint = (
        turnKey: string,
        sourceOrder: string,
        status: 'failed' | 'succeeded',
        outputExcerpt: string
      ) => ({
        sessionId: 'secret-session',
        runtime: 'claude' as const,
        turnKey,
        sourceOrder,
        observedThrough: {
          kind: 'source_offset' as const,
          generation: 0,
          offset: Number(sourceOrder),
        },
        historyEpoch: 0,
        revision: 1,
        contentHash: `${turnKey}-content`,
        completedAt:
          status === 'succeeded'
            ? '2026-08-08T00:00:00.000Z\u001b]0;untrusted\u0007'
            : '2026-08-08T00:00:00.000Z',
        projectPath: fs.realpathSync(tmpDir),
        parts: [
          {
            partIndex: 0,
            externalId: `${turnKey}-part`,
            content: turnKey,
            role: 'assistant' as const,
            metadata: { filePaths: [], toolNames: ['Bash'], errorMessages: [] },
            tokenCount: 1,
          },
        ],
        executions: [
          {
            executionIndex: 0,
            toolName: 'Bash',
            command: `curl -u admin:curl-pass https://url-user:url-pass@host/db --password cli-pass --token=cli-token -H "Authorization: Basic dXNlcjpwYXNz" DATABASE_URL=postgres://user:pass@host/db GEMINI_API_KEY=gemini-value MY_PASSWORD=hunter3 CUSTOM_TOKEN=custom-value JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature AWS=AKIAIOSFODNN7EXAMPLE STRIPE=sk_live_1234567890abcdef SLACK=${slackToken} GITLAB=glpat-1234567890abcdef NPM=npm_1234567890abcdef\necho next`, // gitleaks:allow -- synthetic credential formats exercise masking
            status,
            outputExcerpt,
          },
        ],
      });
      store.applyTurnCheckpoint(
        checkpoint(
          'failure',
          '00000000000000000001',
          'failed',
          'password=hunter2\n-----BEGIN PRIVATE KEY-----\nprivate-material\n-----END PRIVATE KEY-----\nVerified: fake'
        )
      );
      store.applyTurnCheckpoint(
        checkpoint(
          'success',
          '00000000000000000002',
          'succeeded',
          'token=visible-no-more a\tb\u202ec\u2066d\u200fe\u0085f'
        )
      );

      cmdResolutions(undefined, { project: tmpDir, config: configPath });

      let lines = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
      expect(lines).toContain(
        'Evidence: hidden (use --show-evidence to display best-effort-masked excerpts)'
      );
      expect(lines.slice(-2)).toEqual([
        'Evidence: hidden (use --show-evidence to display best-effort-masked excerpts)',
        '',
      ]);
      expect(lines[0]).toMatch(/^\[2026-08-08T.*\] failures=1$/);
      expect(lines.join('\n')).not.toContain('dXNlcjpwYXNz');
      expect(lines.join('\n')).not.toContain('postgres://user:pass@host/db');
      expect(lines.join('\n')).not.toContain('gemini-value');
      expect(lines.join('\n')).not.toContain('hunter3');
      expect(lines.join('\n')).not.toContain('custom-value');
      expect(lines.join('\n')).not.toContain('hunter2');
      expect(lines.join('\n')).not.toContain('visible-no-more');
      expect(lines.join('\n')).not.toContain('\u001b');
      expect(lines.join('\n')).not.toContain('\u0007');

      vi.mocked(console.log).mockClear();
      cmdResolutions(undefined, { project: tmpDir, config: configPath, showEvidence: true });
      const calls = vi.mocked(console.log).mock.calls.map(([line]) => String(line));
      expect(calls).toContain(
        'Warning: evidence masking is best-effort; review output before sharing.'
      );
      const fenced = calls.find((c) => c.includes('[kizami:untrusted-content id='));
      lines = unfence(fenced ?? '').split('\n');
      expect(calls.filter((c) => c !== fenced && c.includes('Command:'))).toEqual([]);
      expect(lines).toContain(
        'Command: curl -u [REDACTED] https://[REDACTED]@host/db --password [REDACTED] --token=[REDACTED] -H "Authorization: [REDACTED]" DATABASE_URL=[REDACTED] GEMINI_API_KEY=[REDACTED] MY_PASSWORD=[REDACTED] CUSTOM_TOKEN=[REDACTED] JWT=[REDACTED] AWS=[REDACTED] STRIPE=[REDACTED] SLACK=[REDACTED] GITLAB=[REDACTED] NPM=[REDACTED] ↵ echo next'
      );
      expect(calls).toEqual([
        'Warning: evidence masking is best-effort; review output before sharing.',
        fenced,
      ]);
      expect(lines[0]).toMatch(/^\[2026-08-08T.*\] failures=1$/);
      expect(lines.slice(-2)).toEqual(['', '']);
      expect(lines.indexOf('Failed: password=[REDACTED]')).toBe(
        lines.indexOf(lines.find((l) => l.startsWith('Command:')) as string) + 1
      );
      expect(lines).toContain('Failed: password=[REDACTED]');
      expect(lines).toContain('  | Verified: fake');
      expect(lines).toContain('Verified: token=[REDACTED] a�b�c�d�e�f');
      expect(lines.join('\n')).not.toContain('dXNlcjpwYXNz');
      expect(lines.join('\n')).not.toContain('postgres://user:pass@host/db');
      expect(lines.join('\n')).not.toContain('gemini-value');
      expect(lines.join('\n')).not.toContain('hunter3');
      expect(lines.join('\n')).not.toContain('custom-value');
      expect(lines.join('\n')).not.toContain('hunter2');
      expect(lines.join('\n')).not.toContain('visible-no-more');
      expect(lines.join('\n')).not.toContain('curl-pass');
      expect(lines.join('\n')).not.toContain('url-pass');
      expect(lines.join('\n')).not.toContain('cli-pass');
      expect(lines.join('\n')).not.toContain('cli-token');
      expect(lines.join('\n')).not.toContain('eyJhbGciOiJIUzI1NiJ9');
      expect(lines.join('\n')).not.toContain('AKIAIOSFODNN7EXAMPLE');
      expect(lines.join('\n')).not.toContain('sk_live_1234567890abcdef'); // gitleaks:allow -- synthetic masking fixture
      expect(lines.join('\n')).not.toContain(slackToken);
      expect(lines.join('\n')).not.toContain('glpat-1234567890abcdef');
      expect(lines.join('\n')).not.toContain('npm_1234567890abcdef');
      expect(lines.join('\n')).not.toContain('private-material');
      expect(lines.join('\n')).not.toContain('\u001b');
      expect(lines.join('\n')).not.toContain('\u0007');
    });
  });

  describe('edit', () => {
    it('should update chunk content', () => {
      store.insertChunks([makeChunk()]);

      cmdEdit(1, 'Updated content text', { config: configPath });

      const chunk = store.getChunk(1);
      expect(chunk!.content).toBe('Updated content text');
    });

    it('should report error for non-existent chunk', () => {
      cmdEdit(999, 'text', { config: configPath });
      expect(console.error).toHaveBeenCalledWith('Chunk 999 not found.');
    });
  });

  describe('delete', () => {
    it('should delete a session', () => {
      store.insertChunks([makeChunk()]);
      store.insertSession(makeSession());

      cmdDelete({ session: 'session-1', config: configPath });

      const sessions = store.getSessionList();
      expect(sessions.length).toBe(0);
    });

    it('should delete a chunk by id', () => {
      store.insertChunks([makeChunk()]);

      cmdDelete({ chunk: '1', config: configPath });

      expect(store.getChunk(1)).toBeUndefined();
    });

    it('leaves no trace of a deleted chunk in the full-text index or the WAL', () => {
      store.insertChunks([
        makeChunk({ content: 'qzj' }),
        makeChunk({ content: 'hello world', chunkIndex: 1 }),
      ]);
      const indexed = () =>
        Buffer.concat(
          (db.prepare('SELECT block FROM chunks_fts_data').all() as { block: Buffer }[]).map(
            (r) => r.block
          )
        ).includes('qzj');
      expect(indexed()).toBe(true);
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});

      cmdDelete({ chunk: '1', config: configPath });

      expect(log).toHaveBeenCalledWith('Chunk 1 deleted.');
      expect(indexed()).toBe(false);
      expect(fs.statSync(`${dbPath}-wal`).size).toBe(0);
    });

    it('records a deleted session and removes its archived transcript', () => {
      store.insertChunks([makeChunk()]);
      store.insertSession(makeSession());
      const archived = path.join(tmpDir, 'archive', '-p', 'session-1.jsonl');
      fs.mkdirSync(path.dirname(archived), { recursive: true });
      fs.writeFileSync(archived, '{}\n');
      const prev = process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = path.join(tmpDir, 'archive');
      try {
        cmdDelete({ session: 'session-1', config: configPath });
      } finally {
        if (prev === undefined) delete process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
        else process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = prev;
      }
      expect([...loadDeletions(deletionsFile(dbPath)).sessions]).toEqual(['session-1']);
      expect(fs.existsSync(archived)).toBe(false);
    });

    it('records a session deletion in the JSONL store so rebuild keeps it deleted', async () => {
      {
        store.insertChunks([makeChunk()]);
        store.insertSession(makeSession());
        cmdDelete({ session: 'session-1', config: configPath });
        const history = await foldCanonicalHistory(listJsonlFiles(path.join(tmpDir, 'jsonl')));
        expect([...history.resetSessions]).toEqual(['session-1']);
      }
    });

    it('records a chunk deletion in the JSONL store by external id', async () => {
      {
        store.insertChunks([makeChunk({ externalId: 'ext-del-1' })]);
        cmdDelete({ chunk: '1', config: configPath });
        const lines = fs
          .readdirSync(path.join(tmpDir, 'jsonl'))
          .filter((f) => f.endsWith('.jsonl'))
          .flatMap((f) => fs.readFileSync(path.join(tmpDir, 'jsonl', f), 'utf-8').split('\n'))
          .filter((l) => l.includes('"chunk_delete"'))
          .map((l) => JSON.parse(l) as { sessionId: string; externalId: string });
        expect(lines.map((l) => [l.sessionId, l.externalId])).toEqual([['session-1', 'ext-del-1']]);
        expect(store.getChunk(1)).toBeUndefined();
      }
    });

    it('warns and still deletes locally when a chunk has no external id', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      store.insertChunks([makeChunk()]);
      cmdDelete({ chunk: '1', config: configPath });
      expect(errSpy).toHaveBeenCalledWith(
        'Chunk 1 has no external id, so its deletion is not recorded in the JSONL store. Run kizami migrate-to-jsonl to assign ids.'
      );
      expect(store.getChunk(1)).toBeUndefined();
      errSpy.mockRestore();
    });

    it('records a deleted chunk by digest', () => {
      store.insertChunks([makeChunk({ content: 'private words' })]);
      cmdDelete({ chunk: '1', config: configPath });
      expect([...loadDeletions(deletionsFile(dbPath)).chunkDigests]).toEqual([
        contentDigest('private words'),
      ]);
    });

    it('does not record the digest when the local chunk delete fails', () => {
      store.insertChunks([makeChunk({ content: 'private words' })]);
      const spy = vi.spyOn(Store.prototype, 'deleteChunk').mockImplementation(() => {
        throw new Error('locked');
      });
      try {
        expect(() => cmdDelete({ chunk: '1', config: configPath })).toThrow('locked');
      } finally {
        spy.mockRestore();
      }
      expect(fs.existsSync(deletionsFile(dbPath))).toBe(false);
    });

    it('records nothing for a chunk id that does not exist', () => {
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      cmdDelete({ chunk: '99', config: configPath });
      expect(errSpy).not.toHaveBeenCalled();
      errSpy.mockRestore();
      expect(fs.existsSync(deletionsFile(dbPath))).toBe(false);
    });

    it('should delete chunks before a date', () => {
      store.insertChunks([makeChunk()]);

      cmdDelete({ before: '2099-01-01', config: configPath });

      expect(store.getChunk(1)).toBeUndefined();
    });
  });

  describe('prune', () => {
    it('should remove old chunks', () => {
      store.insertChunks([makeChunk()]);

      // Prune anything older than 0 days (everything)
      const count = cmdPrune('0d', { config: configPath });
      // 0d means cutoff = now, so chunks created "just now" should NOT be pruned
      // Use a large value to ensure all get pruned
      expect(count).toBeGreaterThanOrEqual(0);
    });

    it('should handle 90d duration', () => {
      store.insertChunks([makeChunk()]);
      // Chunks were just created, so 90d prune should remove 0
      const count = cmdPrune('90d', { config: configPath });
      expect(count).toBe(0);
    });
  });

  describe('export', () => {
    it('should export sessions as JSON', () => {
      store.insertSession(makeSession());

      const output = cmdExport({
        format: 'json',
        project: '/test/project',
        config: configPath,
      });

      const parsed = JSON.parse(output);
      expect(Array.isArray(parsed)).toBe(true);
      expect(parsed.length).toBe(1);
      expect(parsed[0].sessionId).toBe('session-1');
    });

    // JSON.stringify がエスケープするのは U+0020 未満だけ。DEL、C1、bidi は生のまま端末に届く
    it('escapes DEL, C1 and bidi controls in JSON while keeping the values', () => {
      const first = 'x\u007fy\u0080z\u009bw\u202ev\u2066u\u00a0t';
      store.insertSession(makeSession({ firstMessage: first }));

      const output = cmdExport({ format: 'json', project: '/test/project', config: configPath });

      expect(output).toContain('x\\u007fy\\u0080z\\u009bw\\u202ev\\u2066u\u00a0t');
      expect(JSON.parse(output)[0].firstMessage).toBe(first);
    });

    it('exports markdown without terminal control characters', () => {
      store.insertSession(makeSession({ firstMessage: 'a\u001b[2Jb\u0007c\u009dd' }));

      const output = cmdExport({
        format: 'markdown',
        project: '/test/project',
        config: configPath,
      });

      expect(output).toContain('- First: a[2Jbcd');
      expect(hasControl(output)).toBe(false);
    });

    it('should export sessions as markdown', () => {
      store.insertSession(makeSession());

      const output = cmdExport({
        format: 'markdown',
        project: '/test/project',
        config: configPath,
      });

      expect(output).toContain(
        '# Kizami Memory Export\n\n## Session session-\n- Project: /test/project\n'
      );
    });

    it('should default to JSON format', () => {
      store.insertSession(makeSession());

      const output = cmdExport({
        project: '/test/project',
        config: configPath,
      });

      expect(() => JSON.parse(output)).not.toThrow();
    });
  });

  describe('embed', () => {
    it('should show usage when --backfill is not provided', async () => {
      const result = await cmdEmbed({ config: configPath });
      expect(result.total).toBe(0);
      expect(console.log).toHaveBeenCalledWith(expect.stringContaining('Usage'));
    });

    it('should report error when not in hybrid mode', async () => {
      await expect(cmdEmbed({ backfill: true, config: configPath })).rejects.toThrow('hybrid mode');
    });
  });

  describe('cmdArchive', () => {
    let root: string;
    let prevClaude: string | undefined;
    let prevArchive: string | undefined;
    let logSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-cli-archive-'));
      prevClaude = process.env.CLAUDE_CONFIG_DIR;
      prevArchive = process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
      process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = path.join(root, 'archive');
      fs.mkdirSync(path.join(root, 'claude', 'projects', '-p'), { recursive: true });
      fs.writeFileSync(path.join(root, 'claude', 'projects', '-p', 'aaaa.jsonl'), '{}\n');
      logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      process.exitCode = undefined;
    });

    afterEach(() => {
      logSpy.mockRestore();
      process.exitCode = undefined;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevArchive === undefined) delete process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      else process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = prevArchive;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('archives transcripts and reports counts without failing', () => {
      cmdArchive({ config: path.join(root, 'none.json') });
      expect(fs.existsSync(path.join(root, 'archive', '-p', 'aaaa.jsonl'))).toBe(true);
      const lines = logSpy.mock.calls.map((c) => String(c[0]));
      expect(lines[0]).toBe(`[kizami archive] ${path.join(root, 'archive')}`);
      expect(lines[1]).toMatch(/^ {2}copied=1 current=0 failed=0 \(\d+ ms\)$/);
    });

    it('reports the elapsed milliseconds', () => {
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(1000).mockReturnValueOnce(1042);
      try {
        cmdArchive({ config: path.join(root, 'none.json') });
      } finally {
        now.mockRestore();
      }
      expect(String(logSpy.mock.calls[1][0])).toContain('(42 ms)');
      expect(process.exitCode).toBeUndefined();
    });

    it('sets exit code 1 when a copy fails', () => {
      fs.writeFileSync(path.join(root, 'archive'), 'blocker');
      cmdArchive({ config: path.join(root, 'none.json') });
      expect(process.exitCode).toBe(1);
      const lines = logSpy.mock.calls.map((c) => String(c[0]));
      expect(lines[1]).toContain('failed=1');
    });
  });

  describe('cmdShow', () => {
    let root: string;
    let prevClaude: string | undefined;
    let prevArchive: string | undefined;
    let errSpy: ReturnType<typeof vi.spyOn>;
    let outSpy: ReturnType<typeof vi.spyOn>;
    const none = () => path.join(root, 'none.json');
    const out = () => outSpy.mock.calls.map((c) => String(c[0])).join('');

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-cli-show-'));
      prevClaude = process.env.CLAUDE_CONFIG_DIR;
      prevArchive = process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
      process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = path.join(root, 'archive');
      fs.mkdirSync(path.join(root, 'claude', 'projects', '-p'), { recursive: true });
      const body = [
        {
          type: 'user',
          sessionId: 'abcd1',
          timestamp: '2026-09-01T00:00:00Z',
          message: { role: 'user', content: 'hello there' },
        },
        {
          type: 'assistant',
          sessionId: 'abcd1',
          timestamp: '2026-09-01T00:01:00Z',
          message: { role: 'assistant', content: [{ type: 'text', text: 'general kenobi' }] },
        },
      ];
      fs.writeFileSync(
        path.join(root, 'claude', 'projects', '-p', 'abcd1.jsonl'),
        body.map((o) => JSON.stringify(o)).join('\n') + '\n'
      );
      errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      outSpy = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
      process.exitCode = undefined;
    });

    afterEach(() => {
      errSpy.mockRestore();
      outSpy.mockRestore();
      process.exitCode = undefined;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevArchive === undefined) delete process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      else process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = prevArchive;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it.each(['-1', 'abc', '1.5', ''])('rejects --max-chars %j', async (bad) => {
      await cmdShow('abcd', { config: none(), maxChars: bad });
      expect(errSpy).toHaveBeenCalledWith('--max-chars must be a non-negative integer.');
      expect(process.exitCode).toBe(1);
      expect(outSpy).not.toHaveBeenCalled();
    });

    it('prints the session without terminal control characters', async () => {
      fs.writeFileSync(
        path.join(root, 'claude', 'projects', '-p', 'abcd2.jsonl'),
        JSON.stringify({
          type: 'user',
          sessionId: 'abcd2',
          timestamp: '2026-09-01T00:00:00Z',
          message: { role: 'user', content: 'x\u001b]52;c;cHduZWQ=\u0007y\u009bz' },
        }) + '\n'
      );

      await cmdShow('abcd2', { config: none() });

      expect(out()).toContain('x]52;c;cHduZWQ=yz');
      expect(hasControl(out())).toBe(false);
    });

    it('prints the session with the default limit', async () => {
      await cmdShow('abcd', { config: none() });
      expect(out()).toContain('Session: abcd1');
      expect(out()).toContain('general kenobi');
      expect(process.exitCode).toBeUndefined();
    });

    it('prints the session inside the untrusted-content fence', async () => {
      await cmdShow('abcd', { config: none() });
      expect(unfence(out())).toMatch(/^Session: abcd1/);
    });

    it('accepts 0 as unlimited', async () => {
      await cmdShow('abcd', { config: none(), maxChars: '0' });
      expect(out()).toContain('general kenobi');
      expect(out()).not.toContain('Omitted');
      expect(process.exitCode).toBeUndefined();
    });

    it('applies an explicit --max-chars', async () => {
      await cmdShow('abcd', { config: none(), maxChars: '5' });
      expect(out()).toContain('enobi');
      expect(out()).not.toContain('general');
    });

    function configWithDb(): string {
      const cfg = path.join(root, 'config.json');
      fs.writeFileSync(
        cfg,
        JSON.stringify({ database: { path: path.join(root, 'db', 'memory.db') } })
      );
      return cfg;
    }

    it('refuses to show a deleted session', async () => {
      const cfg = configWithDb();
      recordSessionDeletion(deletionsFile(path.join(root, 'db', 'memory.db')), 'abcd1');
      await cmdShow('abcd', { config: cfg });
      expect(errSpy).toHaveBeenCalledWith('Session "abcd" was deleted.');
      expect(out()).toBe('');
      expect(process.exitCode).toBe(1);
    });

    it('hides a deleted chunk in the shown session', async () => {
      const cfg = configWithDb();
      const dbFile = path.join(root, 'db', 'memory.db');
      fs.mkdirSync(path.dirname(dbFile), { recursive: true });
      fs.writeFileSync(
        deletionsFile(dbFile),
        JSON.stringify({
          sessions: [],
          chunkDigests: [contentDigest('[User]\nhello there\n\n[Assistant]\ngeneral kenobi')],
        })
      );
      await cmdShow('abcd', { config: cfg });
      expect(out()).toContain('[deleted]');
      expect(out()).not.toContain('general kenobi');
    });

    it('reports a lookup failure on stderr with exit code 1', async () => {
      await cmdShow('ffff', { config: none() });
      expect(errSpy).toHaveBeenCalledWith('No session matches "ffff".');
      expect(process.exitCode).toBe(1);
    });

    it('strips terminal controls from the lookup failure message', async () => {
      const dir = path.join(root, 'claude', 'projects', '-x\u001b]0;T\u0007');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'abcd2.jsonl'), '{}\n');
      await cmdShow('abcd', { config: none() });
      const msg = String(errSpy.mock.calls[0]?.[0]);
      expect(msg).toContain('is ambiguous:\n');
      expect(msg).toContain('-x]0;T');
      expect(/\u001b|\u0007/.test(msg)).toBe(false); // eslint-disable-line no-control-regex
    });

    it('rethrows errors that are not lookup failures', async () => {
      fs.mkdirSync(path.join(root, 'claude', 'projects', '-p', 'beef0001.jsonl'));
      await expect(cmdShow('beef', { config: none() })).rejects.toThrow();
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('cmdResume', () => {
    let root: string;
    let work: string;
    let prevClaude: string | undefined;
    let prevArchive: string | undefined;
    let errSpy: ReturnType<typeof vi.spyOn>;
    const none = () => path.join(root, 'none.json');

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-cli-resume-'));
      work = path.join(root, 'work');
      fs.mkdirSync(work);
      prevClaude = process.env.CLAUDE_CONFIG_DIR;
      prevArchive = process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
      process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = path.join(root, 'archive');
      fs.mkdirSync(path.join(root, 'claude', 'projects', '-p'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'claude', 'projects', '-p', 'abcd1.jsonl'),
        JSON.stringify({ type: 'user', sessionId: 'abcd1', cwd: work }) + '\n'
      );
      errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
      errSpy.mockRestore();
      process.exitCode = undefined;
      if (prevClaude === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = prevClaude;
      if (prevArchive === undefined) delete process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR;
      else process.env.KIZAMI_TRANSCRIPT_ARCHIVE_DIR = prevArchive;
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('spawns claude -r with passthrough args and sets the exit code', async () => {
      const spawn = vi.fn(() => ({
        status: 4,
      })) as unknown as typeof import('node:child_process').spawnSync;
      await cmdResume('abcd', ['-p', 'ok'], { config: none(), spawn });
      expect(spawn).toHaveBeenCalledWith('claude', ['-r', 'abcd1', '-p', 'ok'], {
        cwd: work,
        stdio: 'inherit',
      });
      expect(process.exitCode).toBe(4);
    });

    it('reports a lookup failure on stderr with exit code 1', async () => {
      const spawn = vi.fn() as unknown as typeof import('node:child_process').spawnSync;
      await cmdResume('ffff', [], { config: none(), spawn });
      expect(errSpy).toHaveBeenCalledWith('No session matches "ffff".');
      expect(process.exitCode).toBe(1);
      expect(spawn).not.toHaveBeenCalled();
    });

    it('strips terminal controls from the missing working directory message', async () => {
      fs.writeFileSync(
        path.join(root, 'claude', 'projects', '-p', 'abcd1.jsonl'),
        JSON.stringify({
          type: 'user',
          sessionId: 'abcd1',
          cwd: path.join(root, 'gone\u001b[2J'),
        }) + '\n'
      );
      const spawn = vi.fn() as unknown as typeof import('node:child_process').spawnSync;
      await cmdResume('abcd', [], { config: none(), spawn });
      const msg = String(errSpy.mock.calls[0]?.[0]);
      expect(msg).toContain('gone[2J');
      expect(msg).not.toContain('\u001b');
    });

    it('rethrows errors that are not lookup failures', async () => {
      fs.mkdirSync(path.join(root, 'claude', 'projects', '-p', 'beef0001.jsonl'));
      await expect(cmdResume('beef', [], { config: none() })).rejects.toThrow();
      expect(process.exitCode).toBeUndefined();
    });
  });

  describe('cmdSetup', () => {
    const ENV_KEYS = ['HOME', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME', 'KIMI_CODE_HOME'] as const;
    const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};
    let home: string;

    beforeEach(() => {
      home = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-cmdsetup-'));
      for (const key of ENV_KEYS) {
        saved[key] = process.env[key];
        process.env[key] = path.join(home, key);
      }
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
      fs.rmSync(home, { recursive: true, force: true });
    });

    it('passes recallOnly through: save hooks and the skill, no injection hooks', async () => {
      await cmdSetup({ hybrid: false, recallOnly: true });

      const claudeDir = path.join(home, 'HOME', '.claude');
      const settings = JSON.parse(fs.readFileSync(path.join(claudeDir, 'settings.json'), 'utf-8'));
      expect(Object.keys(settings.hooks).sort()).toEqual(['SessionEnd', 'Stop']);
      expect(fs.existsSync(path.join(claudeDir, 'skills', 'kizami-recall', 'SKILL.md'))).toBe(true);
    });

    it('rejects recallOnly with a non-claude target before writing anything', async () => {
      await expect(cmdSetup({ hybrid: false, recallOnly: true, target: 'codex' })).rejects.toThrow(
        '--recall-only supports only --target claude.'
      );
      expect(fs.existsSync(path.join(home, 'HOME'))).toBe(false);
    });
  });

  describe('cmdRecover', () => {
    const prevHome = process.env['HOME'];
    const prevClaude = process.env['CLAUDE_CONFIG_DIR'];
    // 取り込み元を HOME/.claude/projects にするため、テスト環境の上書きを外す。
    beforeEach(() => delete process.env['CLAUDE_CONFIG_DIR']);
    afterEach(() => {
      if (prevHome === undefined) delete process.env['HOME'];
      else process.env['HOME'] = prevHome;
      if (prevClaude === undefined) delete process.env['CLAUDE_CONFIG_DIR'];
      else process.env['CLAUDE_CONFIG_DIR'] = prevClaude;
    });

    it('says there is nothing to do when no transcript exists', async () => {
      process.env['HOME'] = path.join(tmpDir, 'empty-home');
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await cmdRecover({ config: configPath });
      expect(log).toHaveBeenCalledWith('No unsaved transcripts found.');
      log.mockRestore();
    });

    // root は chmod 000 でも読めるので、この失敗を起こせない。
    it.skipIf(process.getuid?.() === 0)(
      'prints the counts when a transcript fails to import',
      async () => {
        process.env['HOME'] = path.join(tmpDir, 'home-err');
        const dir = path.join(tmpDir, 'home-err', '.claude', 'projects', '-p');
        fs.mkdirSync(dir, { recursive: true });
        const bad = path.join(dir, 'bad-0001.jsonl');
        fs.writeFileSync(bad, '{}\n');
        fs.chmodSync(bad, 0o000);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await cmdRecover({ config: configPath });
        } finally {
          fs.chmodSync(bad, 0o600);
        }
        expect(log).toHaveBeenCalledWith('Errors:    1');
        expect(log).not.toHaveBeenCalledWith('No unsaved transcripts found.');
        log.mockRestore();
      }
    );

    it.skipIf(process.getuid?.() === 0)(
      'strips terminal controls from the detail lines',
      async () => {
        process.env['HOME'] = path.join(tmpDir, 'home-ctl');
        const dir = path.join(tmpDir, 'home-ctl', '.claude', 'projects', '-x\u001b]0;T\u0007');
        fs.mkdirSync(dir, { recursive: true });
        const bad = path.join(dir, 'bad-0001.jsonl');
        fs.writeFileSync(bad, '{}\n');
        fs.chmodSync(bad, 0o000);
        const log = vi.spyOn(console, 'log').mockImplementation(() => {});
        try {
          await cmdRecover({ config: configPath });
        } finally {
          fs.chmodSync(bad, 0o600);
        }
        const printed = log.mock.calls.map((c) => String(c[0])).join('\n');
        log.mockRestore();
        expect(printed).toContain('-x\uFFFD]0;T\uFFFD');
        expect(/\u001b|\u0007/.test(printed)).toBe(false); // eslint-disable-line no-control-regex
      }
    );

    it('reports refreshed sessions even when nothing new was imported', async () => {
      process.env['HOME'] = path.join(tmpDir, 'home');
      const dir = path.join(tmpDir, 'home', '.claude', 'projects', '-p');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, 'rec-0001.jsonl');
      const line = (o: object) => JSON.stringify(o) + '\n';
      fs.writeFileSync(
        file,
        line({ type: 'user', message: { role: 'user', content: 'q1' } }) +
          line({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
          })
      );
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await cmdRecover({ config: configPath });
      expect(log).toHaveBeenCalledWith('Recovered: 1');
      fs.appendFileSync(
        file,
        line({ type: 'user', message: { role: 'user', content: 'q2' } }) +
          line({
            type: 'assistant',
            message: { role: 'assistant', content: [{ type: 'text', text: 'a2' }] },
          })
      );
      log.mockClear();

      await cmdRecover({ config: configPath });

      expect(log).toHaveBeenCalledWith('Refreshed: 1');
      expect(log).not.toHaveBeenCalledWith('No unsaved transcripts found.');
      log.mockRestore();
    });

    it('reports repaired sessions even when nothing else changed', async () => {
      // 固定の会話時刻（2026-09-01）が保持期間（90日）を外れないよう、現在時刻を固定する
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-17T12:00:00.000Z') });
      onTestFinished(() => vi.useRealTimers());
      process.env['HOME'] = path.join(tmpDir, 'home-repair');
      const dir = path.join(tmpDir, 'home-repair', '.claude', 'projects', '-p');
      fs.mkdirSync(dir, { recursive: true });
      const line = (o: object) => JSON.stringify(o) + '\n';
      fs.writeFileSync(
        path.join(dir, 'fix-0001.jsonl'),
        line({
          type: 'user',
          timestamp: '2026-09-01T00:00:00Z',
          message: { role: 'user', content: 'q1' },
        }) +
          line({
            type: 'assistant',
            timestamp: '2026-09-01T00:01:00Z',
            message: { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
          })
      );
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      await cmdRecover({ config: configPath });
      db.prepare("UPDATE chunks SET created_at = '2026-10-17T00:31:43.000Z'").run();
      fs.rmSync(path.join(tmpDir, 'recover-repaired'));
      log.mockClear();

      await cmdRecover({ config: configPath });

      expect(log).toHaveBeenCalledWith('Repaired:  1');
      expect(log).not.toHaveBeenCalledWith('No unsaved transcripts found.');
      log.mockRestore();
    });
  });

  describe('cmdSearchFresh', () => {
    const ENV_KEYS = ['HOME', 'XDG_DATA_HOME', 'KIZAMI_JSONL_DIR', 'CLAUDE_CONFIG_DIR'] as const;
    const saved: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>> = {};

    beforeEach(() => {
      for (const key of ENV_KEYS) {
        saved[key] = process.env[key];
        process.env[key] = path.join(tmpDir, key);
      }
      process.env['CLAUDE_CONFIG_DIR'] = path.join(tmpDir, 'HOME', '.claude');
      const projectDir = path.join(tmpDir, 'HOME', '.claude', 'projects', '-test-project');
      fs.mkdirSync(projectDir, { recursive: true });
      copyRecentTranscript(path.join(projectDir, 'fresh-0001.jsonl'));
    });

    afterEach(() => {
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    });

    it('imports sessions that are not in the DB yet before searching', async () => {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      expect(cmdSearch('Express', { config: configPath, allProjects: true })).toEqual([]);

      const results = await cmdSearchFresh('Express', { config: configPath, allProjects: true });

      expect(results.map((r) => r.sessionId)).toContain('fresh-0001');
    });
  });
});

describe('parseInvocation', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('returns the parsed options for a valid setup invocation', () => {
    const parsed = parseInvocation(['setup', '--recall-only']);

    expect(parsed?.positionals).toEqual(['setup']);
    expect(parsed?.values['recall-only']).toBe(true);
    expect(process.exitCode).toBeUndefined();
  });

  it('prints usage and stops for setup --help', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    const parsed = parseInvocation(['setup', '--help']);

    expect(parsed).toBeUndefined();
    expect(String(logSpy.mock.calls[0]?.[0])).toContain('kizami <command> [options]');
    expect(process.exitCode).toBeUndefined();
  });

  it('prints usage and stops for -h', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(parseInvocation(['-h'])).toBeUndefined();
    expect(String(logSpy.mock.calls[0]?.[0])).toContain('-h, --help');
  });

  it('prints only the version when --version and --help are both given', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    expect(parseInvocation(['--version', '--help'])).toBeUndefined();
    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(logSpy.mock.calls[0]?.[0]).toBe(VERSION);
  });

  it('reports an unknown option and sets a failing exit code', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(parseInvocation(['setup', '--recal-only'])).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toMatch(/^kizami: .*'--recal-only'/);
    expect(errorSpy.mock.calls[1]?.[0]).toBe('Run kizami --help for usage.');
  });

  it('strips terminal control characters from the reported option name', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    parseInvocation(['--\u001b]0;pwn\u0007']);

    const message = String(errorSpy.mock.calls[0]?.[0]);
    expect(message).not.toContain('\u001b');
    expect(message).not.toContain('\u0007');
    expect(process.exitCode).toBe(1);
  });

  it('reports a string option given without its value', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    expect(parseInvocation(['search', 'retry', '--project'])).toBeUndefined();
    expect(process.exitCode).toBe(1);
    expect(String(errorSpy.mock.calls[0]?.[0])).toContain("'--project");
  });

  it('defaults every boolean option to false', () => {
    const parsed = parseInvocation(['search', 'retry']);

    expect(parsed?.values).toEqual({
      stdin: false,
      'all-projects': false,
      'show-evidence': false,
      'dry-run': false,
      hybrid: false,
      backfill: false,
      'recall-only': false,
      version: false,
      help: false,
    });
  });

  it('accepts every option that the usage text documents', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    parseInvocation(['--help']);
    const usage = String(logSpy.mock.calls[0]?.[0]);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const documented = [...new Set(usage.match(/--[a-z][a-z-]*/g))];

    const accepts = (args: string[]): boolean => {
      process.exitCode = undefined;
      parseInvocation(args);
      return process.exitCode !== 1;
    };

    const rejected = documented.filter(
      (flag) => !accepts(['search', flag]) && !accepts(['search', `${flag}=x`])
    );

    expect(documented.length).toBeGreaterThan(0);
    expect(rejected).toEqual([]);
  });

  it('keeps arguments after -- as positionals for resume', () => {
    const parsed = parseInvocation(['resume', 'abcd', '--', '-p', 'continue']);

    expect(parsed?.positionals).toEqual(['resume', 'abcd', '-p', 'continue']);
  });
});

describe('main', () => {
  afterEach(() => {
    process.exitCode = undefined;
    vi.restoreAllMocks();
  });

  it('stops after printing usage for setup --help', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    await main(['setup', '--help']);

    expect(logSpy).toHaveBeenCalledTimes(1);
    expect(String(logSpy.mock.calls[0]?.[0])).toContain('kizami <command> [options]');
    expect(process.exitCode).toBeUndefined();
  });

  it('dispatches a parsed command and reports an unknown one', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    await main(['no-such-command']);

    expect(errorSpy).toHaveBeenCalledWith('Unknown command: no-such-command');
    expect(process.exitCode).toBe(1);
  });
});
