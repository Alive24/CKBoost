import { act, fireEvent, render, screen } from "@testing-library/react";

import { registerQuestClaimIssuance } from "@/lib/vellum/quest-claim-queue";
import {
  CLIENT_TIMEOUT_MS,
  STORAGE_KEY,
} from "@/lib/vellum/quest-claim-retries";
import {
  QuestClaimIssuanceProvider,
  useQuestClaimQueue,
} from "./quest-claim-issuance-provider";

let mockPaused = false;
const mockToast = jest.fn();
jest.mock("@/components/ui/use-toast", () => ({
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/vellum/quest-claims", () => ({
  ...jest.requireActual("@/lib/vellum/quest-claims"),
  get PORTABLE_QUEST_CLAIMS_PAUSED() {
    return mockPaused;
  },
}));

const hash = `0x${"44".repeat(32)}`;
const did = "did:ckb:tlitdhrdn7wdzmktk3kzhfua3ivpgiq2";
const originalFetch = global.fetch;
const post = jest.fn();
const success = {
  success: true,
  complete: true,
  status: "confirmed",
  claims: [{ transactionHash: `0x${"88".repeat(32)}`, outputIndex: 0 }],
};
const pending = { success: true, complete: false, status: "pending" };

function result(status: number, body: unknown, retryAfter?: string) {
  return {
    status,
    ok: status >= 200 && status < 300,
    json: async () => body,
    headers: { get: () => retryAfter },
  };
}

function Controls() {
  const { paused, retry } = useQuestClaimQueue();
  if (paused) return <span>Paused</span>;
  return retry ? <button onClick={retry}>Retry</button> : null;
}

function mount() {
  return render(
    <QuestClaimIssuanceProvider>
      <Controls />
    </QuestClaimIssuanceProvider>,
  );
}

function saved() {
  return JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "[]");
}

async function advance(ms: number) {
  await act(async () => {
    await jest.advanceTimersByTimeAsync(ms);
  });
}

async function queue() {
  await act(async () => registerQuestClaimIssuance(hash, did));
}

beforeEach(() => {
  jest.useFakeTimers();
  jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
  mockPaused = false;
  global.fetch = post.mockReset();
});

afterEach(() => {
  localStorage.clear();
  jest.useRealTimers();
  global.fetch = originalFetch;
});

test("bounds repeated gateway failures across reloads and allows one manual attempt", async () => {
  post.mockResolvedValue(result(504, null));
  const first = mount();
  await queue();
  await queue();
  expect(post).toHaveBeenCalledTimes(1);
  await advance(10_000);
  first.unmount();
  const second = mount();
  for (const [index, wait] of [5_000, 30_000, 60_000, 120_000].entries()) {
    await advance(wait - 1);
    expect(post).toHaveBeenCalledTimes(index + 1);
    await advance(1);
    expect(post).toHaveBeenCalledTimes(index + 2);
  }
  expect(saved()[0]).toMatchObject({ attempts: 5, status: "manual" });
  second.unmount();
  mount();
  await advance(86_400_000);
  expect(post).toHaveBeenCalledTimes(5);
  await act(async () => {
    fireEvent.click(screen.getByText("Retry"));
  });
  await advance(86_400_000);
  expect(post).toHaveBeenCalledTimes(6);
  expect(saved()[0]).toMatchObject({ attempts: 6, status: "manual" });
  expect(JSON.parse(post.mock.calls[5][1].body)).toEqual({
    rewardClaimTxHash: hash,
    subjectDid: did,
  });
});

test("respects HTTP dates, delta seconds and longer body hints until confirmation", async () => {
  post
    .mockResolvedValueOnce(
      result(
        202,
        { ...pending, retryAfterSeconds: 15 },
        new Date(Date.now() + 90_000).toUTCString(),
      ),
    )
    .mockResolvedValueOnce(
      result(503, { success: false, retryAfterSeconds: 400 }, "45"),
    )
    .mockResolvedValueOnce(result(429, null, "120"))
    .mockResolvedValueOnce(result(200, success));
  mount();
  await queue();
  for (const [i, delay] of [90_000, 400_000, 120_000].entries()) {
    await advance(delay - 1);
    expect(post).toHaveBeenCalledTimes(i + 1);
    await advance(1);
  }
  expect(post).toHaveBeenCalledTimes(4);
  expect(saved()).toEqual([]);
});

test("reserves in-flight attempts and stops even when every fetch hangs", async () => {
  post.mockImplementation(
    (_, { signal }) =>
      new Promise((_, reject) => {
        signal.addEventListener("abort", () => reject(new Error("timeout")));
      }),
  );
  const page = mount();
  await queue();
  expect(saved()[0]).toMatchObject({ status: "issuing", attempts: 1 });
  for (const wait of [15_000, 30_000, 60_000, 120_000]) {
    await advance(CLIENT_TIMEOUT_MS);
    await advance(wait);
  }
  await advance(CLIENT_TIMEOUT_MS);
  page.unmount();
  mount();
  await advance(86_400_000);
  expect(saved()[0]).toMatchObject({ status: "manual", attempts: 5 });
  expect(post).toHaveBeenCalledTimes(5);
});

