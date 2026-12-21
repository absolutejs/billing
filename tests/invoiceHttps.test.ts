import { test, expect } from "bun:test";
import {
  httpsDestination,
  createHttpsInvoiceDestination,
} from "../src/invoiceHttps";
const opts = {
  id: "external",
  account: "books",
  kind: "report" as const,
  mode: "review" as const,
  endpoint: "https://collector.example.org/api",
  token: () => "PRIVATE_MARKER",
};
test("only a fixed HTTPS endpoint without embedded credentials or redirect is accepted", async () => {
  for (const url of [
    "http://host",
    "https://user@host",
    "https://host?token=1",
    "https://host#here",
    "https://host:4000",
  ])
    expect(() =>
      createHttpsInvoiceDestination({ ...opts, endpoint: url }),
    ).toThrow();
  const input = {
    key: "sent",
    body: "{}",
    signal: new AbortController().signal,
  };
  let count = 0;
  const d = httpsDestination(
    opts,
    async () => ["8.8.8.8"],
    async (request) => {
      count++;
      expect(request.headers.get("authorization")).toBe(
        "Bearer PRIVATE_MARKER",
      );
      expect(request.headers.get("idempotency-key")).toBe(input.key);
      return Response.redirect("https://collector.example.org/elsewhere", 303);
    },
  );
  await expect(d.submit(input)).rejects.toThrow("did not confirm");
  expect(count).toBe(1);
  await expect(
    httpsDestination(
      opts,
      async () => ["127.0.0.1"],
      async () => {
        count++;
        return Response.json({});
      },
    ).lookup(input),
  ).rejects.toThrow();
  expect(count).toBe(1);
  for (const reply of ["PRIVATE_MARKER", "x".repeat(17000)]) {
    const bad = httpsDestination(
      opts,
      async () => ["8.8.8.8"],
      async () => Response.json({ reply }),
    );
    await expect(bad.lookup(input)).rejects.toThrow("did not confirm");
  }
});
