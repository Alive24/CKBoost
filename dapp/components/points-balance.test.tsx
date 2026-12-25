import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { QuestClaimIssuanceProvider } from "@/lib/providers/quest-claim-issuance-provider";
import { STORAGE_KEY } from "@/lib/vellum/quest-claim-retries";
import { PointsBalance } from "./points-balance";

const DID = "did:ckb:tlitp7j8exampleidentity";
const SECOND_DID = "did:ckb:tlitp7j8secondidentity";
const DISPLAY_NAME = "Vellum Builder";
const PROTOCOL_TYPE_HASH = `0x${"11".repeat(32)}`;
const LOCK_HASH = `0x${"22".repeat(32)}`;
const REWARD_TX_HASH = `0x${"33".repeat(32)}`;

const mockClaimPointsBatch = jest.fn();
const mockListControlledDids = jest.fn();
const mockRegisterQuestClaimIssuance = jest.fn();
const mockToast = jest.fn();

const mockLockScript = {
  args: "0x01",
  codeHash: `0x${"44".repeat(32)}`,
  hash: jest.fn(() => LOCK_HASH),
  hashType: "type",
};
const mockSigner = {
  getRecommendedAddress: jest.fn(async () => "ckt1-test-address"),
  getRecommendedAddressObj: jest.fn(async () => ({ script: mockLockScript })),
};
const mockClient = {};
const originalScrollIntoView = Element.prototype.scrollIntoView;

jest.mock("@ckb-ccc/connector-react", () => ({
  ccc: {
    Script: {
      from: jest.fn((script) => ({
        ...script,
        hash: () => `0x${"55".repeat(32)}`,
      })),
    },
    hexFrom: jest.fn((value) => value),
    useCcc: () => ({ client: mockClient }),
    useSigner: () => mockSigner,
  },
}));

jest.mock(
  "ssri-ckboost",
  () => ({
    createScopedLogger: () => ({
      error: jest.fn(),
      warn: jest.fn(),
    }),
  }),
  { virtual: true },
);

jest.mock("@/lib/providers/protocol-provider", () => ({
  useProtocol: () => ({
    isAdmin: false,
    protocolCell: {
      cellOutput: { type: { hash: () => PROTOCOL_TYPE_HASH } },
    },
  }),
}));

jest.mock("@/lib/ckb/points-balance", () => ({
  fetchUserPointsBalance: jest.fn(),
  formatPointsBalance: (value: bigint) => value.toString(),
}));

jest.mock("@/lib/services/streak-bonus-service", () => ({
  StreakBonusService: jest.fn().mockImplementation(() => ({
    claim: jest.fn(),
    query: jest.fn(async () => null),
  })),
}));

jest.mock("@/lib/ckb/streak-bonus", () => ({
  buildStreakBonusTransaction: jest.fn(),
}));

jest.mock("@/lib/services/user-service", () => ({
  UserService: jest.fn().mockImplementation(() => ({
    claimClaimablePoolBatch: jest.fn(),
    claimPointsBatch: mockClaimPointsBatch,
  })),
}));

jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));

jest.mock("@/lib/ckb/deployment-manager", () => ({
  deploymentManager: {
    getContractCodeHash: jest.fn(() => `0x${"66".repeat(32)}`),
    getCurrentNetwork: jest.fn(() => "testnet"),
  },
}));

jest.mock("@/lib/ckb/claimable-pool", () => ({
  addClaimablePoolAssetCellDep: jest.fn(),
  emptyClaimablePointsSummary: jest.fn((claimantLockHash = LOCK_HASH) => ({
    cells: [],
    claimantLockHash,
    totalAmount: 0n,
  })),
  queryClaimablePointsPools: jest.fn(async () => ({
    cells: [{ amount: 100n, cell: { outPoint: { index: 0 } } }],
    claimantLockHash: LOCK_HASH,
    totalAmount: 100n,
  })),
  queryClaimableUdtPoolGroups: jest.fn(async () => []),
}));

jest.mock("@/lib/cache/query-cache", () => ({
  buildPointsBalanceCacheKey: jest.fn(() => "points-cache-key"),
  withPointsBalanceCache: jest.fn(async () => ({ value: 0n })),
}));

jest.mock("@/lib/pending-transactions", () => ({
  registerPendingTransaction: jest.fn(),
}));

jest.mock("@/lib/vellum/dids", () => ({
  listControlledDids: (...args: unknown[]) =>
    mockListControlledDids(...args),
}));

jest.mock("@/lib/vellum/quest-claim-queue", () => ({
  ...jest.requireActual("@/lib/vellum/quest-claim-queue"),
  registerQuestClaimIssuance: (...args: unknown[]) =>
    mockRegisterQuestClaimIssuance(...args),
}));

let mockPortableClaimsPaused = false;
jest.mock("@/lib/vellum/quest-claims", () => ({
  ...jest.requireActual("@/lib/vellum/quest-claims"),
  get PORTABLE_QUEST_CLAIMS_PAUSED() {
    return mockPortableClaimsPaused;
  },
}));

