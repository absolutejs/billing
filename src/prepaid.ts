import {
  billingFailureKind,
  isStorageError,
  isWatched,
  recordBillingProblem,
  recordBillingSuccess,
  recordCreditDecision,
  watchTransaction,
} from "./healthLog";

export class CreditError extends Error {
  readonly name = "CreditError";
  constructor(
    public readonly code:
      | "insufficient_credits"
      | "approval_mismatch"
      | "budget_exceeded",
    message: string,
    public readonly details?: { required?: number; available?: number },
  ) {
    super(message);
  }
}

/** Service-credit accounting. Host authorization and payment verification happen
 * before these commands. Every command and its receipt commit in one transaction. */
export type CreditAccount = {
  periodId: string;
  periodEnd: string | null;
  periodAllowance: number;
  periodRemaining: number;
  subscription?: { id: string; revision: number; revoked: boolean };
  purchasedRemaining: number;
  promotionalRemaining: number;
  debt: number;
  reserved: number;
  consumed: number;
};
export type CreditAllocation = {
  period: number;
  purchased: number;
  promotional: number;
};
export type CreditReservation = {
  id: string;
  periodId: string;
  allocation: CreditAllocation;
  status: "reserved" | "settled" | "released";
  charged: number | null;
  /** Run-only promotional authorization; unused capacity is never refunded. */
  promotionalSponsor?: string;
};
export type SubscriptionAllowance = {
  kind: "subscription";
  membershipId: string;
  revision: number;
  periodId: string;
  periodEnd: string;
  allowance: number;
  increasedFrom?: number;
  revoked: boolean;
};
export type CreditCommand =
  | SubscriptionAllowance
  | { kind: "grant"; bucket: "purchased" | "promotional"; credits: number }
  | { kind: "reverse"; bucket: "purchased" | "promotional"; credits: number }
  | {
      kind: "period";
      periodId: string;
      periodEnd: string | null;
      allowance: number;
    }
  | { kind: "reserve"; reservationId: string; credits: number }
  | {
      kind: "reserve_promotional";
      reservationId: string;
      credits: number;
      actorId: string;
    }
  | { kind: "settle"; reservationId: string; credits: number }
  | { kind: "release"; reservationId: string }
  | { kind: "debit"; credits: number; allowDebt?: boolean; reference?: string };
export type CreditReceipt = {
  command: CreditCommand;
  account: CreditAccount;
  reservation?: CreditReservation;
};
export type CreditTransaction = {
  account: CreditAccount;
  receipt: (operationId: string) => Promise<CreditReceipt | null>;
  reservation: (id: string) => Promise<CreditReservation | null>;
  save: (
    operationId: string,
    receipt: CreditReceipt,
    observedAt?: number,
  ) => Promise<void>;
};
export type CreditAccountStore = {
  /** Persist seed once. Never overwrite an existing account. */
  initialize: (accountId: string, seed: CreditAccount) => Promise<void>;
  read: (accountId: string) => Promise<CreditAccount | null>;
  /** Lock one account, serialize its commands across processes, and roll back
   * account, reservation and receipt together if the callback fails. */
  transaction: <T>(
    accountId: string,
    run: (tx: CreditTransaction) => Promise<T>,
  ) => Promise<T>;
};
const integer = (value: number) => {
  if (!Number.isSafeInteger(value) || value < 0)
    throw new Error("Credits must be nonnegative safe integers");
  return value;
};
const periodIdentity = (value: string) => {
  if (
    !Number.isFinite(Date.parse(value)) ||
    new Date(value).toISOString() !== value
  )
    throw new Error("Credit period ID must be an ISO UTC start timestamp");
  return value;
};
const identity = (value: string) => {
  if (typeof value !== "string" || !value.trim() || value.length > 256)
    throw new Error("Credit identity is invalid");
  return value;
};
export const validateCreditAccount = (account: CreditAccount) => {
  periodIdentity(account.periodId);
  if (account.subscription !== undefined) {
    if (
      !account.subscription ||
      !account.periodEnd ||
      typeof account.subscription.revoked !== "boolean" ||
      !integer(account.subscription.revision)
    )
      throw Error("Invalid subscription state");
    identity(account.subscription.id);
  }
  if (
    account.periodEnd !== null &&
    periodIdentity(account.periodEnd) <= account.periodId
  )
    throw new Error("Credit period end must follow its start");
  for (const key of [
    "periodAllowance",
    "periodRemaining",
    "purchasedRemaining",
    "promotionalRemaining",
    "debt",
    "reserved",
    "consumed",
  ] as const)
    integer(account[key]);
  integer(
    account.periodRemaining +
      account.purchasedRemaining +
      account.promotionalRemaining,
  );
  if (account.periodRemaining > account.periodAllowance)
    throw new Error("Period balance exceeds its allowance");
};
function expire(account: CreditAccount, at = Date.now()) {
  if (
    account.subscription &&
    (account.subscription.revoked ||
      !account.periodEnd ||
      at >= Date.parse(account.periodEnd))
  )
    account.periodRemaining = 0;
  return account;
}
export const availableCredits = (account: CreditAccount) =>
  availableAt(account, Date.now());
