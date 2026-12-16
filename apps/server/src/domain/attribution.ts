import { parseHumanId, type BulkAttributionResult, type ProposedAttribution } from '@foreman/shared';
import { type Db, type Prisma } from '../db.js';
import type { AttributionSource } from '../generated/prisma/enums.js';
import { record, scrub, type Actor } from './audit.js';
import { NotFound } from './errors.js';
import { codeFilter } from './scope.js';

/**
 * Attributing a commit to the work it was done for (T-5.7, FRM-REQ-106, FRM-REQ-107).
 *
 * This is the piece the red team rewrote, and it is worth saying why in the file itself.
 *
 * The plan specified **file-path overlap** as the primary mechanism: a task declares the files it
 * will touch, and a commit touching those files is attributed to it. Measured against the real
 * corpus, only **60 of 363** tasks declare files at all — 17% — and twelve scopes of work have no
 * task IDs in them whatsoever. The feature would have shipped, worked exactly as designed, and
 * produced almost nothing (RT-01).
 *
 * What the corpus does have is commit messages that cite the task: **55% in D3 Auth**. So the
 * order is now:
 *
 * | Rank | Signal | What it is |
 * |:-:|---|---|
 * | 1 | agent-declared, via `foreman_attribute` | a fact — Claude knows what it was working on |
 * | 2 | the commit message citing `T-13.9` | an exact match, high confidence |
 * | 3 | file overlap with a task's declared paths | a hint, and never more |
 *
 * **Every one of these is a proposal until a person confirms it** (FRM-REQ-108). The precedence
 * decides which proposal is offered, not which one is true.
 */

/** Confidence per signal. Ordered, and the numbers are the precedence made explicit. */
export const CONFIDENCE: Record<AttributionSource, number> = {
  declared: 1,
  message: 0.9,
  file_overlap: 0.3,
};

export interface Proposal {
  readonly taskHumanId: string;
  readonly source: AttributionSource;
  readonly confidence: number;
  /** What was seen. Kept so a person confirming can check rather than trust. */
  readonly evidence: Record<string, unknown>;
}

/**
 * Human IDs in a commit subject or body.
 *
 * **Both forms.** Foreman's IDs are project-prefixed (`BND-T-13.9`, ADR-008), but not one real
 * commit message in three repositories writes them that way — they all say `T-13.9`, because the
 * person typing knows which repository they are in. A parser that only accepted the canonical form
 * would have scored zero on the entire corpus it was built for.
 */
const PREFIXED = /\b([A-Z][A-Z0-9]{1,7})-(T|REQ|P|ADR)-(\d+(?:\.\d+)?)\b/g;
const BARE = /(?<![A-Z0-9-])(T|REQ|P|ADR)-(\d+(?:\.\d+)?)\b/g;

export interface CitedId {
  readonly humanId: string;
  /** True when the message wrote the project code itself rather than relying on the repo. */
  readonly explicit: boolean;
}

export function parseCitations(message: string, projectCode: string): CitedId[] {
  const found = new Map<string, CitedId>();

  for (const match of message.matchAll(PREFIXED)) {
    const [whole, code] = match;
    // A prefixed ID naming another project is a cross-reference, not this commit's work.
    if (code === projectCode) found.set(whole, { humanId: whole, explicit: true });
  }

  for (const match of message.matchAll(BARE)) {
    const [, type, seq] = match;
    if (type === undefined || seq === undefined) continue;
    const humanId = `${projectCode}-${type}-${normalizeSeq(type, seq)}`;
    // An explicit citation of the same thing already recorded it; do not downgrade it.
    if (!found.has(humanId)) found.set(humanId, { humanId, explicit: false });
  }

  return [...found.values()];
}

/**
 * Requirements are zero-padded to three (`REQ-007`); task IDs carry their phase and are not
 * (`T-13.9`). A message saying `REQ-7` means `REQ-007`, and failing to match that is a miss
 * nobody would ever diagnose.
 */