async function openPortableClaimDialog() {
  render(<PointsBalance />);
  const claimButton = await screen.findByRole("button", {
    name: /100 claimable/i,
  });
  await waitFor(() =>
    expect((claimButton as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(claimButton);
  return screen.findByRole("dialog", { name: "Portable quest claim" });
}

beforeAll(() => {
  Element.prototype.scrollIntoView = jest.fn();
});

afterAll(() => {
  Element.prototype.scrollIntoView = originalScrollIntoView;
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPortableClaimsPaused = false;
  mockClaimPointsBatch.mockResolvedValue(REWARD_TX_HASH);
  mockListControlledDids.mockResolvedValue([
    { did: DID, displayName: DISPLAY_NAME },
  ]);
});

test("a single discovered DID still requires portable claim consent", async () => {
  await openPortableClaimDialog();

  expect(screen.getByText(DISPLAY_NAME)).not.toBeNull();
  expect(screen.getByText("did:ckb:tlitp7j8…entity")).not.toBeNull();
  expect(screen.getByLabelText(DID).getAttribute("title")).toBe(DID);
  expect(screen.getByText(/public portable Claim Cell/)).not.toBeNull();
  expect(
    screen.getByRole("button", {
      name: "Claim rewards and issue portable claim",
    }),
  ).not.toBeNull();

  fireEvent.click(
    screen.getByRole("button", { name: "Claim rewards only" }),
  );

  await waitFor(() => expect(mockClaimPointsBatch).toHaveBeenCalledTimes(1));
  expect(mockRegisterQuestClaimIssuance).not.toHaveBeenCalled();
});

test("portable claim issuance starts only after the explicit issue action", async () => {
  await openPortableClaimDialog();

  fireEvent.click(
    screen.getByRole("button", {
      name: "Claim rewards and issue portable claim",
    }),
  );

  await waitFor(() =>
    expect(mockRegisterQuestClaimIssuance).toHaveBeenCalledWith(
      REWARD_TX_HASH,
      DID,
    ),
  );
});

test("multiple discovered DIDs still allow a rewards-only claim", async () => {
  mockListControlledDids.mockResolvedValue([
    { did: DID, displayName: DISPLAY_NAME },
    { did: SECOND_DID, displayName: "Second Builder" },
  ]);
  await openPortableClaimDialog();

  fireEvent.click(
    screen.getByRole("button", { name: "Claim rewards only" }),
  );

  await waitFor(() => expect(mockClaimPointsBatch).toHaveBeenCalledTimes(1));
  expect(mockRegisterQuestClaimIssuance).not.toHaveBeenCalled();
});

test("selecting a named identity submits its full DID", async () => {
  mockListControlledDids.mockResolvedValue([
    { did: DID, displayName: DISPLAY_NAME },
    { did: SECOND_DID, displayName: "Second Builder" },
  ]);
  await openPortableClaimDialog();

  fireEvent.keyDown(screen.getByRole("combobox"), { key: "ArrowDown" });
  fireEvent.click(
    await screen.findByRole("option", { name: new RegExp(SECOND_DID) }),
  );
  fireEvent.click(
    screen.getByRole("button", {
      name: "Claim rewards and issue portable claim",
    }),
  );

  await waitFor(() =>
    expect(mockRegisterQuestClaimIssuance).toHaveBeenCalledWith(
      REWARD_TX_HASH,
      SECOND_DID,
    ),
  );
});

test("an identity without a profile name falls back to its DID", async () => {
  mockListControlledDids.mockResolvedValue([{ did: DID }]);
  await openPortableClaimDialog();

  expect(screen.getByText("did:ckb:tlitp7j8…entity")).not.toBeNull();
  expect(screen.getByLabelText(DID).getAttribute("title")).toBe(DID);
  expect(screen.queryByText(DISPLAY_NAME)).toBeNull();
});

test("the temporary pause still lets users claim ordinary rewards", async () => {
  mockPortableClaimsPaused = true;
  render(<PointsBalance />);
  const claimButton = await screen.findByRole("button", {
    name: /100 claimable/i,
  });
  fireEvent.click(claimButton);

  await waitFor(() => expect(mockClaimPointsBatch).toHaveBeenCalledTimes(1));
  expect(mockListControlledDids).not.toHaveBeenCalled();
  expect(mockRegisterQuestClaimIssuance).not.toHaveBeenCalled();
});

test("manual recovery sends the original pair without a wallet or Points transaction", async () => {
  const original = global.fetch;
  const subjectDid = "did:ckb:tlitdhrdn7wdzmktk3kzhfua3ivpgiq2";
  const pair = { rewardClaimTxHash: REWARD_TX_HASH, subjectDid };
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify([
      {
        ...pair,
        status: "waiting",
        attempts: 50,
        nextAttemptAt: 0,
      },
    ]),
  );
  global.fetch = jest.fn().mockResolvedValue({
    ok: true,
    status: 200,
    headers: { get: () => null },
    json: async () => ({
      success: true,
      complete: true,
      status: "confirmed",
      claims: [{ transactionHash: `0x${"55".repeat(32)}`, outputIndex: 0 }],
    }),
  });
  try {
    render(
      <QuestClaimIssuanceProvider>
        <PointsBalance />
      </QuestClaimIssuanceProvider>,
    );
    const retry = await screen.findByRole("button", {
      name: "Retry portable claim",
    });
    expect(global.fetch).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(localStorage.getItem(STORAGE_KEY)).toBe("[]"));
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch).toHaveBeenCalledWith(
      "/api/vellum-quest-claim",
      expect.objectContaining({ method: "POST", body: JSON.stringify(pair) }),
    );
    expect(mockClaimPointsBatch).not.toHaveBeenCalled();
    expect(mockRegisterQuestClaimIssuance).not.toHaveBeenCalled();
    expect(mockListControlledDids).not.toHaveBeenCalled();
  } finally {
    global.fetch = original;
    localStorage.removeItem(STORAGE_KEY);
  }
});