test("honors an in-flight reservation after reload even at the limit", async () => {
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify([
      {
        rewardClaimTxHash: hash,
        subjectDid: did,
        status: "issuing",
        attempts: 5,
        nextAttemptAt: Date.now() + 60_000,
      },
    ]),
  );
  mount();
  await advance(59_999);
  expect(screen.queryByText("Retry")).toBeNull();
  await advance(1);
  expect(screen.getByText("Retry")).toBeTruthy();
  expect(post).not.toHaveBeenCalled();
});

test("stops the whole queue on a server pause and keeps the previous attempt count", async () => {
  post.mockResolvedValue(
    result(503, { success: false, error: "portable_claims_paused" }, "300"),
  );
  const page = mount();
  await queue();
  await act(async () =>
    registerQuestClaimIssuance(`0x${"22".repeat(32)}`, did),
  );
  expect(saved()).toContainEqual(
    expect.objectContaining({ status: "paused", attempts: 0 }),
  );
  expect(saved()).toHaveLength(2);
  page.unmount();
  mount();
  expect(screen.getByText("Paused")).toBeTruthy();
  await advance(86_400_000);
  expect(post).toHaveBeenCalledTimes(1);
  expect(saved()).toHaveLength(2);
});

test("a paused build preserves the queue and resumes only on an enabled build", async () => {
  const entry = JSON.stringify([
    {
      rewardClaimTxHash: hash,
      subjectDid: did,
      attempts: 1,
      status: "waiting",
      nextAttemptAt: 0,
    },
  ]);
  localStorage.setItem(STORAGE_KEY, entry);
  mockPaused = true;
  const page = mount();
  await advance(86_400_000);
  expect(post).not.toHaveBeenCalled();
  expect(localStorage.getItem(STORAGE_KEY)).toBe(entry);
  page.unmount();
  mockPaused = false;
  post.mockResolvedValue(result(200, success));
  mount();
  await advance(0);
  expect(post).toHaveBeenCalledTimes(1);
  expect(saved()).toEqual([]);
});

test("drops terminal errors without polling or retrying an invalid record", async () => {
  post.mockResolvedValue(
    result(409, { success: false, error: "completion_already_bound" }),
  );
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify([null, { status: "waiting", subjectDid: "invalid" }]),
  );
  mount();
  await queue();
  await advance(86_400_000);
  expect(post).toHaveBeenCalledTimes(1);
  expect(saved()).toEqual([]);
});

test.each([true, false])(
  "exhausted claims win over duplicate entries (first %s)",
  async (first) => {
    const entry = {
      rewardClaimTxHash: hash,
      subjectDid: did,
      nextAttemptAt: 0,
      status: "waiting",
    };
    const entries = [
      { ...entry, attempts: 8 },
      { ...entry, attempts: 0 },
    ];
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify(first ? entries : entries.reverse()),
    );
    mount();
    await advance(86_400_000);
    expect(post).not.toHaveBeenCalled();
    expect(screen.getByText("Retry")).toBeTruthy();
  },
);

test("does not spend requests on reload when a retry cannot be persisted", async () => {
  const entry = {
    rewardClaimTxHash: hash,
    subjectDid: did,
    attempts: 1,
    nextAttemptAt: 0,
    status: "waiting",
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify([entry]));
  const save = jest
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
  try {
    post.mockResolvedValue(result(504, null));
    const page = mount();
    await advance(0);
    page.unmount();
    mount();
    await advance(0);
    expect(post).not.toHaveBeenCalled();
    save.mockRestore();
    await act(async () => {
      fireEvent.click(screen.getByText("Retry"));
    });
    await advance(86_400_000);
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Retry")).toBeTruthy();
  } finally {
    save.mockRestore();
  }
});

test("a failing manual retry does not permanently hide the next claim", async () => {
  const second = `0x${"23".repeat(32)}`;
  localStorage.setItem(
    STORAGE_KEY,
    JSON.stringify(
      [hash, second].map((rewardClaimTxHash) => ({
        rewardClaimTxHash,
        subjectDid: did,
        attempts: 5,
        nextAttemptAt: 0,
        status: "manual",
      })),
    ),
  );
  post.mockResolvedValue(result(504, null));
  mount();
  for (const expected of [hash, second]) {
    await act(async () => {
      fireEvent.click(screen.getByText("Retry"));
    });
    expect(JSON.parse(post.mock.lastCall[1].body).rewardClaimTxHash).toBe(
      expected,
    );
  }
  expect(post).toHaveBeenCalledTimes(2);
});