function normalizeSeq(type: string, seq: string): string {
  if (seq.includes('.')) return seq;
  return type === 'T' ? seq : seq.padStart(3, '0');
}

export interface CommitForAttribution {
  readonly id: string;
  readonly sha: string;
  readonly message: string;
  readonly files: readonly string[];
}

/**
 * Everything this commit could plausibly belong to, best first.
 *
 * Returns proposals rather than writing them, so the ranking is testable without a database and
 * the caller decides what to do with a weak hint.
 */
export async function proposalsFor(
  db: Db,
  projectId: string,
  projectCode: string,
  commit: CommitForAttribution,
): Promise<Proposal[]> {
  const cited = parseCitations(commit.message, projectCode);
  const out: Proposal[] = [];

  // ─── Signal 2: the message ───────────────────────────────────────────────
  const taskIds = cited.filter((c) => parseHumanId(c.humanId)?.type === 'T');
  if (taskIds.length > 0) {
    const tasks = await db.task.findMany({
      where: { projectId, deletedAt: null, humanId: { in: taskIds.map((c) => c.humanId) } },
      select: { humanId: true },
    });
    for (const task of tasks) {
      out.push({
        taskHumanId: task.humanId,
        source: 'message',
        confidence: CONFIDENCE.message,
        evidence: {
          citedAs: taskIds.find((c) => c.humanId === task.humanId)?.explicit === true
            ? task.humanId
            : task.humanId.slice(projectCode.length + 1),
          subject: commit.message.split('\n')[0]?.slice(0, 200) ?? '',
        },
      });
    }
  }

  // A requirement cited with no task is still a signal: the tasks satisfying that requirement are
  // the work it names. Weaker than naming the task, and marked as such.
  const requirementIds = cited.filter((c) => parseHumanId(c.humanId)?.type === 'REQ');
  if (requirementIds.length > 0 && out.length === 0) {
    const viaRequirement = await db.task.findMany({
      where: {
        projectId,
        deletedAt: null,
        requirements: {
          some: { requirement: { humanId: { in: requirementIds.map((c) => c.humanId) }, deletedAt: null } },
        },
      },
      select: { humanId: true },
    });
    for (const task of viaRequirement) {
      out.push({
        taskHumanId: task.humanId,
        source: 'message',
        // Below a direct task citation: the commit named the *why*, and the task is an inference
        // from it. Two tasks may satisfy one requirement.
        confidence: CONFIDENCE.message - 0.2,
        evidence: { viaRequirement: requirementIds.map((c) => c.humanId) },
      });
    }
  }

  // ─── Signal 3: file overlap ──────────────────────────────────────────────
  //
  // Last, and weak on purpose. Two tasks touching `apps/server/src/app.ts` is the normal case, not
  // the exception — this proposes, and a person decides.
  if (commit.files.length > 0) {
    const declared = await db.taskFile.findMany({
      where: {
        path: { in: [...commit.files] },
        task: { projectId, deletedAt: null },
      },
      select: { path: true, task: { select: { humanId: true } } },
    });

    const byTask = new Map<string, string[]>();
    for (const row of declared) {
      byTask.set(row.task.humanId, [...(byTask.get(row.task.humanId) ?? []), row.path]);
    }

    for (const [humanId, paths] of byTask) {
      // A task already proposed by a stronger signal is not proposed again by a weaker one.
      if (out.some((p) => p.taskHumanId === humanId)) continue;
      out.push({
        taskHumanId: humanId,
        source: 'file_overlap',
        confidence: CONFIDENCE.file_overlap,
        evidence: { paths },
      });
    }
  }

  // Deterministic under conflict: confidence first, then the ID, so two signals disagreeing
  // always resolve the same way rather than by whichever query returned first.
  return out.sort(
    (a, b) => b.confidence - a.confidence || a.taskHumanId.localeCompare(b.taskHumanId),
  );
}