const availableAt = (account: CreditAccount, at: number) =>
  Math.max(
    0,
    expire({ ...account }, at).periodRemaining +
      account.purchasedRemaining +
      account.promotionalRemaining -
      account.debt,
  );

/** Preserve the currently observable legacy balance without inventing purchase
 * provenance. Historical mixed bonus grants remain promotional carryover. */
export const migrateLegacyCreditAccount = (input: {
  periodId: string;
  periodEnd?: string | null;
  periodAllowance: number;
  bonusCredits: number;
  consumed: number;
}): CreditAccount => {
  integer(input.periodAllowance);
  integer(input.consumed);
  if (!Number.isSafeInteger(input.bonusCredits))
    throw new Error("Invalid legacy bonus credits");
  const account: CreditAccount = {
    periodId: input.periodId,
    periodEnd: input.periodEnd ?? null,
    periodAllowance: input.periodAllowance,
    periodRemaining: Math.max(0, input.periodAllowance - input.consumed),
    purchasedRemaining: 0,
    promotionalRemaining: Math.max(
      0,
      input.bonusCredits - Math.max(0, input.consumed - input.periodAllowance),
    ),
    debt:
      Math.max(0, -input.bonusCredits) +
      Math.max(
        0,
        input.consumed -
          input.periodAllowance -
          Math.max(0, input.bonusCredits),
      ),
    reserved: 0,
    consumed: input.consumed,
  };
  validateCreditAccount(account);
  return account;
};
const allocationTotal = (value: CreditAllocation) =>
  value.period + value.promotional + value.purchased;
const take = (account: CreditAccount, credits: number): CreditAllocation => {
  // A reversal liability consumes existing available credits exactly once.
  let owed = account.debt;
  for (const key of [
    "periodRemaining",
    "promotionalRemaining",
    "purchasedRemaining",
  ] as const) {
    const covered = Math.min(account[key], owed);
    account[key] -= covered;
    owed -= covered;
  }
  account.debt = owed;
  const period = Math.min(account.periodRemaining, credits);
  const promotional = Math.min(account.promotionalRemaining, credits - period);
  const purchased = Math.min(
    account.purchasedRemaining,
    credits - period - promotional,
  );
  account.periodRemaining -= period;
  account.promotionalRemaining -= promotional;
  account.purchasedRemaining -= purchased;
  return { period, promotional, purchased };
};
const grant = (
  account: CreditAccount,
  key: "periodRemaining" | "purchasedRemaining" | "promotionalRemaining",
  credits: number,
) => {
  const covered = Math.min(account.debt, credits);
  account.debt -= covered;
  account[key] = integer(account[key] + credits - covered);
};
const normalize = (command: CreditCommand): CreditCommand => {
  switch (command.kind) {
    case "grant":
    case "reverse":
      if (command.bucket !== "purchased" && command.bucket !== "promotional")
        throw new Error("Invalid credit bucket");
      return {
        kind: command.kind,
        bucket: command.bucket,
        credits: integer(command.credits),
      };
    case "subscription":
      if (
        typeof command.revoked !== "boolean" ||
        !integer(command.revision) ||
        periodIdentity(command.periodEnd) <= periodIdentity(command.periodId)
      )
        throw Error("Invalid subscription allowance");
      return {
        kind: command.kind,
        membershipId: identity(command.membershipId),
        revision: command.revision,
        periodId: command.periodId,
        periodEnd: command.periodEnd,
        allowance: integer(command.allowance),
        ...(command.increasedFrom === undefined
          ? {}
          : { increasedFrom: integer(command.increasedFrom) }),
        revoked: command.revoked,
      };
    case "period":
      return {
        kind: command.kind,
        periodId: periodIdentity(command.periodId),
        periodEnd:
          command.periodEnd === null ? null : periodIdentity(command.periodEnd),
        allowance: integer(command.allowance),
      };
    case "reserve_promotional":
      return {
        kind: command.kind,
        reservationId: identity(command.reservationId),
        credits: integer(command.credits),
        actorId: identity(command.actorId),
      };
    case "reserve":
    case "settle":
      return {
        kind: command.kind,
        reservationId: identity(command.reservationId),
        credits: integer(command.credits),
      };
    case "release":
      return {
        kind: command.kind,
        reservationId: identity(command.reservationId),
      };
    case "debit":
      return {
        kind: command.kind,
        credits: integer(command.credits),
        allowDebt: command.allowDebt === true,
        ...(command.reference === undefined
          ? {}
          : { reference: identity(command.reference) }),
      };
    default:
      throw new Error("Invalid credit command");
  }
};
// Both replay and inspection compare canonical commands rather than raw JSON key order.
const matchesCommand = (receipt: CreditReceipt, command: CreditCommand) =>
  JSON.stringify(normalize(receipt.command)) === JSON.stringify(command);

