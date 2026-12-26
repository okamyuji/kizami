import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { getDefaultConfig } from '../../src/config';
import { getDatabase } from '../../src/db/connection';
import { initializeSchema } from '../../src/db/schema';
import { Store } from '../../src/db/store';
import { repairRequestCopies } from '../../src/hooks/request-copies';
import { compactSessions } from '../../src/jsonl/compact';
import { appendSessionDeletion } from '../../src/jsonl/deletion';
import { getJsonlFilePath } from '../../src/jsonl/path';
import { JsonlTransactionWriter, JsonlWriter } from '../../src/jsonl/writer';
import type { JsonlChunkRecord } from '../../src/jsonl/types';

// fsync の抜けと閉じ忘れは書いた内容に現れないので、node:fs の呼び出し順で確かめる
// モジュール全体を監視すると、Node 24 では JSONL を読むストリームが終わらない。確かめる関数だけを差し替える
vi.mock('node:fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  const spied = {
    openSync: vi.fn(real.openSync),
    fsyncSync: vi.fn(real.fsyncSync),
    closeSync: vi.fn(real.closeSync),
    renameSync: vi.fn(real.renameSync),
  };
  return { ...real, ...spied, default: { ...real, ...spied } };
});

interface FileEvent {
  order: number;
  op: 'open' | 'fsync' | 'close' | 'rename';
  file: string;
}

/** open、fsync、close、rename を呼ばれた順に並べる。fd は使い回されるので、直前の open のパスに読み替える。 */
function fileEvents(): FileEvent[] {
  const open = vi.mocked(fs.openSync).mock;
  const calls = [
    ...open.calls.map(([file], i) => ({
      order: open.invocationCallOrder[i],
      op: 'open' as const,
      arg: String(file),
      fd: open.results[i].value as number,
    })),
    ...(['fsync', 'close'] as const).flatMap((op) => {
      const mock = vi.mocked(op === 'fsync' ? fs.fsyncSync : fs.closeSync).mock;
      return mock.calls.map(([fd], i) => ({
        order: mock.invocationCallOrder[i],
        op,
        arg: '',
        fd,
      }));
    }),
    ...vi.mocked(fs.renameSync).mock.calls.map(([from], i) => ({
      order: vi.mocked(fs.renameSync).mock.invocationCallOrder[i],
      op: 'rename' as const,
      arg: String(from),
      fd: -1,
    })),
  ].sort((a, b) => a.order - b.order);
  const paths = new Map<number, string>();
  return calls.map(({ order, op, arg, fd }) => {
    if (op === 'open') paths.set(fd, arg);
    return { order, op, file: op === 'open' || op === 'rename' ? arg : (paths.get(fd) ?? '') };
  });
}

/** 開いた回数だけ閉じられていないパス。 */
function leftOpen(): string[] {
  const open = new Map<string, number>();
  for (const { op, file } of fileEvents()) {
    if (op === 'open') open.set(file, (open.get(file) ?? 0) + 1);
    if (op === 'close') open.set(file, (open.get(file) ?? 0) - 1);
  }
  return [...open].filter(([, n]) => n > 0).map(([file]) => file);
}

const opsOn = (file: string) =>
  fileEvents()
    .filter((e) => e.file === file)
    .map((e) => e.op);