/**
 * Record proposals against a commit.
 *
 * **Never `confirmed: true`.** There is no argument to this function that could make it write one,
 * which is the point: confirmation is a separate act, by a person or by Claude declaring what it
 * did (FRM-REQ-108, FRM-REQ-109).
 */
export async function proposeAttributions(
  db: Db,
  commitId: string,
  proposals: readonly Proposal[],
): Promise<number> {
  let written = 0;

  for (const proposal of proposals) {
    const task = await db.task.findFirst({
      where: { humanId: proposal.taskHumanId, deletedAt: null },
      select: { id: true },
    });
    if (task === null) continue;

    const existing = await db.commitTask.findUnique({
      where: { commitId_taskId: { commitId, taskId: task.id } },
      select: { confirmed: true, rejectedAt: true },
    });

    // A rejected proposal stays rejected. Re-proposing what somebody has already turned down is
    // how a review queue becomes something people stop reading.
    if (existing !== null && existing.rejectedAt !== null) continue;
    // A confirmed attribution is a fact; a fresh proposal must not downgrade it.
    if (existing?.confirmed === true) continue;

    await db.commitTask.upsert({
      where: { commitId_taskId: { commitId, taskId: task.id } },
      create: {
        commitId,
        taskId: task.id,
        source: proposal.source,
        confidence: proposal.confidence,
        evidence: proposal.evidence as Prisma.InputJsonObject,
      },
      update: {
        source: proposal.source,
        confidence: proposal.confidence,
        evidence: proposal.evidence as Prisma.InputJsonObject,
      },
    });
    written += 1;
  }

  return written;
}

// ─── Confirming and rejecting ──────────────────────────────────────────────

export interface ConfirmResult {
  readonly commitSha: string;
  readonly taskHumanId: string;
  readonly confirmed: boolean;
  /** The audit event the decision wrote (FRM-REQ-243). */
  readonly auditEventIds: string[];
}

/**
 * Confirm an attribution — from the console, or from Claude via `foreman_attribute`.
 *
 * A declaration by the agent is confirmed on arrival: it is not an inference to be reviewed, it is
 * the one party that actually knows saying what it did.
 */
export async function confirmAttribution(
  db: Db,
  actor: Actor,
  sha: string,
  taskHumanId: string,
  options: { declared?: boolean } = {},
): Promise<ConfirmResult> {
  const commit = await db.commit.findFirst({
    where: { sha: { startsWith: sha } },
    select: { id: true, sha: true },
  });
  if (commit === null) throw new NotFound(`commit ${sha}`);

  const task = await db.task.findFirst({
    where: { humanId: taskHumanId, deletedAt: null },
    select: { id: true, humanId: true },
  });
  if (task === null) throw new NotFound(taskHumanId);

  return db.$transaction(async (tx) => {
    // Held while the row is read and written, so a concurrent undo of an earlier decision (or a
    // second decision) sees this one whole (FRM-T-18.14).
    await tx.$queryRaw`SELECT 1 FROM commit_task WHERE commit_id = ${commit.id}::uuid AND task_id = ${task.id}::uuid FOR UPDATE`;
    const before = await tx.commitTask.findUnique({
      where: { commitId_taskId: { commitId: commit.id, taskId: task.id } },
    });

    const row = await tx.commitTask.upsert({
      where: { commitId_taskId: { commitId: commit.id, taskId: task.id } },
      create: {
        commitId: commit.id,
        taskId: task.id,
        source: options.declared === true ? 'declared' : (before?.source ?? 'declared'),
        confidence: options.declared === true ? CONFIDENCE.declared : (before?.confidence ?? CONFIDENCE.declared),
        confirmed: true,
        confirmedAt: new Date(),
        confirmedBy: actor.actor,
        ...(options.declared === true ? { evidence: { declaredBy: actor.actor } } : {}),
      },
      update: {
        confirmed: true,
        confirmedAt: new Date(),
        confirmedBy: actor.actor,
        // Confirming clears a previous rejection: somebody changed their mind, which is allowed.
        rejectedAt: null,
        ...(options.declared === true
          ? { source: 'declared', confidence: CONFIDENCE.declared }
          : {}),
      },
    });

    const event = await record(tx, {
      ...actor,
      action: 'update',
      entityType: 'commit',
      entityId: commit.id,
      entityHumanId: commit.sha.slice(0, 12),
      before,
      after: row,
    });

    return { commitSha: commit.sha, taskHumanId: task.humanId, confirmed: true, auditEventIds: [event] };
  });
}

