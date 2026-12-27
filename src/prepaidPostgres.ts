import { isDeepStrictEqual as same } from "node:util";
import {
  replayCreditCommand,
  validateCreditAccount,
  type CreditAccount,
  type CreditAccountStore,
  type CreditReceipt,
  type CreditReservation,
} from "./prepaid";
import { markWatched, recordBillingProblem, watchSqlClient } from "./healthLog";
export type CreditSql = {
  query: (
    query: string,
    parameters: readonly unknown[],
  ) => Promise<{ rows: Record<string, unknown>[] }>;
};
export type CreditSqlClient = CreditSql & {
  transaction: <T>(run: (sql: CreditSql) => Promise<T>) => Promise<T>;
};
const namespace = (value: string) => {
  if (!/^[a-z][a-z0-9_]*$/.test(value))
    throw new Error("Invalid credit schema name");
  return value;
};
export const creditAccountPostgresSchemaSql = (schema = "billing_credits") => {
  const n = namespace(schema);
  return `CREATE SCHEMA IF NOT EXISTS ${n};
CREATE TABLE IF NOT EXISTS ${n}.accounts (
  account_id text PRIMARY KEY, state jsonb NOT NULL, initial_state jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS ${n}.operations (
  account_id text NOT NULL REFERENCES ${n}.accounts(account_id), operation_id text NOT NULL,
  receipt jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (account_id, operation_id)
);
CREATE TABLE IF NOT EXISTS ${n}.reservations (
  account_id text NOT NULL REFERENCES ${n}.accounts(account_id), reservation_id text NOT NULL,
  state jsonb NOT NULL, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (account_id, reservation_id)
);
ALTER TABLE ${n}.accounts ADD COLUMN IF NOT EXISTS opening jsonb;
ALTER TABLE ${n}.accounts ADD COLUMN IF NOT EXISTS revision bigint NOT NULL DEFAULT 0;
ALTER TABLE ${n}.operations ADD COLUMN IF NOT EXISTS revision bigint;
ALTER TABLE ${n}.operations ADD COLUMN IF NOT EXISTS observed_ms bigint;
CREATE UNIQUE INDEX IF NOT EXISTS credit_revision ON ${n}.operations(account_id,revision);`;
};
export const createPostgresCreditAccountStore = (
  client: CreditSqlClient,
  schema = "billing_credits",
): CreditAccountStore => {
  const n = namespace(schema);
  const watched = watchSqlClient(client, "credits");
  const read = async (sql: CreditSql, accountId: string, lock = false) => {
    const { rows } = await sql.query(
      `SELECT state FROM ${n}.accounts WHERE account_id = $1${lock ? " FOR UPDATE" : ""}`,
      [accountId],
    );
    if (!rows[0]) return null;
    const state = rows[0].state as CreditAccount;
    try {
      validateCreditAccount(state);
    } catch (error) {
      recordBillingProblem("records", "accounts", "conflict");
      throw error;
    }
    return state;
  };
  return markWatched<CreditAccountStore>({
    initialize: async (accountId, seed) => {
      validateCreditAccount(seed);
      if (seed.reserved)
        throw Error("Initialize without outstanding reservations");
      await watched.query(
        `INSERT INTO ${n}.accounts (account_id, state, initial_state,opening) VALUES ($1, $2::text::jsonb, $2::text::jsonb,jsonb_build_object('account',$2::text::jsonb,'reservations','[]'::jsonb)) ON CONFLICT DO NOTHING`,
        [accountId, JSON.stringify(seed)],
      );
    },
    read: (accountId) => read(watched, accountId),
    transaction: (accountId, run) =>
      watched.transaction(async (sql) => {
        const account = await read(sql, accountId, true);
        if (!account) throw new Error("Credit account is not initialized");
        return run({
          account,
          receipt: async (operationId) => {
            const { rows } = await sql.query(
              `SELECT receipt FROM ${n}.operations WHERE account_id = $1 AND operation_id = $2`,
              [accountId, operationId],
            );
            return (rows[0]?.receipt as CreditReceipt | undefined) ?? null;
          },
          reservation: async (id) => {
            const { rows } = await sql.query(
              `SELECT state FROM ${n}.reservations WHERE account_id = $1 AND reservation_id = $2`,
              [accountId, id],
            );
            return (rows[0]?.state as CreditReservation | undefined) ?? null;
          },
          save: async (operationId, receipt, at) => {
            if (!Number.isSafeInteger(at))
              throw Error("Missing operation time");
            const revision = (
              await sql.query(
                `UPDATE ${n}.accounts SET state = $2::text::jsonb, revision=revision+1,updated_at = now() WHERE account_id = $1 AND opening IS NOT NULL RETURNING revision`,
                [accountId, JSON.stringify(receipt.account)],
              )
            ).rows[0]?.revision;
            if (!revision)
              throw Error("Review credit opening snapshot before writing");
            if (receipt.reservation)
              await sql.query(
                `INSERT INTO ${n}.reservations (account_id, reservation_id, state) VALUES ($1, $2, $3::text::jsonb) ON CONFLICT (account_id, reservation_id) DO UPDATE SET state = EXCLUDED.state, updated_at = now()`,
                [
                  accountId,
                  receipt.reservation.id,
                  JSON.stringify(receipt.reservation),
                ],
              );
            await sql.query(
              `INSERT INTO ${n}.operations (account_id, operation_id, receipt,revision,observed_ms) VALUES ($1, $2, $3::text::jsonb,$4,$5)`,
              [
                accountId,
                operationId,
                JSON.stringify(receipt),
                String(revision),
                at!,
              ],
            );
          },
        });
      }),
  });
};
/** Credits still set aside by work that ended without settling or releasing
 * them, because its server stopped. Choose an age no live work reaches, check
 * nothing unsettled remains, then release each through your usual command path.
 * This only reads. */
