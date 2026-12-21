import { createHash } from "node:crypto";
import {
  availableCredits,
  CreditError,
  createCreditAccountLedger,
} from "./prepaid";
import {
  recordBillingAmounts,
  recordUnresolved,
  watchSqlClient,
} from "./healthLog";
import {
  createPostgresCreditAccountStore,
  type CreditSql,
  type CreditSqlClient,
} from "./prepaidPostgres";
export { CreditError } from "./prepaid";
export type CreditWorkFunding = {
  kind: "promotional";
  actorId: string;
  beneficiaryId: string;
};
export type DeferredCreditBinding = {
  effectId: string;
  authorizationId: string;
};
/** Trusted server-side admission policy, evaluated only for a new claim.
 * This is an estimate-based floor, not a provider-cost guarantee or authorization. */
export type CreditWorkAdmission = { minimumCredits: number; policy: string };
export const canAffordCreditStep = (
  budget: number,
  charged: number,
  minimumCredits: number,
) => {
  if (
    ![budget, charged, minimumCredits].every(Number.isSafeInteger) ||
    budget < 1 ||
    charged < 0 ||
    charged > budget ||
    minimumCredits < 1
  )
    throw new Error("Invalid credit step budget");
  return budget - charged >= minimumCredits;
};
export type CreditWorkReview = {
  actor: string;
  reason: string;
  evidence: string;
  charged: number;
  absorbed: number;
};
export type CreditWork = {
  resolution?: CreditWorkReview & { at: string };
  /** Opt-in metered authorization, separate from the initial reservation estimate. */
  metered?: { maxCredits: number };
  /** Already debited beyond the initial reservation; never settled twice. */
  overageCharged?: number;
  admission?: CreditWorkAdmission;
  funding?: CreditWorkFunding;
  deferred?: DeferredCreditBinding;
  checkpoint?: { revision: number; value: string };
  /** A settled segment may continue once; its charges remain immutable. */
  pause?: { reason: string; revision: number; continuationId?: string };
  previousWorkId?: string;
  uncertain?: boolean;
  request: string;
  budget: number;
  charged: number;
  absorbed: number;
  status: "running" | "completed" | "failed";
  result: string | null;
};
const namespace = (value: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(value))
    throw new Error("Invalid credit schema name");
  return value;
};
const id = (value: string) => {
  if (typeof value !== "string" || !value.trim() || value.length > 128)
    throw new Error("Invalid credit work ID");
};
const integer = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Invalid credit work amount");
};
export const creditWorkPostgresSchemaSql = (schema = "billing_credits") => {
  const n = namespace(schema);
  return `CREATE TABLE IF NOT EXISTS ${n}.work (
    account_id text NOT NULL REFERENCES ${n}.accounts(account_id), work_id text NOT NULL,
    state jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(account_id, work_id)
  );
  CREATE TABLE IF NOT EXISTS ${n}.work_usage (
    account_id text NOT NULL, work_id text NOT NULL, event_id text NOT NULL,
    credits bigint NOT NULL CHECK (credits >= 0), charged bigint NOT NULL CHECK (charged >= 0 AND charged <= credits), reference text NOT NULL,
    PRIMARY KEY(account_id, work_id, event_id), FOREIGN KEY(account_id, work_id) REFERENCES ${n}.work(account_id, work_id)
  );
 ALTER TABLE ${n}.work_usage ADD COLUMN IF NOT EXISTS charge_limit bigint CHECK(charge_limit>=0);
 CREATE UNIQUE INDEX IF NOT EXISTS credit_event_account ON ${n}.work_usage(account_id,event_id);`;
};
/** Durable execution claim + capped customer charge. A crash leaves work running
 * and its credits held: never automatically rerun an uncertain external effect.
 * Provider cost over the agreed budget is recorded as absorbed, not customer debt. */
