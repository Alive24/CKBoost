/** @jest-environment node */

import vellumQuestClaim from "@/netlify/functions/vellum-quest-claim";
import { ClaimExecution, REQUEST_BUDGET_MS } from "./execution";
import { QuestClaimError } from "./errors";
import { issueQuestClaimsFromEnvironment } from "./runtime";

let mockPaused = false;
jest.mock("@/lib/vellum/quest-claims", () => ({
  ...jest.requireActual("@/lib/vellum/quest-claims"),
  get PORTABLE_QUEST_CLAIMS_PAUSED() {
    return mockPaused;
  },
}));
jest.mock("./runtime", () => ({ issueQuestClaimsFromEnvironment: jest.fn() }));

const TX_HASH = `0x${"44".repeat(32)}`;
const SUBJECT = "did:ckb:tlitdhrdn7wdzmktk3kzhfua3ivpgiq2";

function request(method: string, body?: string): Request {
  return new Request("https://ckboost.example/api/vellum-quest-claim", {
    method,
    body,
    headers: body ? { "Content-Type": "application/json" } : undefined,
  });
}

describe("vellum quest claim handler", () => {
  beforeAll(() => {
    jest.spyOn(console, "info").mockImplementation(() => {});
    jest.spyOn(console, "warn").mockImplementation(() => {});
    jest.spyOn(console, "error").mockImplementation(() => {});
  });

  beforeEach(() => {
    jest.clearAllMocks();
    mockPaused = false;
  });

  afterAll(() => {
    jest.restoreAllMocks();
  });

  test("passes a validated request to the issuance service", async () => {
    jest.mocked(issueQuestClaimsFromEnvironment).mockResolvedValue({
      success: true,
      complete: true,
      claims: [],
      status: "confirmed",
    });
    const incomingRequest = request(
      "POST",
      JSON.stringify({ rewardClaimTxHash: TX_HASH, subjectDid: SUBJECT }),
    );

    const result = await vellumQuestClaim(incomingRequest);

    expect(issueQuestClaimsFromEnvironment).toHaveBeenCalledWith(
      {
        rewardClaimTxHash: TX_HASH,
        subjectDid: SUBJECT,
      },
      expect.any(ClaimExecution),
    );
    expect(result.status).toBe(200);
    await expect(result.json()).resolves.toMatchObject({
      complete: true,
      success: true,
    });
  });

  test("enforces a cumulative deadline across otherwise successful stages", async () => {
    jest.useFakeTimers();
    try {
      const slowRead = () =>
        new Promise<void>((resolve) => setTimeout(resolve, 8_000));
      const write = jest.fn();
      jest
        .mocked(issueQuestClaimsFromEnvironment)
        .mockImplementationOnce(async (_, execution) => {
          await execution.measure("provenance", slowRead);
          await execution.measure("prepare", slowRead);
          await execution.measure("storage.createClaim", slowRead);
          write();
          throw new Error("Late write");
        });
      const response = vellumQuestClaim(
        request(
          "POST",
          JSON.stringify({ rewardClaimTxHash: TX_HASH, subjectDid: SUBJECT }),
        ),
      );
      await jest.advanceTimersByTimeAsync(REQUEST_BUDGET_MS);
      const result = await response;
      expect(result.status).toBe(503);
      expect(result.headers.get("Retry-After")).toBe("60");
      await expect(result.json()).resolves.toMatchObject({
        error: "issuer_timeout",
      });
      expect(console.info).toHaveBeenCalledWith(
        "[vellum-quest-claim]",
        "quest_claim_timings",
        expect.objectContaining({
          timedOut: true,
          stages: expect.objectContaining({
            provenance: { calls: 1, maxMs: 8000, totalMs: 8000 },
          }),
          pending: [
            {
              name: "storage.createClaim",
              elapsedMs: REQUEST_BUDGET_MS - 16_000,
            },
          ],
        }),
      );
      await jest.advanceTimersByTimeAsync(10_000);
      expect(write).not.toHaveBeenCalled();
    } finally {
      jest.useRealTimers();
    }
  });

  test("supports an emergency function pause even for an enabled build", async () => {
    const env = process.env.CKBOOST_VELLUM_QUEST_CLAIMS_PAUSED;
    process.env.CKBOOST_VELLUM_QUEST_CLAIMS_PAUSED = "true";
    try {
      const incoming = request("POST", "not json");
      const result = await vellumQuestClaim(incoming);
      expect(result.status).toBe(503);
      expect(incoming.bodyUsed).toBe(false);
      expect(issueQuestClaimsFromEnvironment).not.toHaveBeenCalled();
    } finally {
      if (env === undefined)
        delete process.env.CKBOOST_VELLUM_QUEST_CLAIMS_PAUSED;
      else process.env.CKBOOST_VELLUM_QUEST_CLAIMS_PAUSED = env;
    }
  });

  test("rejects unsupported methods before calling the service", async () => {
    const result = await vellumQuestClaim(request("GET"));

    expect(result.status).toBe(405);
    expect(issueQuestClaimsFromEnvironment).not.toHaveBeenCalled();
  });

  test("short-circuits paused issuance before parsing or invoking the issuer", async () => {
    mockPaused = true;
    const incoming = request("POST", "{}");
    const result = await vellumQuestClaim(incoming);

    expect(incoming.bodyUsed).toBe(false);
    expect(result.status).toBe(503);
    expect(result.headers.get("Retry-After")).toBe("300");
    await expect(result.json()).resolves.toMatchObject({
      success: false,
      error: "portable_claims_paused",
      retryAfterSeconds: 300,
    });
    expect(issueQuestClaimsFromEnvironment).not.toHaveBeenCalled();
  });

  test("rejects malformed requests before calling the service", async () => {
    const result = await vellumQuestClaim(request("POST", "{}"));

    expect(result.status).toBe(400);
    expect(issueQuestClaimsFromEnvironment).not.toHaveBeenCalled();
  });

  test("preserves retry guidance from a service error", async () => {
    jest
      .mocked(issueQuestClaimsFromEnvironment)
      .mockRejectedValue(
        new QuestClaimError(
          "reward_pending",
          202,
          "The reward transaction is not confirmed yet.",
          15,
        ),
      );

    const result = await vellumQuestClaim(
      request(
        "POST",
        JSON.stringify({ rewardClaimTxHash: TX_HASH, subjectDid: SUBJECT }),
      ),
    );

    expect(result.status).toBe(202);
    expect(result.headers.get("Retry-After")).toBe("15");
    await expect(result.json()).resolves.toMatchObject({
      error: "reward_pending",
      retryAfterSeconds: 15,
      success: false,
    });
  });
});
