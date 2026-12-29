// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/billing", name: "computeInvoice" },
  { from: "@absolutejs/billing", name: "createPlan" },
  { from: "@absolutejs/billing", name: "readProviderBalances" },
];
function inspect(input, { absent, unknown }) {
  function billing(r, c) {
    if (!r.object("$self")) return;
    if (c.name === "readProviderBalances") {
      for (const provider of [
        "twilio",
        "apollo",
        "deepgram",
        "elevenlabs",
        "anthropic",
        "openai",
      ]) {
        if (r.get(provider) === absent || !r.object(provider)) continue;
        const keys =
          provider === "twilio"
            ? ["accountSid", "authToken"]
            : [
                ["anthropic", "openai"].includes(provider)
                  ? "adminKey"
                  : "apiKey",
              ];
        for (const key of keys) field(r, provider + "." + key, string);
      }
      for (const provider of ["brave", "pinecone"]) {
        const v = r.get(provider);
        if (v === absent || v === null || !r.object(provider)) continue;
        field(r, provider + ".capturedAt", text);
        const nullable = (v) => v === null || integer()(v);
        if (provider === "brave") {
          for (const key of [
            "monthlyLimit",
            "monthlyRemaining",
            "resetSeconds",
          ])
            field(r, "brave." + key, nullable);
          const limit = r.get("brave.monthlyLimit"),
            left = r.get("brave.monthlyRemaining");
          if (
            typeof limit === "number" &&
            typeof left === "number" &&
            left > limit
          )
            r.errors.add("Remaining Brave queries exceed the reported quota");
        } else {
          field(r, "pinecone.tokensUsed", integer());
          field(r, "pinecone.monthlyTokenLimit", nullable);
          field(r, "pinecone.monthlyBudgetTokens", nullable, true);
          field(r, "pinecone.exhausted", bool, true);
        }
      }
      return;
    }
    // These checks supplement invoice.ts pricing, period and tier validation.
    const id = (v) =>
      typeof v === "string" &&
      !!v &&
      v === v.trim() &&
      v.length <= 512 &&
      !/[\x00-\x1f]/.test(v) &&
      v.isWellFormed();
    const prefix = c.name === "computeInvoice" ? "plan." : "";
    if (prefix) {
      field(r, "tenant", id);
      if (!r.object("plan")) return;
    }
    field(r, prefix + "name", id);
    const meta = prefix + "metadata";
    if (r.get(meta) !== absent && r.object(meta)) {
      const entries = c.members?.(meta, "registry");
      if (!entries) r.pending.add("metadata");
      for (const entry of entries ?? [])
        check(r, "metadata value", entry.literal("$self"), string);
    }
    const dims = prefix + "pricedDimensions";
    if (!r.object(dims)) return;
    const entries = c.members?.(dims, "registry");
    if (!entries) r.pending.add("dimensions");
    for (const dim of entries ?? []) {
      if (!id(dim.name ?? ""))
        r.errors.add("Invalid billing dimension identifier");
      check(r, "dimension label", dim.literal("label"), id, true);
    }
  }
  function field(r, key, predicate, optional = false) {
    if (r.structured(key)) r.errors.add("Invalid " + key);
    else check(r, key, r.get(key), predicate, optional);
  }
  function check(r, key, v, predicate, optional = false) {
    if (v === unknown) r.pending.add(key);
    else if (!(optional && v === absent) && !predicate(v))
      r.errors.add("Invalid " + key);
  }
  const string = (v) => typeof v === "string";
  const text = (v) => typeof v === "string" && !!v.trim();
  const integer =
    (min = 0, max = Number.MAX_SAFE_INTEGER) =>
    (v) =>
      typeof v === "number" && Number.isSafeInteger(v) && v >= min && v <= max;
  const bool = (v) => typeof v === "boolean";
  billing(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "billing diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