export const findAbandonedReservations = async (
  client: CreditSql,
  options: { olderThanMs: number; limit?: number },
  schema = "billing_credits",
) => {
  const n = namespace(schema);
  const { olderThanMs, limit = 100 } = options;
  for (const value of [olderThanMs, limit])
    if (!Number.isSafeInteger(value) || value <= 0)
      throw new Error("Invalid reservation search");
  const { rows } = await client.query(
    `SELECT r.account_id,r.state FROM ${n}.accounts a JOIN ${n}.reservations r ON r.account_id=a.account_id WHERE (a.state->>'reserved')::bigint>0 AND r.state->>'status'='reserved' AND r.updated_at<now()-$1::bigint*interval '1 millisecond' ORDER BY r.updated_at LIMIT $2::bigint`,
    [String(olderThanMs), String(limit)],
  );
  return rows.map((row) => ({
    accountId: String(row.account_id),
    reservation: row.state as CreditReservation,
  }));
};
export type CreditOpening = {
  account: CreditAccount;
  reservations: CreditReservation[];
};
export function createCreditReconciliation(
  client: CreditSqlClient,
  schema = "billing_credits",
) {
  const n = namespace(schema);
  const locked = <T>(
    accountId: string,
    run: (
      sql: CreditSql,
      row: Record<string, unknown>,
      current: CreditOpening,
    ) => Promise<T>,
  ) =>
    client.transaction(async (sql) => {
      const row = (
        await sql.query(
          `SELECT state,opening,revision FROM ${n}.accounts WHERE account_id=$1 FOR UPDATE`,
          [accountId],
        )
      ).rows[0];
      if (!row) throw Error("Missing credit account");
      const reservations = (
        await sql.query(
          `SELECT reservation_id,state FROM ${n}.reservations WHERE account_id=$1 ORDER BY reservation_id`,
          [accountId],
        )
      ).rows.map((r) => {
        const state = r.state as CreditReservation;
        if (state.id !== r.reservation_id)
          throw Error("Reservation identity mismatch");
        return state;
      });
      return run(sql, row, {
        account: row.state as CreditAccount,
        reservations,
      });
    });
  return {
    async reviewOpening(
      accountId: string,
      expected: CreditOpening,
      review: { actor: string; reason: string; evidence: string },
    ) {
      const { actor, reason, evidence } = review;
      if (
        ![actor, reason, evidence].every(
          (v) => typeof v === "string" && v.trim(),
        )
      )
        throw Error("Missing opening review");
      const snapshot = structuredClone(expected);
      return locked(accountId, async (sql, row, current) => {
        if (
          row.opening ||
          Number(row.revision) !== 0 ||
          !same(snapshot, current)
        )
          throw Error("Opening snapshot mismatch or already reviewed");
        validateCreditAccount(current.account);
        let total = 0;
        for (const r of current.reservations) {
          if (!["reserved", "released", "settled"].includes(r.status))
            throw Error("Invalid opening reservation");
          if (r.status !== "reserved") continue;
          for (const x of [
            r.allocation.purchased,
            r.allocation.period,
            r.allocation.promotional,
          ]) {
            if (!Number.isSafeInteger(x) || x < 0)
              throw Error("Invalid opening allocation");
            total += x;
          }
        }
        if (total !== current.account.reserved)
          throw Error("Opening holds mismatch");
        await sql.query(
          `UPDATE ${n}.accounts SET opening=$2::text::jsonb WHERE account_id=$1`,
          [
            accountId,
            JSON.stringify({
              ...current,
              review: { actor, reason, evidence, at: new Date().toISOString() },
            }),
          ],
        );
      });
    },
    reconcile: (accountId: string) =>
      locked(accountId, async (sql, row, current) => {
        if (!row.opening)
          return { status: "opening-required" as const, checked: 0 };
        const opening = row.opening as CreditOpening;
        let account = opening.account,
          checked = 0;
        const holds = new Map(opening.reservations.map((r) => [r.id, r]));
        const drift = (reason: string) => ({
          status: "drift" as const,
          checked,
          reason,
        });
        for (;;) {
          const page = (
            await sql.query(
              `SELECT revision,observed_ms,receipt FROM ${n}.operations WHERE account_id=$1 AND revision>$2 ORDER BY revision LIMIT 256`,
              [accountId, checked],
            )
          ).rows;
          for (const item of page) {
            if (
              Number(item.revision) !== checked + 1 ||
              item.observed_ms == null
            )
              return drift("sequence");
            const receipt = item.receipt as CreditReceipt;
            try {
              const replay = await replayCreditCommand(
                { account, reservation: async (id) => holds.get(id) ?? null },
                receipt.command,
                Number(item.observed_ms),
              );
              if (!same(receipt, replay)) return drift("receipt");
              account = replay.account;
              if (replay.reservation)
                holds.set(replay.reservation.id, replay.reservation);
            } catch {
              return drift("transition");
            }
            checked++;
          }
          if (page.length < 256) break;
        }
        if (checked !== Number(row.revision)) return drift("sequence");
        if (!same(account, current.account)) return drift("balance");
        if (
          holds.size !== current.reservations.length ||
          current.reservations.some((r) => !same(holds.get(r.id), r))
        )
          return drift("reservations");
        return { status: "matched" as const, checked };
      }),
  };
}