/** Read one persisted operation without executing a command or returning balances. */
export async function inspectCreditReceipt(
  store: CreditAccountStore,
  accountId: string,
  operationId: string,
  expected: CreditCommand,
) {
  const observedAt = Date.now();
  const report = (
    outcome: "matched" | "missing" | "conflict" | "invalid" | "unavailable",
  ) =>
    ({
      package: "@absolutejs/billing",
      contract: 1,
      kind: "credit-receipt",
      observedAt,
      outcome,
    }) as const;
  let command: CreditCommand;
  try {
    identity(accountId);
    identity(operationId);
    command = normalize(expected);
  } catch {
    return report("invalid");
  }
  try {
    return await store.transaction(accountId, async (tx) => {
      const receipt = await tx.receipt(operationId);
      if (!receipt) return report("missing");
      try {
        validateCreditAccount(tx.account);
        validateCreditAccount(receipt.account);
        return report(
          matchesCommand(receipt, command) ? "matched" : "conflict",
        );
      } catch {
        return report("invalid");
      }
    });
  } catch {
    return report("unavailable");
  }
}

/* Out of order is how payment providers deliver: the newer update already won. */
class StaleSubscriptionError extends Error {}

/** Any store's failures reach the health checks; the PostgreSQL one's do so by
 *  itself. */
const watchStore = (store: CreditAccountStore): CreditAccountStore => {
  if (isWatched(store)) return store;

  return {
    initialize: (accountId, seed) =>
      watchTransaction("credits", () => store.initialize(accountId, seed)),
    read: (accountId) =>
      watchTransaction("credits", () => store.read(accountId)),
    transaction: (accountId, run) =>
      watchTransaction("credits", ({ observe, rules }) =>
        store.transaction(accountId, (tx) =>
          rules(() =>
            run({
              account: tx.account,
              receipt: (id) => observe(() => tx.receipt(id)),
              reservation: (id) => observe(() => tx.reservation(id)),
              save: (id, receipt, at) =>
                observe(() => tx.save(id, receipt, at)),
            }),
          ),
        ),
      ),
  };
};
const GRANTS = new Set(["grant", "period", "reverse", "subscription"]);
const SPENDS = new Set(["debit", "reserve"]);
/** Tell the health checks how one command went. */
const recordCommand = (
  accountId: string,
  kind: CreditCommand["kind"],
  failure?: { error: unknown },
) => {
  const error = failure?.error;
  const refused =
    error instanceof CreditError && error.code === "insufficient_credits";
  if (SPENDS.has(kind) && (!failure || refused))
    recordCreditDecision(accountId, refused);
  const series = GRANTS.has(kind) ? "grants" : "charges";
  if (!failure) return recordBillingSuccess(series, kind);
  if (error instanceof CreditError || error instanceof StaleSubscriptionError)
    return;
  const meaning = isStorageError(error)
    ? billingFailureKind(error)
    : "conflict";
  if (meaning) recordBillingProblem(series, kind, meaning);
};