export const createPostgresCreditWork = (
  client: CreditSqlClient,
  schema = "billing_credits",
) => {
  const n = namespace(schema);
  const watched = watchSqlClient(client, "work");
  const read = async (sql: CreditSql, accountId: string, workId: string) => {
    const { rows } = await sql.query(
      `SELECT state FROM ${n}.work WHERE account_id = $1 AND work_id = $2 AND EXISTS(SELECT 1 FROM ${n}.accounts WHERE account_id=$1 AND opening IS NOT NULL) FOR UPDATE`,
      [accountId, workId],
    );
    return rows[0]?.state as CreditWork | undefined;
  };
  const save = (
    sql: CreditSql,
    accountId: string,
    workId: string,
    state: CreditWork,
  ) =>
    sql.query(
      `UPDATE ${n}.work SET state = $3::text::jsonb, updated_at = now() WHERE account_id = $1 AND work_id = $2`,
      [accountId, workId, JSON.stringify(state)],
    );
  const ledger = (sql: CreditSql) =>
    createCreditAccountLedger(
      createPostgresCreditAccountStore(
        { ...sql, transaction: (run) => run(sql) },
        schema,
      ),
    );
  const bindingMatches = (work: CreditWork, binding: DeferredCreditBinding) => {
    id(binding.effectId);
    id(binding.authorizationId);
    if (
      work.deferred?.effectId !== binding.effectId ||
      work.deferred.authorizationId !== binding.authorizationId
    )
      throw new CreditError(
        "approval_mismatch",
        "Deferred credit authorization mismatch",
      );
  };
  const finish = (
    accountId: string,
    workId: string,
    result: string,
    failed: boolean,
    binding?: DeferredCreditBinding,
    review?: CreditWorkReview,
  ) => {
    if (typeof result !== "string" || typeof failed !== "boolean")
      throw Error("Invalid work outcome");
    if (review) {
      review = {
        actor: review.actor,
        reason: review.reason,
        evidence: review.evidence,
        charged: review.charged,
        absorbed: review.absorbed,
      };
      id(review.actor);
      id(review.reason);
      id(review.evidence);
      integer(review.charged);
      integer(review.absorbed);
    }
    if (binding) binding = { ...binding };
    id(accountId);
    id(workId);
    return watched.transaction(async (sql) => {
      await sql.query(
        `SELECT account_id FROM ${n}.accounts WHERE account_id = $1 FOR UPDATE`,
        [accountId],
      );
      const work = await read(sql, accountId, workId);
      if (!work) throw new Error("Credit work does not exist");
      if (binding) bindingMatches(work, binding);
      else if (work.deferred)
        throw new Error("Deferred work requires its bound worker outcome");
      if (work.status !== "running") {
        if (
          work.pause ||
          work.status !== (failed ? "failed" : "completed") ||
          work.result !== result ||
          (review &&
            (!work.resolution ||
              Object.entries(review).some(
                ([k, v]) => work.resolution![k as keyof CreditWorkReview] !== v,
              )))
        )
          throw Error("Conflicting work outcome");
        return work;
      }
      if (!!work.uncertain !== !!review)
        throw Error("Unknown work requires operator review");
      if (review) {
        const t = (
          await sql.query(
            `SELECT coalesce(sum(charged),0) AS charged,coalesce(sum(credits-charged),0) AS absorbed FROM ${n}.work_usage WHERE account_id=$1 AND work_id=$2`,
            [accountId, workId],
          )
        ).rows[0]!;
        if (
          review.charged !== work.charged ||
          review.absorbed !== work.absorbed ||
          Number(t.charged) !== review.charged ||
          Number(t.absorbed) !== review.absorbed
        )
          throw Error("Metered totals mismatch");
        work.resolution = { ...review, at: new Date().toISOString() };
      }
      await ledger(sql).execute(accountId, `work-settle:${workId}`, {
        kind: "settle",
        reservationId: `work:${workId}`,
        credits: work.charged - (work.overageCharged ?? 0),
      });
      work.status = failed ? "failed" : "completed";
      delete work.uncertain;
      work.result = result;
      await save(sql, accountId, workId, work);
      return work;
    });
  };
  const api = {
    /** Settle a known safe pause. Call only after the worker has durably
     * checkpointed all usage and confirmed no provider operation is in flight. */
    pauseDeferred: (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
      expectedRevision: number,
      reason: string,
    ) => {
      id(accountId);
      id(workId);
      id(reason);
      integer(expectedRevision);
      return watched.transaction(async (sql) => {
        await sql.query(
          `SELECT account_id FROM ${n}.accounts WHERE account_id=$1 FOR UPDATE`,
          [accountId],
        );
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        bindingMatches(work, binding);
        if (work.pause) {
          if (
            work.pause.revision !== expectedRevision ||
            work.pause.reason !== reason
          )
            throw new Error("Pause revision or reason mismatch");
          return work;
        }
        if (
          work.uncertain ||
          work.status !== "running" ||
          !work.checkpoint ||
          work.checkpoint.revision !== expectedRevision
        )
          throw new Error("Only current checkpointed work can pause");
        await ledger(sql).execute(accountId, `work-settle:${workId}`, {
          kind: "settle",
          reservationId: `work:${workId}`,
          credits: work.charged - (work.overageCharged ?? 0),
        });
        work.status = "completed";
        work.pause = { reason, revision: expectedRevision };
        await save(sql, accountId, workId, work);
        return work;
      });
    },
    /** Atomically claim one funded successor with copied progress, preserving
     * prior charges. Call within the same transaction as successor outbox enqueue.
     * Host validates immutable plan/ownership and authorizes the new budget. */
    continueDeferred: (
      accountId: string,
      previousWorkId: string,
      previousBinding: DeferredCreditBinding,
      expectedRevision: number,
      workId: string,
      binding: DeferredCreditBinding,
      budget: number,
      admit?: () => Promise<CreditWorkAdmission>,
    ): Promise<{ fresh: boolean; work: CreditWork }> => {
      id(accountId);
      id(previousWorkId);
      id(workId);
      integer(expectedRevision);
      id(binding.effectId);
      id(binding.authorizationId);
      integer(budget);
      if (
        !budget ||
        previousWorkId === workId ||
        previousBinding.effectId === binding.effectId ||
        binding.authorizationId !== previousBinding.authorizationId
      )
        throw new Error(
          "A continuation requires a new work and effect identity",
        );
      return watched.transaction(async (sql) => {
        await sql.query(
          `SELECT account_id FROM ${n}.accounts WHERE account_id=$1 FOR UPDATE`,
          [accountId],
        );
        const prior = await read(sql, accountId, previousWorkId);
        if (!prior) throw new Error("Credit work does not exist");
        bindingMatches(prior, previousBinding);
        if (
          prior.uncertain ||
          prior.status !== "completed" ||
          !prior.pause ||
          !prior.checkpoint ||
          prior.pause.revision !== expectedRevision ||
          prior.checkpoint.revision !== expectedRevision
        )
          throw new Error("Work is not at the requested resumable pause");
        if (prior.pause.continuationId && prior.pause.continuationId !== workId)
          throw new Error("Paused work already has a continuation");
        const tx = createPostgresCreditWork(
          { ...sql, transaction: (run) => run(sql) },
          schema,
        );
        const claim = await tx.begin(
          accountId,
          workId,
          prior.request,
          budget,
          admit,
          prior.funding,
        );
        if (!claim.fresh) {
          bindingMatches(claim.work, binding);
          if (claim.work.previousWorkId !== previousWorkId)
            throw new Error("Continuation input mismatch");
          return claim;
        }
        const work = {
          ...claim.work,
          deferred: { ...binding },
          previousWorkId,
          checkpoint: { ...prior.checkpoint },
        };
        prior.pause.continuationId = workId;
        await save(sql, accountId, previousWorkId, prior);
        await save(sql, accountId, workId, work);
        return { fresh: true, work };
      });
    },
    /** Bound durable progress only: the caller must already own the effect lease.
     * CAS prevents stale workers from overwriting a newer checkpoint. */
    checkpointDeferred: (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
      expectedRevision: number,
      value: string,
    ) => {
      id(accountId);
      id(workId);
      integer(expectedRevision);
      if (
        expectedRevision === Number.MAX_SAFE_INTEGER ||
        typeof value !== "string" ||
        value.length > 1_000_000
      )
        throw new Error("Invalid credit work checkpoint");
      return watched.transaction(async (sql) => {
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        bindingMatches(work, binding);
        if (work.status !== "running")
          throw new Error("Credit work already finished");
        if ((work.checkpoint?.revision ?? 0) !== expectedRevision)
          throw new Error("Credit work checkpoint revision mismatch");
        work.checkpoint = { revision: expectedRevision + 1, value };
        await save(sql, accountId, workId, work);
        return work.checkpoint;
      });
    },
    /** Call inside the same transaction as begin, authorization binding and outbox
     * enqueue. This transfers a reservation, never starts work or grants a lease. */
    handoff: (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
    ) => {
      id(accountId);
      id(workId);
      id(binding.effectId);
      id(binding.authorizationId);
      return watched.transaction(async (sql) => {
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        if (work.deferred) {
          bindingMatches(work, binding);
          return work;
        }
        if (work.status !== "running")
          throw new Error("Credit work already finished");
        work.deferred = {
          effectId: binding.effectId,
          authorizationId: binding.authorizationId,
        };
        await save(sql, accountId, workId, work);
        return work;
      });
    },
    /** Trusted worker reattaches accounting after its durable execution claim.
     * This is NOT execution authorization or permission to retry a provider. */
    resumeDeferred: (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
    ) => {
      id(accountId);
      id(workId);
      return watched.transaction(async (sql) => {
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        bindingMatches(work, binding);
        return work;
      });
    },
    /** Settle only a durable terminal result after all usage writes are drained.
     * Unknown outcomes keep credits reserved and require operator reconciliation. */
    resolveDeferred: async (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
      outcome: "succeeded" | "failed",
      result: string,
      review: CreditWorkReview,
    ) => {
      if (
        !binding ||
        !review ||
        (outcome !== "failed" && outcome !== "succeeded")
      )
        throw Error("Invalid work review");
      return finish(
        accountId,
        workId,
        result,
        outcome === "failed",
        binding,
        review,
      );
    },
    finishDeferred: async (
      accountId: string,
      workId: string,
      binding: DeferredCreditBinding,
      outcome: "succeeded" | "failed" | "unknown",
      result: string,
    ) => {
      if (
        outcome !== "succeeded" &&
        outcome !== "failed" &&
        outcome !== "unknown"
      )
        throw new Error("Invalid deferred outcome");
      if (!binding) throw Error("Missing deferred binding");
      if (outcome !== "unknown")
        return finish(accountId, workId, result, outcome === "failed", binding);
      id(accountId);
      id(workId);
      return watched.transaction(async (sql) => {
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        bindingMatches(work, binding);
        if (work.status !== "running") throw Error("Conflicting work outcome");
        if (!work.uncertain) recordUnresolved();
        work.uncertain = true;
        await save(sql, accountId, workId, work);
        return work;
      });
    },
    /** Work whose credits stay held until someone looks: its outcome is unknown,
     * or nothing touched it for `staleAfterMs` (default a day), as after a
     * crash. Counts only, for a health check or an operator's page. Reads every
     * running row; on a large table add an index on `updated_at` where
     * `state->>'status' = 'running'`. */
    unresolved: async (staleAfterMs = 86_400_000) => {
      integer(staleAfterMs);
      const { rows } = await watched.query(
        `SELECT count(*) FILTER (WHERE state->>'uncertain' = 'true') AS uncertain, count(*) FILTER (WHERE state->>'uncertain' IS DISTINCT FROM 'true' AND updated_at < now() - $1::double precision * interval '1 millisecond') AS stale FROM ${n}.work WHERE state->>'status' = 'running'`,
        [staleAfterMs],
      );
      return {
        stale: Number(rows[0]?.stale ?? 0),
        uncertain: Number(rows[0]?.uncertain ?? 0),
      };
    },
    get: (accountId: string, workId: string) => {
      id(accountId);
      id(workId);
      return watched.transaction(
        async (sql) => (await read(sql, accountId, workId)) ?? null,
      );
    },
    begin: (
      accountId: string,
      workId: string,
      request: string,
      budget: number,
      admit?: () => Promise<CreditWorkAdmission>,
      funding?: CreditWorkFunding,
      metered?: { maxCredits: number },
    ) => {
      id(accountId);
      id(workId);
      if (funding) funding = { ...funding };
      if (metered) metered = { ...metered };
      if (funding) {
        if (
          funding.kind !== "promotional" ||
          funding.beneficiaryId !== accountId
        )
          throw new CreditError(
            "approval_mismatch",
            "Promotional beneficiary mismatch",
          );
        id(funding.actorId);
      }
      if (metered) {
        integer(metered.maxCredits);
        if (metered.maxCredits < budget || funding)
          throw new Error(
            "Metered settlement requires member funding and a cap at least as large as the estimate",
          );
      }
      integer(budget);
      if (
        !budget ||
        typeof request !== "string" ||
        !request.trim() ||
        request.length > 256
      )
        throw new Error("Invalid credit work request");
      return watched.transaction(async (sql) => {
        // One account lock serializes competing claims, including absent work rows.
        await sql.query(
          `SELECT account_id FROM ${n}.accounts WHERE account_id = $1 FOR UPDATE`,
          [accountId],
        );
        const existing = await read(sql, accountId, workId);
        if (existing) {
          if (
            existing.request !== request ||
            existing.budget !== budget ||
            existing.metered?.maxCredits !== metered?.maxCredits ||
            existing.funding?.actorId !== funding?.actorId ||
            existing.funding?.beneficiaryId !== funding?.beneficiaryId ||
            existing.funding?.kind !== funding?.kind
          )
            throw new Error("Credit work ID reused with different input");
          return { fresh: false, work: existing };
        }
        const admission = admit ? await admit() : undefined;
        if (admit && !admission) throw Error("Missing admission policy");
        if (admission) {
          if (
            typeof admission.policy !== "string" ||
            !admission.policy ||
            admission.policy.length > 256
          )
            throw new Error("Invalid credit admission policy");
          if (!canAffordCreditStep(budget, 0, admission.minimumCredits))
            throw new Error(
              `This work requires at least ${admission.minimumCredits} service credits. No credits reserved; additional available credits are required.`,
            );
        }
        await ledger(sql).execute(accountId, `work-reserve:${workId}`, {
          ...(funding
            ? { kind: "reserve_promotional" as const, actorId: funding.actorId }
            : { kind: "reserve" as const }),
          reservationId: `work:${workId}`,
          credits: budget,
        });
        const work: CreditWork = {
          ...(admission
            ? {
                admission: {
                  minimumCredits: admission.minimumCredits,
                  policy: admission.policy,
                },
              }
            : {}),
          ...(funding ? { funding: { ...funding } } : {}),
          ...(metered ? { metered: { maxCredits: metered.maxCredits } } : {}),
          request,
          budget,
          charged: 0,
          absorbed: 0,
          status: "running",
          result: null,
        };
        await sql.query(
          `INSERT INTO ${n}.work (account_id, work_id, state) VALUES ($1, $2, $3::text::jsonb)`,
          [accountId, workId, JSON.stringify(work)],
        );
        return { fresh: true, work };
      });
    },
    record: (
      accountId: string,
      workId: string,
      eventId: string,
      credits: number,
      reference: string,
      chargeLimit = credits,
    ) => {
      id(accountId);
      id(workId);
      id(eventId);
      integer(credits);
      id(reference);
      integer(chargeLimit);
      return watched.transaction(async (sql) => {
        // Same account-before-work lock order as admission and settlement.
        await sql.query(
          `SELECT account_id FROM ${n}.accounts WHERE account_id = $1 FOR UPDATE`,
          [accountId],
        );
        const work = await read(sql, accountId, workId);
        if (!work) throw new Error("Credit work does not exist");
        const { rows } = await sql.query(
          `SELECT work_id, charge_limit, credits, charged, reference FROM ${n}.work_usage WHERE account_id = $1 AND event_id = $2`,
          [accountId, eventId],
        );
        const previous = rows[0];
        if (previous) {
          if (
            previous.work_id !== workId ||
            previous.charge_limit == null ||
            Number(previous.charge_limit) !== chargeLimit ||
            Number(previous.credits) !== credits ||
            previous.reference !== reference
          )
            throw new Error("Credit work event reused with different input");
          return { charged: Number(previous.charged), fresh: false };
        }
        if (work.status !== "running")
          throw new Error("Credit work already finished");
        const reserved = Math.min(
          credits,
          chargeLimit,
          Math.max(0, work.budget - work.charged),
        );
        let extra = 0;
        if (work.metered && !work.funding) {
          const account = await ledger(sql).balance(accountId);
          if (!account) throw new Error("Credit account does not exist");
          extra = Math.min(
            credits - reserved,
            Math.max(0, chargeLimit - reserved),
            Math.max(0, work.metered.maxCredits - work.charged - reserved),
            availableCredits(account),
          );
          if (extra > 0) {
            await ledger(sql).execute(
              accountId,
              `work-overage:${createHash("sha256")
                .update(JSON.stringify([workId, eventId]))
                .digest("hex")}`,
              {
                kind: "debit",
                credits: extra,
                reference,
              },
            );
            work.overageCharged = (work.overageCharged ?? 0) + extra;
          }
        }
        const charged = reserved + extra;
        work.charged += charged;
        work.absorbed += credits - charged;
        integer(work.charged);
        integer(work.absorbed);
        await sql.query(
          `INSERT INTO ${n}.work_usage (account_id, work_id, event_id, credits, charged, reference,charge_limit) VALUES ($1, $2, $3, $4, $5, $6,$7)`,
          [
            accountId,
            workId,
            eventId,
            credits,
            charged,
            reference,
            chargeLimit,
          ],
        );
        await save(sql, accountId, workId, work);
        // Above the caller's own limit is a discount; the rest is cost the
        // customer's budget didn't cover.
        recordBillingAmounts("absorbed", "credits", {
          failed: Math.max(0, Math.min(credits, chargeLimit) - charged),
          ok: charged,
        });
        return { charged, fresh: true };
      });
    },
    finish: (
      accountId: string,
      workId: string,
      result: string,
      failed = false,
    ) => finish(accountId, workId, result, failed),
  };
  return api;
};