export async function rejectAttribution(
  db: Db,
  actor: Actor,
  sha: string,
  taskHumanId: string,
): Promise<ConfirmResult> {
  const commit = await db.commit.findFirst({
    where: { sha: { startsWith: sha } },
    select: { id: true, sha: true },
  });
  if (commit === null) throw new NotFound(`commit ${sha}`);

  const task = await db.task.findFirst({
    where: { humanId: taskHumanId, deletedAt: null },
    select: { id: true, humanId: true },
  });
  if (task === null) throw new NotFound(taskHumanId);

  return db.$transaction(async (tx) => {
    // Held while the row is read and written, so a concurrent undo of an earlier decision (or a
    // second decision) sees this one whole (FRM-T-18.14).
    await tx.$queryRaw`SELECT 1 FROM commit_task WHERE commit_id = ${commit.id}::uuid AND task_id = ${task.id}::uuid FOR UPDATE`;
    const before = await tx.commitTask.findUnique({
      where: { commitId_taskId: { commitId: commit.id, taskId: task.id } },
    });
    if (before === null) throw new NotFound(`no proposal linking ${commit.sha.slice(0, 12)} to ${task.humanId}`);

    // Rejected, not deleted: the row is what stops the same proposal being made again on the next
    // reconcile, and a queue that re-offers what you turned down is one you stop reading.
    const row = await tx.commitTask.update({
      where: { commitId_taskId: { commitId: commit.id, taskId: task.id } },
      data: { confirmed: false, rejectedAt: new Date(), confirmedAt: null, confirmedBy: null },
    });

    const event = await record(tx, {
      ...actor,
      action: 'update',
      entityType: 'commit',
      entityId: commit.id,
      entityHumanId: commit.sha.slice(0, 12),
      before,
      after: row,
    });

    return { commitSha: commit.sha, taskHumanId: task.humanId, confirmed: false, auditEventIds: [event] };
  });
}

// ─── The review queue across a scope (FRM-T-18.7) ──────────────────────────

/**
 * Every attribution nobody has confirmed or rejected, across the projects a scope admits, newest
 * commit first — what the Review tab of `/findings` rules on.
 *
 * **Counted the way the brief counts it**: by the project of the task it claims, a live task, and
 * nothing confirmed or rejected. The sidebar's "N waiting for review" reads the brief, so the queue
 * that empties it must hold exactly those rows, or the count and the list disagree.
 */