describe('durability of the JSONL store', () => {
  let tmp: string;
  let jsonlDir: string;
  let month: string;

  const record = (id: string, sessionId: string): JsonlChunkRecord => ({
    v: 1,
    type: 'chunk',
    id,
    sessionId,
    projectPath: '/p',
    chunkIndex: 0,
    content: `content-${id}`,
    role: 'human',
    metadata: JSON.stringify({ filePaths: [], toolNames: [], errorMessages: [] }),
    tokenCount: 1,
    createdAt: '2026-10-01T00:00:00.000Z',
  });
  const append = (id: string, sessionId = 's1') =>
    new JsonlWriter(jsonlDir).appendRecords([record(id, sessionId)]);

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'kizami-durability-'));
    jsonlDir = path.join(tmp, 'jsonl');
    month = getJsonlFilePath(jsonlDir, new Date());
  });
  afterEach(() => {
    vi.restoreAllMocks();
    // 使われずに残った mockImplementationOnce を次のテストへ持ち越さない
    vi.resetAllMocks();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** ここから後の呼び出しを記録し、ロックを取った書き手がすべて閉じられたことを確かめる関数を返す。 */
  function watch() {
    vi.clearAllMocks();
    const locked = vi.spyOn(JsonlTransactionWriter.prototype, 'withExclusiveTransaction');
    const closed = vi.spyOn(JsonlTransactionWriter.prototype, 'close');
    return () => {
      expect(locked.mock.contexts.length).toBeGreaterThan(0);
      for (const writer of locked.mock.contexts) expect(closed.mock.contexts).toContain(writer);
    };
  }

  it('syncs appended records before closing the file and the writer', () => {
    const expectWritersClosed = watch();
    append('a');
    expect(opsOn(month).join()).toContain('fsync,close');
    expect(leftOpen()).toEqual([]);
    expectWritersClosed();
  });

  it('closes the file and the writer when the sync of an append fails', () => {
    const expectWritersClosed = watch();
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
      throw new Error('disk gone');
    });
    expect(() => append('a')).toThrow('disk gone');
    expect(leftOpen()).toEqual([]);
    expectWritersClosed();
  });

  function deletedSession(): void {
    append('a');
    append('b', 's2');
    appendSessionDeletion(jsonlDir, 's1');
  }

  it('syncs the compacted copy before the rename and the directory after it', async () => {
    deletedSession();
    const expectWritersClosed = watch();
    expect(await compactSessions(jsonlDir, new Set(['s1']))).toBe('compacted');
    const tmpFile = fileEvents().find((e) => e.op === 'rename')!.file;
    expect(
      fileEvents()
        .filter((e) => e.file === tmpFile || e.file === jsonlDir)
        .map((e) => `${e.op} ${e.file === tmpFile ? 'copy' : 'dir'}`)
    ).toEqual([
      'open copy',
      'fsync copy',
      'close copy',
      'rename copy',
      'open dir',
      'fsync dir',
      'close dir',
    ]);
    expect(leftOpen()).toEqual([]);
    expectWritersClosed();
  });

  it('closes the compacted copy when its sync fails', async () => {
    deletedSession();
    vi.clearAllMocks();
    vi.mocked(fs.fsyncSync).mockImplementationOnce(() => {
      throw new Error('disk gone');
    });
    await expect(compactSessions(jsonlDir, new Set(['s1']))).rejects.toThrow('disk gone');
    expect(leftOpen()).toEqual([]);
  });

  it('closes the writer and the files when the swap of a compaction fails', async () => {
    deletedSession();
    const expectWritersClosed = watch();
    vi.mocked(fs.renameSync).mockImplementationOnce(() => {
      throw new Error('rename refused');
    });
    await expect(compactSessions(jsonlDir, new Set(['s1']))).rejects.toThrow('rename refused');
    expect(leftOpen()).toEqual([]);
    expectWritersClosed();
  });

  it('closes every file and writer the request-copy repair opens', async () => {
    const d = getDefaultConfig();
    const config = {
      ...d,
      database: { path: path.join(tmp, 'memory.db') },
      storage: { ...d.storage, jsonlDir },
    };
    const db = getDatabase(config.database.path);
    initializeSchema(db);
    const input = { config, store: new Store(db), compact: compactSessions };
    try {
      append('a');
      const expectWritersClosed = watch();
      await repairRequestCopies(input);
      expectWritersClosed();

      // 2 回目は伸びた分に目印があるかをファイルを開いて調べる
      append('b');
      vi.clearAllMocks();
      await repairRequestCopies(input);
      expect(opsOn(month)).toContain('open');
      expect(leftOpen()).toEqual([]);
    } finally {
      db.close();
    }
  });
});
