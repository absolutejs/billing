import type {
  FinalInvoice,
  InvoiceLedgerOptions,
  InvoiceScope,
  Query,
} from "./invoices";
import { integer } from "./decimal";
import { text, object } from "./validate";
export type InvoiceRoute = {
  id: string;
  account: string;
  mode: "review" | "durable-idempotency";
} & (
  | { kind: "report" }
  | { kind: "collect"; minorDigits: Record<string, number> }
);
export type InvoiceDestination = InvoiceRoute & {
  /** Stable receiver identity including endpoint and account. Never include a credential. */
  binding: string;
  submit: (input: {
    key: string;
    body: string;
    signal: AbortSignal;
  }) => Promise<unknown>;
  lookup: (input: { key: string; signal: AbortSignal }) => Promise<unknown>;
};
export type InvoiceTarget = {
  tenant: string;
  invoiceId: string;
  destination: string;
};
export type CollectionApproval = InvoiceTarget & {
  approvalId: string;
  actor: string;
  customer: string;
  account: string;
  currency: string;
  totalMicros: number;
  denomination: number;
  minorDigits: number;
  amountMinor: number;
};
export type InvoiceDeliveryOptions = {
  destinations: InvoiceDestination[];
  /** Load an independently approved, immutable command from trusted storage. */
  approval?: (input: {
    tenant: string;
    approvalId: string;
  }) => Promise<CollectionApproval>;
  timeoutMs?: number;
};
type Audit = { actor: string; reason: string };
type Key = { tenant: string; key: string };
export type DeliveryReview = Key &
  Audit & { token: string } & (
    | { decision: "confirm" }
    | { decision: "replay"; confirmedNoEffect: true }
  );