export const createCreditAccountLedger = (store: CreditAccountStore) => {
  const watched = watchStore(store);
  const execute = async (
    accountId: string,
    operationId: string,
    input: CreditCommand,
  ): Promise<CreditReceipt> => {
    identity(accountId);
    identity(operationId);
    const command = normalize(input);
    return watched.transaction(accountId, async (tx) => {
      const previous = await tx.receipt(operationId);
      if (previous) {
        if (!matchesCommand(previous, command))
          throw new Error("Credit operation ID reused with different input");
        return previous;
      }
      const at = Date.now();
      const receipt = await replayCreditCommand(tx, command, at);
      await tx.save(operationId, receipt, at);
      return receipt;
    });
  };
  return {
    initialize: async (accountId: string, seed: CreditAccount) => {
      identity(accountId);
      validateCreditAccount(seed);
      await watched.initialize(accountId, seed);
    },
    receipt: (accountId: string, operationId: string) =>
      watched.transaction(identity(accountId), (tx) =>
        tx.receipt(identity(operationId)),
      ),
    balance: async (accountId: string) => {
      const account = await watched.read(identity(accountId));
      return account && expire({ ...account });
    },
    execute: async (
      accountId: string,
      operationId: string,
      input: CreditCommand,
    ) => {
      try {
        const receipt = await execute(accountId, operationId, input);
        recordCommand(accountId, input.kind);
        return receipt;
      } catch (error) {
        recordCommand(accountId, input.kind, { error });
        throw error;
      }
    },
  };
};

/** Portal access and funded MCP access are independent. Period-only free
 * allowances do not silently unlock prepaid work; carryover grants may. */
export const creditEntitlements = (input: {
  subscribed: boolean;
  prepaidEnabled: boolean;
  account: CreditAccount | null;
}) => {
  const funded =
    input.prepaidEnabled &&
    input.account !== null &&
    input.account.purchasedRemaining + input.account.promotionalRemaining > 0 &&
    availableCredits(input.account) > 0;
  return {
    portal: input.subscribed,
    mcp: input.subscribed
      ? ("member" as const)
      : funded
        ? ("prepaid" as const)
        : ("free" as const),
  };
};

