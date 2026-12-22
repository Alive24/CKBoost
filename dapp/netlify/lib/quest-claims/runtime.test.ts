/** @jest-environment node */

import { getStore } from "@netlify/blobs";
import { ClaimExecution, REQUEST_BUDGET_MS } from "./execution";
import { createQuestClient } from "./runtime";
import { NetlifyQuestClaimStore } from "./store";

jest.mock("@netlify/blobs", () => ({ getStore: jest.fn() }));
jest.mock("./issuer", () => ({}));
jest.mock("./provenance", () => ({}));

const url = "https://example.invalid";
const originalFetch = global.fetch;

beforeEach(() => {
  jest.useFakeTimers();
  jest.spyOn(console, "info").mockImplementation(() => {});
  global.fetch = jest.fn(
    (_, init) =>
      new Promise<Response>((_, reject) =>
        init?.signal?.addEventListener("abort", () =>
          reject(init.signal?.reason),
        ),
      ),
  );
});

afterEach(() => {
  global.fetch = originalFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test("aborts outstanding RPC reads and prevents late requests", async () => {
  const execution = new ClaimExecution();
  const client = createQuestClient(url, execution);
  const result = execution.run(() => client.getTipHeader());
  const failure = expect(result).rejects.toMatchObject({
    code: "issuer_timeout",
  });
  await jest.advanceTimersByTimeAsync(REQUEST_BUDGET_MS);
  await failure;
  expect(jest.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  expect(console.info).toHaveBeenCalledWith(
    expect.anything(),
    "quest_claim_timings",
    expect.objectContaining({
      pending: [{ name: "rpc.get_tip_header", elapsedMs: REQUEST_BUDGET_MS }],
    }),
  );
  await expect(client.getTipHeader()).rejects.toBeDefined();
  expect(fetch).toHaveBeenCalledTimes(1);
});

test("aborts storage requests and blocks deferred writes after timeout", async () => {
  const execution = new ClaimExecution();
  const setJSON = jest.fn();
  (getStore as jest.Mock).mockImplementation(({ fetch }) => ({
    getWithMetadata: () => fetch(url),
    setJSON,
  }));
  const store = new NetlifyQuestClaimStore(execution);
  const failure = expect(
    execution.run(() => store.getLease()),
  ).rejects.toMatchObject({ code: "issuer_timeout" });
  await jest.advanceTimersByTimeAsync(REQUEST_BUDGET_MS);
  await failure;
  expect(jest.mocked(fetch).mock.calls[0][1]?.signal?.aborted).toBe(true);
  await expect(
    store.createLease({
      version: 1,
      token: "test",
      expiresAt: 2,
      updatedAt: 1,
    }),
  ).rejects.toMatchObject({ code: "issuer_timeout" });
  expect(setJSON).not.toHaveBeenCalled();
});
