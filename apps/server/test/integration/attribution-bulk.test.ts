import type { Server } from 'node:http';
import type { AuditEventsResponse, BulkAttributionResult, ProposedAttributionsResponse } from '@foreman/shared';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';
import { setPassword } from '../../src/auth/native.js';
import { loadConfig, type Config } from '../../src/config.js';
import { createDb, type Db } from '../../src/db.js';

/**
 * Ruling on a whole review queue at once (FRM-T-033).
 *
 * The scope and the sources are what make it safe: confirming what the message cited must never
 * also confirm a file overlap, and nothing outside the project named may move. Undo is the other
 * half — one request puts the batch back, row by row, and leaves anything decided since.
 */

const url = process.env['DATABASE_URL'];
const EMAIL = 'attribution-bulk@example.com';
const PASSWORD = 'a-password-for-the-attribution-bulk-tests';
const CODE = 'ATB';
const OTHER = 'ATC';
const shaOf = (n: number) => `bbbbbbbb${n.toString(16).padStart(32, '0')}`;

describe.skipIf(url === undefined)('bulk ruling on attributions', () => {
  let db: Db;
  let server: Server;
  let origin: string;
  let cookie: string;

  const api = (path: string, init: RequestInit = {}) => {
    const headers = new Headers(init.headers);
    headers.set('cookie', cookie);
    if (init.body !== undefined) headers.set('content-type', 'application/json');
    return fetch(`${origin}/api${path}`, { ...init, headers });
  };
  const post = (path: string, body?: unknown) =>
    api(path, { method: 'POST', ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const bulk = async (body: Record<string, unknown>) => {
    const res = await post('/attributions/bulk', body);
    expect(res.status, await res.clone().text()).toBe(200);
    return (await res.json()) as BulkAttributionResult;
  };
  const counts = async (project: string) => {
    const res = await api(`/attributions?status=proposed&limit=1&project=${project}`);
    expect(res.status).toBe(200);
    return (await res.json()) as ProposedAttributionsResponse;
  };

  /** A project with one task and `cited` message proposals plus `hints` file-overlap ones. */
  const seed = async (code: string, base: number, cited: number, hints: number) => {
    await post('/projects', { code, name: `Bulk ${code}` });
    const created = await post(`/projects/${code}/tasks`, { title: 'Work' });
    const task = (await created.json()) as { id: string };
    const project = await db.project.findFirstOrThrow({ where: { code } });
    const repo = await db.repo.create({ data: { projectId: project.id, fullName: `test/bulk-${code.toLowerCase()}` } });
    for (let i = 0; i < cited + hints; i += 1) {
      const commit = await db.commit.create({
        data: { repoId: repo.id, sha: shaOf(base + i), message: `Work ${String(i)}`, author: 'tester', committedAt: new Date() },
      });
      await db.commitTask.create({
        data: {
          commitId: commit.id,
          taskId: task.id,
          source: i < cited ? 'message' : 'file_overlap',
          confidence: i < cited ? 0.7 : 0.3,
        },
      });
    }
    return task.id;
  };

  beforeAll(async () => {
    const config: Config = loadConfig({
      NODE_ENV: 'test',
      BASE_URL: 'http://localhost:3200',
      DATABASE_URL: url ?? '',
      KEK: Buffer.alloc(32, 1).toString('base64'),
      PEPPER: Buffer.alloc(32, 2).toString('base64'),
      COOKIE_KEYS: Buffer.alloc(32, 3).toString('base64'),
    });
    db = createDb(url ?? '');
    await db.user.deleteMany({ where: { email: EMAIL } });
    const user = await db.user.create({ data: { email: EMAIL, displayName: 'Attribution bulk', status: 'active' } });
    await setPassword({ db, config }, user.id, PASSWORD);
    server = await new Promise<Server>((resolve) => {
      const s = createApp({ config, db }).listen(0, () => { resolve(s); });
    });
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no port');
    origin = `http://127.0.0.1:${String(address.port)}`;
    const signIn = await fetch(`${origin}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
    });
    cookie = (signIn.headers.get('set-cookie') ?? '').split(';')[0] ?? '';
  });

  const clean = async () => {
    await db.project.deleteMany({ where: { code: { in: [CODE, OTHER] } } });
    await db.auditEvent.deleteMany({ where: { entityHumanId: { in: [CODE, OTHER] } } });
    await db.auditEvent.deleteMany({ where: { entityHumanId: { startsWith: 'bbbbbbbb' } } });
  };
  beforeEach(clean);

  afterAll(async () => {
    await clean();
    await db.user.deleteMany({ where: { email: EMAIL } });
    await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    await db.$disconnect();
  });

  it('counts the queue by source', async () => {
    await seed(CODE, 0, 3, 2);
    const page = await counts(CODE);
    expect(page.total).toBe(5);
    expect(page.bySource).toEqual({ declared: 0, message: 3, file_overlap: 2 });
  });

  it('confirms only the cited proposals, only in the project named, each audited on its commit', async () => {
    await seed(CODE, 0, 3, 2);
    await seed(OTHER, 100, 2, 0);

    const result = await bulk({ ruling: 'confirm', sources: ['declared', 'message'], project: CODE });
    expect(result.count).toBe(3);
    expect(result.byProject).toEqual([{ code: CODE, count: 3 }]);
    expect(result.auditEventIds).toHaveLength(1);

    expect((await counts(CODE)).bySource).toEqual({ declared: 0, message: 0, file_overlap: 2 });
    expect((await counts(OTHER)).total).toBe(2);

    const confirmed = await db.commitTask.findMany({ where: { confirmed: true, task: { project: { code: CODE } } } });
    expect(confirmed).toHaveLength(3);
    expect(confirmed.every((row) => row.confirmedBy !== null && row.source === 'message')).toBe(true);

    const res = await api(`/audit-events?entity=${shaOf(0).slice(0, 12)}`);
    const history = (await res.json()) as AuditEventsResponse;
    expect(history.items[0]?.summary).toBeDefined();
  });

  it('rejects the hints and leaves the cited ones waiting', async () => {
    await seed(CODE, 0, 3, 2);
    const result = await bulk({ ruling: 'reject', sources: ['file_overlap'], project: CODE });
    expect(result.count).toBe(2);
    expect((await counts(CODE)).bySource).toEqual({ declared: 0, message: 3, file_overlap: 0 });
    expect(await db.commitTask.count({ where: { rejectedAt: { not: null } } })).toBeGreaterThanOrEqual(2);
  });

  it('refuses a ruling with no scope at all', async () => {
    const res = await post('/attributions/bulk', { ruling: 'confirm', sources: ['message'] });
    expect(res.status).toBe(400);
  });

  it('undoes the batch in one request, leaving a row ruled on since', async () => {
    const taskId = await seed(CODE, 0, 4, 0);
    const result = await bulk({ ruling: 'confirm', sources: ['message'], project: CODE });
    expect(result.count).toBe(4);

    // Somebody rejects one of them afterwards: the undo must not overwrite that.
    const changed = await db.commit.findFirstOrThrow({ where: { sha: shaOf(0) } });
    await post(`/projects/${CODE}/attributions/${shaOf(0)}/reject`, { task: (await db.task.findUniqueOrThrow({ where: { id: taskId } })).humanId });

    const undo = await post(`/undo/${result.auditEventIds[0] ?? ''}`);
    expect(undo.status, await undo.clone().text()).toBe(200);

    expect((await counts(CODE)).bySource.message).toBe(3);
    const kept = await db.commitTask.findUniqueOrThrow({ where: { commitId_taskId: { commitId: changed.id, taskId } } });
    expect(kept.rejectedAt).not.toBeNull();

    const again = await post(`/undo/${result.auditEventIds[0] ?? ''}`);
    expect(again.status).toBe(409);

    const batch = await db.auditEvent.findUniqueOrThrow({ where: { id: result.auditEventIds[0] ?? '' } });
    expect(batch.undoneByEventId).not.toBeNull();
    const children = await db.auditEvent.count({ where: { undoneByEventId: batch.undoneByEventId, entityType: 'commit' } });
    expect(children).toBe(3);
  });

  it('confirms a queue of a thousand in one call', async () => {
    await seed(CODE, 0, 1000, 0);
    const started = Date.now();
    const result = await bulk({ ruling: 'confirm', sources: ['message'], project: CODE });
    expect(result.count).toBe(1000);
    expect(Date.now() - started).toBeLessThan(30_000);
    const undo = await post(`/undo/${result.auditEventIds[0] ?? ''}`);
    expect(undo.status, await undo.clone().text()).toBe(200);
    expect((await counts(CODE)).total).toBe(1000);
  }, 120_000);
});
