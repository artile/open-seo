import { createHash, createHmac } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  canonicalJson,
  signBudgetApproval,
  verifyBudgetApproval,
} from "./budget-guard";

const now = 1800000000;
const call = {
  secret: "test-only-key",
  userId: "cf-service-token:bot.access",
  toolName: "save_keywords",
  args: { projectId: "p", keywords: ["ліс", "cloud"], omit: undefined },
};
const signed = (nonceHex: string, seconds = 60) =>
  signBudgetApproval({ ...call, expUnixSec: now + seconds, nonceHex });

describe("per-call budget approval", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now * 1000);
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("orders numeric-looking and nested object keys lexically and preserves array order", () => {
    expect(
      canonicalJson({
        b: [2, 1, { z: null, a: true }],
        a: undefined,
        "2": false,
        "10": "x",
      }),
    ).toBe('{"10":"x","2":false,"b":[2,1,{"a":true,"z":null}]}');
  });
  it("matches an independent UTF-8 signature and accepts exactly five minutes", async () => {
    const nonce = "0123456789abcdef";
    const digest = createHash("sha256")
      .update('{"keywords":["ліс","cloud"],"projectId":"p"}')
      .digest("hex");
    const sig = createHmac("sha256", call.secret)
      .update(
        `v1|cf-service-token:bot.access|save_keywords|${digest}|${now + 300}|${nonce}`,
      )
      .digest("hex");
    const header = await signed(nonce, 300);
    expect(header).toBe(`v1.${now + 300}.${nonce}.${sig}`);
    expect(await verifyBudgetApproval({ ...call, header })).toBe(true);
  });
  it("fails closed on malformed headers, missing secrets and bad bindings", async () => {
    const header = await signed("c".repeat(64));
    for (const invalid of [
      null,
      "",
      "true",
      header.toUpperCase(),
      header + ".",
      header.replace("v1", "v2"),
      header.replace("c".repeat(64), "cc"),
    ]) {
      expect(await verifyBudgetApproval({ ...call, header: invalid })).toBe(
        false,
      );
    }
    for (const override of [
      { secret: undefined },
      { secret: "" },
      { secret: "  " },
      { secret: "wrong" },
      { toolName: "research_keywords" },
      { userId: "other" },
      { args: { ...call.args, keywords: ["cloud", "ліс"] } },
    ]) {
      expect(await verifyBudgetApproval({ ...call, header, ...override })).toBe(
        false,
      );
    }
    expect(await verifyBudgetApproval({ ...call, header })).toBe(true);
  });
  it.each([-1, 0, 301])(
    "rejects expiry at now + %i seconds",
    async (seconds) => {
      expect(
        await verifyBudgetApproval({
          ...call,
          header: await signed("d".repeat(32), seconds),
        }),
      ).toBe(false);
    },
  );
  it("admits a nonce once under concurrency and releases it after expiry", async () => {
    const nonce = "e".repeat(32);
    const header = await signed(nonce, 1);
    const verify = () => verifyBudgetApproval({ ...call, header });
    expect(
      (await Promise.all([verify(), verify()])).filter(Boolean),
    ).toHaveLength(1);
    const next = await signed(nonce, 60);
    expect(await verifyBudgetApproval({ ...call, header: next })).toBe(false);
    vi.setSystemTime((now + 1) * 1000);
    expect(await verifyBudgetApproval({ ...call, header: next })).toBe(true);
  });
});