export type InvoiceBinding = InvoiceTarget & {
  key: string;
  kind: InvoiceRoute["kind"];
  account: string;
  currency: string;
  totalMicros: number;
  denomination: number;
  customer: string | null;
  amountMinor: number | null;
  minorDigits: number | null;
};
export type InvoiceAcknowledgement = InvoiceBinding & { externalId: string };
export type InvoiceSettlement = InvoiceAcknowledgement & {
  version: number;
  status: "pending" | "failed" | "partial" | "paid" | "refunded" | "disputed";
  paidMinor: number;
  refundedMinor: number;
  disputedMinor: number;
};
export const deliverySchema = [
  "CREATE TABLE IF NOT EXISTS billing_delivery(tenant TEXT NOT NULL, invoice_id TEXT NOT NULL REFERENCES billing_final_invoices(invoice_id), destination TEXT NOT NULL, delivery_key TEXT PRIMARY KEY, kind TEXT NOT NULL, binding TEXT NOT NULL, guarantee TEXT NOT NULL, receiver TEXT NOT NULL, payload TEXT NOT NULL, approval TEXT, state TEXT NOT NULL, attempts INTEGER NOT NULL, due BIGINT NOT NULL, token TEXT NOT NULL, external_id TEXT, settlement TEXT, UNIQUE(invoice_id,destination),UNIQUE(tenant,approval))",
  "CREATE UNIQUE INDEX IF NOT EXISTS billing_one_collection ON billing_delivery(invoice_id) WHERE kind='collect'",
  "CREATE UNIQUE INDEX IF NOT EXISTS billing_provider_object ON billing_delivery(receiver,external_id) WHERE external_id IS NOT NULL",
  "CREATE INDEX IF NOT EXISTS billing_delivery_due ON billing_delivery(tenant,state,due)",
  "CREATE TABLE IF NOT EXISTS billing_delivery_history(tenant TEXT NOT NULL,delivery_key TEXT NOT NULL REFERENCES billing_delivery(delivery_key),seq BIGINT NOT NULL,stamp BIGINT NOT NULL,action TEXT NOT NULL,actor TEXT,reason TEXT,detail TEXT,PRIMARY KEY(delivery_key,seq))",
];
type Row = {
  tenant: string;
  invoice_id: string;
  destination: string;
  guarantee: string;
  receiver: string;
  delivery_key: string;
  kind: "collect" | "report";
  binding: string;
  payload: string;
  approval: string | null;
  state: "queued" | "sending" | "review" | "accepted";
  attempts: number;
  due: number | string;
  token: string;
  external_id: string | null;
  settlement: string | null;
};
type Reconcile = (scope: InvoiceScope) => Promise<{ record: FinalInvoice }>;
function audit(a: Audit) {
  text(a.actor);
  text(a.reason);
}
function validateRef(input: Key) {
  text(input.tenant);
  text(input.key);
}
function matches(actual: unknown, expected: object) {
  object(actual);
  for (const [k, v] of Object.entries(expected))
    if (
      !Object.hasOwn(actual as object, k) ||
      Reflect.get(actual as object, k) !== v
    )
      throw Error("Invoice evidence mismatch");
}
function identity(d: InvoiceDestination) {
  return JSON.stringify([d.kind, d.account, d.binding]);
}
function config(d: InvoiceDestination) {
  return JSON.stringify([identity(d), d.mode]);
}
function projection(record: FinalInvoice) {
  const { metadata: _, ...invoice } = record.invoice;
  return {
    ...record,
    usage: Object.fromEntries(
      Object.entries(record.usage).sort(([a], [b]) => (a < b ? -1 : 1)),
    ),
    invoice,
  };
}
function wire(
  record: FinalInvoice,
  d: InvoiceDestination,
  key: string,
  customer: string | null,
) {
  const { tenant, totalMicros, currency, denomination } = record.invoice;
  let amountMinor: number | null = null,
    minorDigits: number | null = null;
  if (d.kind === "collect") {
    text(customer);
    if (!totalMicros || !Object.hasOwn(d.minorDigits, currency))
      throw Error("Zero or unsupported invoice");
    minorDigits = integer(d.minorDigits[currency]!);
    const numerator = BigInt(totalMicros) * 10n ** BigInt(minorDigits);
    if (numerator % BigInt(denomination))
      throw Error("Amount is not exactly representable");
    amountMinor = integer(Number(numerator / BigInt(denomination)));
  }
  const binding: InvoiceBinding = {
    key,
    tenant,
    invoiceId: record.id,
    destination: d.id,
    kind: d.kind,
    account: d.account,
    currency,
    totalMicros,
    denomination,
    customer,
    amountMinor,
    minorDigits,
  };
  return { binding, record: projection(record) };
}
function acknowledgement(
  input: unknown,
  expected: InvoiceBinding,
  prior: string | null,
) {
  matches(input, expected);
  const id = (input as InvoiceAcknowledgement).externalId;
  text(id);
  if (prior !== null && prior !== id) throw Error("Changed provider object");
  return id;
}
function snapshot(
  input: unknown,
  binding: InvoiceBinding,
  id: string,
  previous: string | null,
) {
  const {
    version,
    status,
    paidMinor: p,
    refundedMinor: r,
    disputedMinor: d,
  } = input as InvoiceSettlement;
  for (const n of [version, p, r, d]) integer(n);
  const amount = binding.amountMinor!;
  if (
    !version ||
    p > amount ||
    r > p ||
    d > p - r ||
    !(d
      ? status === "disputed"
      : r
        ? status === "refunded"
        : p === amount
          ? status === "paid"
          : p
            ? status === "partial"
            : status === "pending" || status === "failed")
  )
    throw Error("Invalid settlement");
  const result: InvoiceSettlement = {
    ...binding,
    externalId: id,
    version,
    status,
    paidMinor: p,
    refundedMinor: r,
    disputedMinor: d,
  };
  if (previous) {
    const old = JSON.parse(previous) as InvoiceSettlement;
    if (
      version < old.version ||
      p < old.paidMinor ||
      r < old.refundedMinor ||
      (version === old.version && JSON.stringify(result) !== previous)
    )
      throw Error("Stale settlement");
  }
  return result;
}
export function deliveryEngine(
  ledger: InvoiceLedgerOptions["ledger"],
  options: InvoiceDeliveryOptions | undefined,
  clock: () => number,
  reconcile: Reconcile,
) {
  const routes = new Map<string, InvoiceDestination>();
  const timeout = options?.timeoutMs ?? 10000,
    approval = options?.approval;
  if (
    !integer(timeout) ||
    timeout > 300000 ||
    (options !== undefined &&
      (!Array.isArray(options?.destinations) ||
        !options.destinations.length)) ||
    (approval !== undefined && typeof approval !== "function")
  )
    throw Error("Invalid invoice delivery settings");
  for (const route of options?.destinations ?? []) {
    const d = { ...route };
    for (const v of [d.id, d.account, d.binding]) text(v);
    if (
      routes.has(d.id) ||
      !["report", "collect"].includes(d.kind) ||
      !["review", "durable-idempotency"].includes(d.mode) ||
      typeof d.submit !== "function" ||
      typeof d.lookup !== "function"
    )
      throw Error("Invalid invoice destination");
    if (d.kind === "collect") {
      if (!approval) throw Error("Missing collection approval reader");
      object(d.minorDigits);
      d.minorDigits = structuredClone(d.minorDigits);
      if (!Object.keys(d.minorDigits).length)
        throw Error("Missing currency policy");
      for (const [c, n] of Object.entries(d.minorDigits))
        if (!/^[a-z]{3}$/.test(c) || integer(n) > 9)
          throw Error("Invalid currency policy");
    }
    routes.set(d.id, d);
  }
  const now = () => integer(clock());
  const transaction = <T>(tenant: string, fn: (q: Query) => Promise<T>) => {
    text(tenant);
    return ledger.transaction(tenant, fn);
  };
  async function log(
    q: Query,
    tenant: string,
    key: string,
    action: string,
    a?: Audit,
    detail?: string,
  ) {
    await q(
      "INSERT INTO billing_delivery_history SELECT ?,?,COALESCE(MAX(seq),0)+1,?,?,?,?,? FROM billing_delivery_history WHERE delivery_key=?",
      tenant,
      key,
      now(),
      action,
      a?.actor ?? null,
      a?.reason ?? null,
      detail ?? null,
      key,
    );
  }
  async function enqueue(
    q: Query,
    record: FinalInvoice,
    d: InvoiceDestination,
    a?: Audit,
    grant?: CollectionApproval,
  ) {
    const key = crypto.randomUUID(),
      tenant = record.invoice.tenant;
    const payload = wire(record, d, key, grant?.customer ?? null);
    if (d.kind === "collect") {
      const { key: _, kind: __, ...expected } = payload.binding;
      matches(grant, expected);
    }
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > 1048576)
      throw Error("Invoice payload too large");
    const [old] = await q(
      "SELECT delivery_key,payload,binding,approval FROM billing_delivery WHERE invoice_id=? AND destination=?",
      record.id,
      d.id,
    );
    if (old) {
      const orig = String(old.delivery_key);
      const [first] = await q(
        "SELECT actor FROM billing_delivery_history WHERE tenant=? AND delivery_key=? AND seq=1",
        tenant,
        orig,
      );
      if (!first || (grant && grant.actor !== first.actor))
        throw Error("Conflicting authorization");
      if (
        old.binding !== config(d) ||
        old.approval !== (grant?.approvalId ?? null) ||
        old.payload !==
          JSON.stringify(wire(record, d, orig, grant?.customer ?? null))
      )
        throw Error("Conflicting delivery");
      return orig;
    }
    await q(
      "INSERT INTO billing_delivery(tenant,invoice_id,destination,delivery_key,kind,binding,guarantee,receiver,payload,approval,state,attempts,due,token) VALUES(?,?,?,?,?,?,?,?,?,?,'queued',0,?,?)",
      tenant,
      record.id,
      d.id,
      key,
      d.kind,
      config(d),
      d.mode,
      identity(d),
      body,
      grant?.approvalId ?? null,
      now(),
      crypto.randomUUID(),
    );
    await log(
      q,
      tenant,
      key,
      grant ? "authorized" : a ? "backfill" : "queued",
      a,
      JSON.stringify({
        binding: payload.binding,
        approvalId: grant?.approvalId ?? null,
        route: config(d),
      }),
    );
    return key;
  }
  async function reports(q: Query, record: FinalInvoice) {
    for (const d of routes.values())
      if (d.kind === "report") await enqueue(q, record, d);
  }
  async function verified(tenant: string, invoiceId: string) {
    text(invoiceId);
    const [row] = await transaction(tenant, (q) =>
      q(
        "SELECT lo,hi FROM billing_final_invoices WHERE tenant=? AND invoice_id=?",
        tenant,
        invoiceId,
      ),
    );
    if (!row) throw Error("Unknown invoice");
    const { record } = await reconcile({
      tenant,
      period: { start: Number(row.lo), end: Number(row.hi) },
    });
    if (record.id !== invoiceId) throw Error("Invoice mismatch");
    return record;
  }
  async function backfillReport(input: InvoiceTarget & Audit) {
    const a = structuredClone(input);
    audit(a);
    const d = routes.get(a.destination);
    if (d?.kind !== "report") throw Error("Require reporting destination");
    const record = await verified(a.tenant, a.invoiceId);
    return transaction(a.tenant, (q) => enqueue(q, record, d, a));
  }
  async function loadApproval(tenant: string, approvalId: string) {
    if (!approval) throw Error("Missing collection approval");
    try {
      const result = structuredClone(await approval({ tenant, approvalId }));
      matches(result, { tenant, approvalId });
      text(result.actor);
      return result;
    } catch {
      throw Error("Collection approval unavailable");
    }
  }
  async function authorizeCollection({
    tenant,
    approvalId,
  }: {
    tenant: string;
    approvalId: string;
  }) {
    text(tenant);
    text(approvalId);
    if (!approval) throw Error("Configure an approval reader");
    const grant = await loadApproval(tenant, approvalId);

    const d = routes.get(grant.destination);
    if (d?.kind !== "collect") throw Error("Require collection destination");
    const record = await verified(tenant, grant.invoiceId);
    return transaction(tenant, (q) =>
      enqueue(
        q,
        record,
        d,
        { actor: grant.actor, reason: "Approved collection" },
        grant,
      ),
    );
  }
  async function read(q: Query, ref: Key) {
    const [row] = await q(
      "SELECT * FROM billing_delivery WHERE tenant=? AND delivery_key=?",
      ref.tenant,
      ref.key,
    );
    if (!row) throw Error("Unknown delivery");
    return row as unknown as Row;
  }
  function route(r: Row) {
    const d = routes.get(r.destination);
    if (
      !d ||
      config(d) !== r.binding ||
      r.kind !== d.kind ||
      r.guarantee !== d.mode ||
      r.receiver !== identity(d)
    )
      throw Error("Delivery configuration changed");
    return d;
  }
  async function bounded<T>(run: (signal: AbortSignal) => Promise<T>) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(() => run(controller.signal)),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(Error("Deadline"));
            controller.abort();
          }, timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function state(
    q: Query,
    r: Row,
    next: Row["state"],
    due: number,
    action: string,
    a?: Audit,
    externalId = r.external_id,
    settlement = r.settlement,
  ) {
    const token = crypto.randomUUID();
    const changed = await q(
      "UPDATE billing_delivery SET state=?,due=?,attempts=attempts+?,token=?,external_id=?,settlement=? WHERE tenant=? AND delivery_key=? AND token=? RETURNING delivery_key",
      next,
      integer(due),
      next === "sending" ? 1 : 0,
      token,
      externalId,
      settlement,
      r.tenant,
      r.delivery_key,
      r.token,
    );
    if (!changed.length) throw Error("Lost delivery claim");
    await log(
      q,
      r.tenant,
      r.delivery_key,
      action,
      a,
      settlement ?? externalId ?? undefined,
    );
    return token;
  }
  const effective = (r: Row) =>
    r.state === "sending" && Number(r.due) <= now()
      ? r.guarantee === "review"
        ? "review"
        : "queued"
      : r.state;
  async function deliverInvoice(input: Key) {
    const ref = structuredClone(input);
    validateRef(ref);
    const r = await transaction(ref.tenant, (q) => read(q, ref)),
      d = route(r);
    if (effective(r) !== "queued" || Number(r.due) > now())
      return "skipped" as const;
    const record = await verified(ref.tenant, r.invoice_id);
    const payload = JSON.parse(r.payload);
    const expected = wire(record, d, ref.key, payload.binding.customer);
    if (r.payload !== JSON.stringify(expected))
      throw Error("Changed delivery payload");
    let actor: string | undefined;
    if (d.kind === "collect") {
      text(r.approval);
      const grant = await loadApproval(ref.tenant, r.approval);
      const { key: _, kind: __, ...approved } = expected.binding;
      matches(grant, approved);
      actor = grant.actor;
    }
    const claim = await transaction(ref.tenant, async (q) => {
      const [entry] = await q(
        "SELECT actor,detail FROM billing_delivery_history WHERE tenant=? AND delivery_key=? AND seq=1",
        ref.tenant,
        ref.key,
      );
      if (
        !entry ||
        (actor !== undefined && actor !== entry.actor) ||
        entry.detail !==
          JSON.stringify({
            binding: expected.binding,
            approvalId: r.approval,
            route: config(d),
          })
      )
        throw Error("Delivery authorization mismatch");
      const current = await read(q, ref);
      if (
        current.token !== r.token ||
        current.approval !== r.approval ||
        route(current) !== d ||
        current.payload !== r.payload ||
        effective(current) !== "queued" ||
        Number(current.due) > now()
      )
        return;
      const until = now() + timeout * 2;
      return {
        token: await state(q, current, "sending", until, "started"),
        until,
      };
    });
    if (!claim) return "skipped" as const;
    const owned = { ...r, token: claim.token };
    let mismatch = false;
    try {
      if (now() >= claim.until) throw Error("Lease expired");
      const ack = await bounded((signal) =>
        d.submit({ key: ref.key, body: r.payload, signal }),
      );
      mismatch = true;
      const externalId = acknowledgement(ack, expected.binding, null);
      mismatch = false;
      await transaction(ref.tenant, async (q) => {
        if (now() >= claim.until) throw Error("Lease expired");
        await state(q, owned, "accepted", 0, "accepted", undefined, externalId);
      });
      return "accepted" as const;
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      const review =
        mismatch ||
        d.mode === "review" ||
        code === "23505" ||
        code === "SQLITE_CONSTRAINT_UNIQUE";
      const next = review
        ? 0
        : now() + Math.min(3600000, 1000 * 2 ** Math.min(12, r.attempts));
      try {
        await transaction(ref.tenant, (q) =>
          state(
            q,
            owned,
            review ? "review" : "queued",
            next,
            review ? "requires-review" : "retry-scheduled",
          ),
        );
      } catch {
        throw Error("Invoice outcome unconfirmed. Inspect current claim");
      }
      return review ? ("review" as const) : ("retry" as const);
    }
  }
  async function lookup(ref: Key, review?: DeliveryReview) {
    validateRef(ref);
    const r = await transaction(ref.tenant, (q) => read(q, ref)),
      d = route(r);
    if (review) {
      audit(review);
      if (effective(r) !== "review" || review.token !== r.token)
        throw Error("Stale or active delivery");
      if (review.decision === "replay") {
        if (
          review.confirmedNoEffect !== true ||
          r.external_id !== null ||
          r.settlement !== null
        )
          throw Error("Cannot replay unverified delivery");
        await transaction(ref.tenant, (q) =>
          state(q, r, "queued", now(), "review-replay", review),
        );
        return "queued" as const;
      }
      if (review.decision !== "confirm") throw Error("Invalid review");
    } else if (r.state !== "accepted" || r.kind !== "collect")
      throw Error("Require accepted collection");
    const record = await verified(ref.tenant, r.invoice_id);
    const expected = wire(
      record,
      d,
      ref.key,
      JSON.parse(r.payload).binding.customer,
    );
    if (JSON.stringify(expected) !== r.payload) throw Error("Invoice mismatch");
    const result = await bounded((signal) =>
      d.lookup({ key: ref.key, signal }),
    ).catch(() => {
      throw Error("Invoice lookup unavailable");
    });
    let externalId: string,
      settled: string | null = null;
    try {
      externalId = acknowledgement(result, expected.binding, r.external_id);
      if (r.kind === "collect")
        settled = JSON.stringify(
          snapshot(result, expected.binding, externalId, r.settlement),
        );
    } catch {
      await transaction(ref.tenant, (q) =>
        state(q, r, "review", 0, "evidence-mismatch", review),
      );
      return "review" as const;
    }
    if (!review && settled === r.settlement) {
      await transaction(ref.tenant, async (q) => {
        if ((await read(q, ref)).token !== r.token)
          throw Error("Lost delivery claim");
      });
      return "unchanged" as const;
    }
    await transaction(ref.tenant, (q) =>
      state(
        q,
        r,
        "accepted",
        0,
        review ? "review-confirm" : "verified",
        review,
        externalId,
        settled,
      ),
    );
    return "verified" as const;
  }
  async function reviewDelivery(input: DeliveryReview) {
    const r = structuredClone(input);
    return lookup(r, r);
  }
  async function refreshSettlement({ tenant, key }: Key) {
    return lookup({ tenant, key });
  }
  function view(r: Row) {
    return {
      tenant: r.tenant,
      key: r.delivery_key,
      invoiceId: r.invoice_id,
      destination: r.destination,
      kind: r.kind,
      state: effective(r),
      attempts: r.attempts,
      due: Number(r.due),
      token: r.token,
      externalId: r.external_id,
      settlement: r.settlement
        ? (JSON.parse(r.settlement) as InvoiceSettlement)
        : null,
    };
  }
  async function invoiceDeliveries({
    tenant,
    invoiceId,
  }: {
    tenant: string;
    invoiceId: string;
  }) {
    text(invoiceId);
    return transaction(tenant, async (q) =>
      (
        await q(
          "SELECT * FROM billing_delivery WHERE tenant=? AND invoice_id=? ORDER BY destination",
          tenant,
          invoiceId,
        )
      ).map((row) => view(row as unknown as Row)),
    );
  }
  async function deliveryHistory({ tenant, key }: Key, after = 0) {
    text(key);
    integer(after);
    return transaction(tenant, (q) =>
      q(
        "SELECT seq,stamp,action,actor,reason,detail FROM billing_delivery_history WHERE tenant=? AND delivery_key=? AND seq>? ORDER BY seq LIMIT 100",
        tenant,
        key,
        after,
      ),
    );
  }
  async function deliveryWork({
    tenant,
    after = "",
    limit = 50,
    task,
  }: {
    tenant: string;
    after?: string;
    limit?: number;
    task: "send" | "review" | "settlement";
  }) {
    if (!integer(limit) || limit > 200) throw Error("Invalid work limit");
    if (after !== "") text(after);
    const where =
      task === "send"
        ? "(state='queued' OR (state='sending' AND guarantee='durable-idempotency')) AND due<=?"
        : task === "review"
          ? "(state='review' OR (state='sending' AND guarantee='review' AND due<=?))"
          : task === "settlement"
            ? "state='accepted' AND kind='collect'"
            : null;
    if (!where) throw Error("Invalid delivery task");
    return transaction(tenant, async (q) =>
      (
        await q(
          "SELECT * FROM billing_delivery WHERE tenant=? AND delivery_key>? AND " +
            where +
            " ORDER BY delivery_key LIMIT ?",
          tenant,
          after,
          ...(task === "settlement" ? [] : [now()]),
          limit,
        )
      ).map((row) => view(row as unknown as Row)),
    );
  }
  async function drainInvoices(tenant: string, limit = 50, after = "") {
    const results = [];
    for (const { key } of await deliveryWork({
      tenant,
      task: "send",
      limit,
      after,
    })) {
      try {
        results.push({ key, status: await deliverInvoice({ tenant, key }) });
      } catch {
        results.push({ key, status: "blocked" as const });
      }
    }
    return results;
  }
  return {
    reports,
    api: {
      backfillReport,
      authorizeCollection,
      deliverInvoice,
      reviewDelivery,
      refreshSettlement,
      invoiceDeliveries,
      deliveryWork,
      deliveryHistory,
      drainInvoices,
    },
  };
}