test("an empty confirmation cannot discard a pending claim", async () => {
  post.mockResolvedValue(
    result(200, { ...success, status: "confirmed", claims: [] }),
  );
  mount();
  await queue();
  expect(saved()[0]).toMatchObject({ status: "waiting", attempts: 1 });
});

test("two tabs sharing the last attempt only post once", async () => {
  const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
  const request = jest.fn((key, edit) => {
    expect(key).toBe(STORAGE_KEY);
    return Promise.resolve().then(edit);
  });
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request },
  });
  try {
    localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify([
        {
          rewardClaimTxHash: hash,
          subjectDid: did,
          attempts: 4,
          nextAttemptAt: 0,
          status: "waiting",
        },
      ]),
    );
    post.mockResolvedValue(result(504, null));
    mount();
    mount();
    await advance(0);
    expect(request).toHaveBeenCalledWith(STORAGE_KEY, expect.any(Function));
    expect(post).toHaveBeenCalledTimes(1);
    expect(saved()[0]).toMatchObject({ status: "manual", attempts: 5 });
  } finally {
    if (descriptor) Object.defineProperty(navigator, "locks", descriptor);
    else Reflect.deleteProperty(navigator, "locks");
  }
});

test("a new claim with unavailable storage explains how to recover in this tab", async () => {
  const save = jest
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw new DOMException("Storage unavailable", "SecurityError");
    });
  try {
    mockToast.mockClear();
    mount();
    await queue();
    expect(post).not.toHaveBeenCalled();
    expect(mockToast).toHaveBeenCalledWith(
      expect.objectContaining({
        description: expect.stringContaining("before leaving this page"),
      }),
    );
    post.mockResolvedValue(result(200, success));
    await act(async () => {
      fireEvent.click(screen.getByText("Retry"));
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("Retry")).toBeNull();
  } finally {
    save.mockRestore();
  }
});

test.each(["storage event", "lock acquisition"])(
  "manual recovery keeps the other tab's claim and schedule after %s",
  async (when) => {
    const other = {
      rewardClaimTxHash: `0x${"77".repeat(32)}`,
      subjectDid: did,
      attempts: 3,
      createdAt: Date.now() - 90_000,
      nextAttemptAt: Date.now() + 60_000,
      status: "waiting",
    };
    mount();
    post.mockResolvedValue(result(200, success));
    const save = jest
      .spyOn(Storage.prototype, "setItem")
      .mockImplementationOnce(() => {
        throw new DOMException("Storage full", "QuotaExceededError");
      });
    try {
      await queue();
    } finally {
      save.mockRestore();
    }
    expect(post).not.toHaveBeenCalled();
    const newValue = JSON.stringify([other]);
    const descriptor = Object.getOwnPropertyDescriptor(navigator, "locks");
    if (when === "storage event") {
      localStorage.setItem(STORAGE_KEY, newValue);
      act(() => {
        window.dispatchEvent(
          new StorageEvent("storage", { key: STORAGE_KEY, newValue }),
        );
      });
    } else {
      Object.defineProperty(navigator, "locks", {
        configurable: true,
        value: {
          request: async (key: string, edit: () => unknown) => {
            if (localStorage.getItem(key) === null)
              localStorage.setItem(key, newValue);
            return edit();
          },
        },
      });
    }
    try {
      await act(async () => {
        fireEvent.click(screen.getByText("Retry"));
      });
    } finally {
      if (descriptor) Object.defineProperty(navigator, "locks", descriptor);
      else Reflect.deleteProperty(navigator, "locks");
    }
    await advance(59_999);
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0][1].body)).toEqual({
      rewardClaimTxHash: hash,
      subjectDid: did,
    });
    expect(saved()).toEqual([other]);
    await advance(1);
    expect(post).toHaveBeenCalledTimes(2);
    expect(JSON.parse(post.mock.calls[1][1].body).rewardClaimTxHash).toBe(
      other.rewardClaimTxHash,
    );
    expect(saved()).toEqual([]);
  },
);

test("recovery does not restore a claim another tab removed", async () => {
  const previous = {
    rewardClaimTxHash: hash,
    subjectDid: did,
    attempts: 1,
    nextAttemptAt: 0,
    status: "waiting",
  };
  localStorage.setItem(STORAGE_KEY, JSON.stringify([previous]));
  const save = jest
    .spyOn(Storage.prototype, "setItem")
    .mockImplementationOnce(() => {
      throw new DOMException("Storage full", "QuotaExceededError");
    });
  try {
    mount();
    await advance(0);
  } finally {
    save.mockRestore();
  }
  expect(screen.getByText("Retry")).toBeTruthy();
  localStorage.setItem(STORAGE_KEY, "[]");
  await act(async () => {
    fireEvent.click(screen.getByText("Retry"));
  });
  expect(screen.queryByText("Retry")).toBeNull();
  expect(post).not.toHaveBeenCalled();
  expect(saved()).toEqual([]);
});