export async function proposedAcross(
  db: Db,
  options: { codes?: readonly string[] | undefined; project?: string | undefined; limit: number },
): Promise<{ items: ProposedAttribution[]; total: number; bySource: Record<AttributionSource, number> }> {
  const where = {
    confirmed: false,
    rejectedAt: null,
    task: { deletedAt: null, project: { deletedAt: null, ...codeFilter(options.codes, options.project) } },
  };

  const [rows, total] = await Promise.all([
    db.commitTask.findMany({
      where,
      orderBy: [{ commit: { committedAt: 'desc' } }, { createdAt: 'desc' }],
      take: options.limit,
      include: {
        commit: {
          select: {
            sha: true,
            message: true,
            author: true,
            committedAt: true,
            orphanedAt: true,
            repoId: true,
            repo: { select: { fullName: true } },
            files: { select: { path: true }, orderBy: { path: 'asc' } },
          },
        },
        task: {
          select: {
            humanId: true,
            title: true,
            status: true,
            doneWhen: true,
            phase: { select: { humanId: true, name: true } },
            project: { select: { code: true, name: true } },
          },
        },
      },
    }),
    db.commitTask.count({ where }),
  ]);

  // One read for every commit's checks, rather than one per row.
  const checks =
    rows.length === 0
      ? []
      : await db.checkRun.findMany({
          where: { OR: rows.map((row) => ({ repoId: row.commit.repoId, commitSha: row.commit.sha })) },
          orderBy: [{ name: 'asc' }, { createdAt: 'desc' }],
          select: { repoId: true, commitSha: true, name: true, conclusion: true },
        });

  const items = rows.map((row): ProposedAttribution => {
    const mine = checks.filter((c) => c.repoId === row.commit.repoId && c.commitSha === row.commit.sha);
    // The newest result per check name: a re-run supersedes the run before it.
    const latest = new Map<string, string | null>();
    for (const check of mine) if (!latest.has(check.name)) latest.set(check.name, check.conclusion);
    return {
      project: row.task.project,
      commit: {
        sha: row.commit.sha,
        message: row.commit.message,
        author: row.commit.author,
        committedAt: row.commit.committedAt.toISOString(),
        repo: row.commit.repo.fullName,
        files: row.commit.files.map((f) => f.path),
        orphaned: row.commit.orphanedAt !== null,
        checks: [...latest].map(([name, conclusion]) => ({ name, conclusion })),
      },
      task: {
        humanId: row.task.humanId,
        title: row.task.title,
        status: row.task.status,
        doneWhen: row.task.doneWhen,
        phase: row.task.phase,
      },
      source: row.source,
      confidence: Number(row.confidence),
      evidence: row.evidence,
      proposedAt: row.createdAt.toISOString(),
    };
  });

  return { items, total, bySource: await proposedBySource(db, where) };
}

/** The proposals a `where` admits, counted by how each was proposed — every source named, zeros too. */
async function proposedBySource(
  db: Db,
  where: Prisma.CommitTaskWhereInput,
): Promise<Record<AttributionSource, number>> {
  const counts: Record<AttributionSource, number> = { declared: 0, message: 0, file_overlap: 0 };
  const groups = await db.commitTask.groupBy({ by: ['source'], where, _count: { _all: true } });
  for (const group of groups) counts[group.source] = group._count._all;
  return counts;
}

// ─── Ruling on a whole queue at once (FRM-T-033) ───────────────────────────

/**
 * The marker a bulk ruling's batch event carries in `after.event`, beside `link` and `reorder`: the
 * event is recorded on the project, but what it changed is every row its `eventIds` name, so
 * `undo` reverses those rather than the project.
 */
export const ATTRIBUTION_BATCH = 'attribution_batch';

/** What a bulk ruling writes on every row it decides — the same as `confirmAttribution` and `rejectAttribution`. */
function rulingData(ruling: 'confirm' | 'reject', actor: Actor, at: Date) {
  return ruling === 'confirm'
    ? { confirmed: true, confirmedAt: at, confirmedBy: actor.actor, rejectedAt: null }
    : { confirmed: false, confirmedAt: null, confirmedBy: null, rejectedAt: at };
}

/** Rows per statement: a few hundred pairs in one `OR` keeps every statement well inside Postgres' limits. */
const CHUNK = 400;

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += CHUNK) out.push(items.slice(i, i + CHUNK));
  return out;
}

/**
 * Confirm or reject every proposal in a scope whose source is one of `sources` (FRM-T-033).
 *
 * **It is still a person deciding** (ADR-005): nothing here is inferred, it is a ruling made on a
 * set the console showed and counted, and each row records who made it exactly as a single confirm
 * does. What it refuses to be is unscoped by accident: the route insists on a project, a group
 * or an explicit `everywhere`, and the sources are named, so "confirm what the message cited" cannot sweep up a file overlap.
 *
 * **One transaction per project**, so a project's queue is decided whole or not at all and a large
 * group does not hold one long lock across every project. The rows are locked first, as the single
 * confirm locks its one, and re-read, so a proposal ruled on by somebody else meanwhile is left as
 * they left it. Every row gets its own audit event on its commit — the commit's history reads the
 * same either way — and the project gets one batch event naming them, which is what the answer
 * returns: one Undo for the lot.
 */