/** Recompute one historical transition without writing to storage. */
export async function replayCreditCommand(
  tx: Pick<CreditTransaction, "account" | "reservation">,
  input: CreditCommand,
  at: number,
): Promise<CreditReceipt> {
  integer(at);
  const command = normalize(input);
  const account = expire({ ...tx.account }, at);
  validateCreditAccount(account);
  let reservation: CreditReservation | undefined;
  switch (command.kind) {
    case "grant":
      grant(
        account,
        command.bucket === "purchased"
          ? "purchasedRemaining"
          : "promotionalRemaining",
        command.credits,
      );
      break;
    case "reverse": {
      const key =
        command.bucket === "purchased"
          ? "purchasedRemaining"
          : "promotionalRemaining";
      const covered = Math.min(account[key], command.credits);
      account[key] -= covered;
      account.debt += command.credits - covered;
      break;
    }
    case "subscription": {
      const prior = account.subscription;
      if (
        (prior &&
          (prior.id !== command.membershipId ||
            prior.revision >= command.revision)) ||
        command.periodId < account.periodId ||
        Date.parse(command.periodId) > at
      )
        throw prior &&
          prior.id === command.membershipId &&
          prior.revision >= command.revision
          ? new StaleSubscriptionError("Stale or mismatched subscription")
          : Error("Stale or mismatched subscription");
      if (prior && command.periodId === account.periodId) {
        if (
          (account.periodAllowance !== command.allowance &&
            (command.increasedFrom !== account.periodAllowance ||
              command.allowance < account.periodAllowance)) ||
          account.periodEnd !== command.periodEnd ||
          (prior.revoked && !command.revoked)
        )
          throw Error("Subscription period conflict");
        const increase = command.allowance - account.periodAllowance;
        account.periodAllowance = command.allowance;
        if (increase && !command.revoked && Date.parse(command.periodEnd) > at)
          grant(account, "periodRemaining", increase);
      } else {
        if (
          command.increasedFrom !== undefined &&
          command.increasedFrom !== 0 &&
          !command.revoked &&
          Date.parse(command.periodEnd) > at
        )
          throw Error("Missing previous subscription allowance");
        if (!prior && (account.periodAllowance || account.reserved))
          throw Error("Migrate existing allowance first");
        if (
          prior &&
          !prior.revoked &&
          account.periodEnd &&
          command.periodId < account.periodEnd
        )
          throw Error("Overlapping subscription");
        account.periodId = command.periodId;
        account.periodEnd = command.periodEnd;
        account.periodAllowance = command.allowance;
        account.periodRemaining = 0;
        account.consumed = 0;
        if (!command.revoked && Date.parse(command.periodEnd) > at)
          grant(account, "periodRemaining", command.allowance);
      }
      account.subscription = {
        id: command.membershipId,
        revision: command.revision,
        revoked: command.revoked,
      };
      break;
    }
    case "period":
      if (account.subscription) throw Error("Use subscription allowance");
      if (command.periodId < account.periodId)
        throw new Error("Credit period cannot move backwards");
      if (command.periodId === account.periodId) {
        // Upgrades add only the increase. Downgrades take effect next period.
        const increase = Math.max(
          0,
          command.allowance - account.periodAllowance,
        );
        if (account.periodEnd === null) account.periodEnd = command.periodEnd;
        account.periodAllowance += increase;
        grant(account, "periodRemaining", increase);
      } else {
        account.periodId = command.periodId;
        account.periodEnd = command.periodEnd;
        account.periodAllowance = command.allowance;
        account.periodRemaining = 0;
        account.consumed = 0;
        grant(account, "periodRemaining", command.allowance);
      }
      break;
    case "debit": {
      if (!command.allowDebt && availableAt(account, at) < command.credits)
        throw new CreditError("insufficient_credits", "Insufficient credits", {
          required: command.credits,
          available: availableAt(account, at),
        });
      const used = allocationTotal(take(account, command.credits));
      account.debt += command.credits - used;
      account.consumed += command.credits;
      break;
    }
    case "reserve_promotional":
      if (command.credits === 0)
        throw new Error("Reservation must be positive");
      if (await tx.reservation(command.reservationId))
        throw new Error("Credit reservation already exists");
      reservation = {
        id: command.reservationId,
        periodId: account.periodId,
        allocation: {
          period: 0,
          purchased: 0,
          promotional: command.credits,
        },
        promotionalSponsor: command.actorId,
        status: "reserved",
        charged: null,
      };
      account.reserved += command.credits;
      break;
    case "reserve":
      if (command.credits === 0)
        throw new Error("Reservation must be positive");
      if (await tx.reservation(command.reservationId))
        throw new Error("Credit reservation already exists");
      if (availableAt(account, at) < command.credits)
        throw new CreditError("insufficient_credits", "Insufficient credits", {
          required: command.credits,
          available: availableAt(account, at),
        });
      reservation = {
        id: command.reservationId,
        periodId: account.periodId,
        allocation: take(account, command.credits),
        status: "reserved",
        charged: null,
      };
      account.reserved += command.credits;
      break;
    case "settle":
    case "release": {
      const held = await tx.reservation(command.reservationId);
      if (!held || held.status !== "reserved")
        throw new Error("Credit reservation is not active");
      const total = allocationTotal(held.allocation);
      const charged = command.kind === "settle" ? command.credits : 0;
      if (charged > total) throw new Error("Charge exceeds reserved credits");
      let refund = total - charged;
      for (const [bucket, key] of [
        ["purchased", "purchasedRemaining"],
        ["promotional", "promotionalRemaining"],
        ["period", "periodRemaining"],
      ] as const) {
        const restored = Math.min(held.allocation[bucket], refund);
        refund -= restored;
        if (
          !held.promotionalSponsor &&
          (bucket !== "period" ||
            (held.periodId === account.periodId &&
              (!account.subscription ||
                (!account.subscription.revoked &&
                  at < Date.parse(account.periodEnd!)))))
        )
          grant(account, key, restored);
      }
      account.reserved -= total;
      if (held.periodId === account.periodId) account.consumed += charged;
      reservation = {
        ...held,
        status: command.kind === "settle" ? "settled" : "released",
        charged,
      };
      break;
    }
  }
  expire(account, at);
  validateCreditAccount(account);
  const receipt: CreditReceipt = {
    command,
    account,
    ...(reservation ? { reservation } : {}),
  };
  return receipt;
}