export async function bulkRuleAttributions(
  db: Db,
  actor: Actor,
  options: {
    ruling: 'confirm' | 'reject';
    sources: readonly AttributionSource[];
    codes?: readonly string[] | undefined;
    project?: string | undefined;
  },
): Promise<BulkAttributionResult> {
  const pending = {
    confirmed: false,
    rejectedAt: null,
    source: { in: [...options.sources] },
    task: { deletedAt: null, project: { deletedAt: null, ...codeFilter(options.codes, options.project) } },
  } satisfies Prisma.CommitTaskWhereInput;

  const candidates = await db.commitTask.findMany({
    where: pending,
    select: { commitId: true, taskId: true, task: { select: { project: { select: { id: true, code: true } } } } },
  });

  const byProject = new Map<string, { code: string; pairs: { commitId: string; taskId: string }[] }>();
  for (const row of candidates) {
    const { id, code } = row.task.project;
    const entry = byProject.get(id) ?? { code, pairs: [] };
    entry.pairs.push({ commitId: row.commitId, taskId: row.taskId });
    byProject.set(id, entry);
  }

  const decided: { code: string; count: number }[] = [];
  const auditEventIds: string[] = [];

  for (const [projectId, { code, pairs }] of byProject) {
    const outcome = await db.$transaction(
      async (tx) => {
        const commitIds = pairs.map((p) => p.commitId);
        const taskIds = pairs.map((p) => p.taskId);
        await tx.$queryRaw`
          SELECT 1 FROM commit_task
          WHERE (commit_id, task_id) IN (SELECT * FROM unnest(${commitIds}::uuid[], ${taskIds}::uuid[]))
          FOR UPDATE`;

        // Re-read under the lock: only what is still waiting is decided.
        const rows = (
          await Promise.all(
            chunks(pairs).map((part) =>
              tx.commitTask.findMany({
                where: { ...pending, OR: part },
                include: { commit: { select: { sha: true } } },
              }),
            ),
          )
        ).flat();
        if (rows.length === 0) return null;

        const at = new Date();
        const data = rulingData(options.ruling, actor, at);
        for (const part of chunks(rows)) {
          await tx.commitTask.updateMany({
            where: { OR: part.map((row) => ({ commitId: row.commitId, taskId: row.taskId })) },
            data,
          });
        }

        const events = await tx.auditEvent.createManyAndReturn({
          data: rows.map(({ commit, ...before }) => ({
            actor: actor.actor,
            actorKind: actor.actorKind,
            ...(actor.requestId === undefined ? {} : { requestId: actor.requestId }),
            action: 'update' as const,
            entityType: 'commit' as const,
            entityId: before.commitId,
            entityHumanId: commit.sha.slice(0, 12),
            before: scrub(before) as Prisma.InputJsonValue,
            after: scrub({ ...before, ...data }) as Prisma.InputJsonValue,
          })),
          select: { id: true },
        });

        const batch = await record(tx, {
          ...actor,
          action: 'update',
          entityType: 'project',
          entityId: projectId,
          entityHumanId: code,
          after: {
            event: ATTRIBUTION_BATCH,
            ruling: options.ruling,
            sources: options.sources,
            count: rows.length,
            eventIds: events.map((e) => e.id),
          },
        });
        return { count: rows.length, batch };
      },
      // A Shipyard-sized queue is a few thousand rows; the default five seconds is for one.
      { timeout: 120_000, maxWait: 10_000 },
    );
    if (outcome === null) continue;
    decided.push({ code, count: outcome.count });
    auditEventIds.push(outcome.batch);
  }

  decided.sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  return {
    ruling: options.ruling,
    count: decided.reduce((sum, p) => sum + p.count, 0),
    byProject: decided,
    auditEventIds,
  };
}
