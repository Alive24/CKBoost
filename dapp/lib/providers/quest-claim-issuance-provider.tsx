"use client";

import React from "react";

import { useToast } from "@/components/ui/use-toast";
import {
  PORTABLE_QUEST_CLAIMS_PAUSED,
  QUEST_CLAIM_API_PATH,
  shouldRetryQuestClaimResponse,
  type QuestClaimResponse,
} from "@/lib/vellum/quest-claims";
import { setQuestClaimQueueRegistrar } from "@/lib/vellum/quest-claim-queue";
import {
  backoffMs,
  CLIENT_TIMEOUT_MS,
  MAX_ATTEMPTS,
  readQueue,
  retryDelayMs,
  STORAGE_KEY,
  type QueueRecord,
} from "@/lib/vellum/quest-claim-retries";

type PendingEdit = {
  before?: QueueRecord;
  after?: QueueRecord;
};

const ClaimQueueContext = React.createContext<{
  paused: boolean;
  manual?: QueueRecord;
  retry?: () => void;
}>({ paused: false });

export function useQuestClaimQueue() {
  const queue = React.useContext(ClaimQueueContext);
  return { ...queue, paused: PORTABLE_QUEST_CLAIMS_PAUSED || queue.paused };
}

async function responseBody(response: Response): Promise<QuestClaimResponse> {
  try {
    const body = await response.json();
    if (typeof body?.success === "boolean") return body;
  } catch {
    // The gateway may return HTML instead of JSON on timeout.
  }
  return {
    success: false,
    error: "invalid_response",
    message: "The Claim Cell issuer returned an invalid response.",
  };
}

export function QuestClaimIssuanceProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const { toast } = useToast();
  const [records, setRecords] = React.useState<QueueRecord[]>([]);
  const [paused, setPaused] = React.useState(false);
  const processing = React.useRef(false);
  const pending = React.useRef(new Map<string, PendingEdit>());

  const current = React.useCallback(() => {
    const saved = readQueue();
    const items = new Map(saved?.map((item) => [item.rewardClaimTxHash, item]));
    for (const [hash, { before, after }] of pending.current) {
      const stored = items.get(hash);
      // A newer reservation or removal in another tab takes precedence.
      if (
        saved &&
        (stored?.subjectDid !== before?.subjectDid ||
          stored?.attempts !== before?.attempts ||
          stored?.nextAttemptAt !== before?.nextAttemptAt ||
          stored?.status !== before?.status)
      ) {
        pending.current.delete(hash);
        continue;
      }
      items.delete(hash);
      if (after) items.set(hash, after);
    }
    return { queue: [...items.values()], readable: saved !== null };
  }, []);

  const updateRecords = React.useCallback(
    async (
      hash: string,
      update: (queue: QueueRecord[]) => QueueRecord[] | undefined,
    ) => {
      const edit = () => {
        const { queue, readable } = current();
        const next = update(queue);
        if (!next) {
          setRecords(queue);
          return "skipped" as const;
        }
        try {
          if (!readable) throw new Error("Cannot read the saved claim queue.");
          window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
          pending.current.clear();
        } catch {
          const matches = (item: QueueRecord) =>
            item.rewardClaimTxHash === hash;
          const change = pending.current.get(hash) ?? {
            before: queue.find(matches),
          };
          const item = next.find(matches);
          if (item && item.status !== "paused" && !pending.current.size) {
            toast({
              title: "Portable claim needs a manual retry",
              description:
                "Browser storage is unavailable. Retry next to Points before leaving this page.",
            });
          }
          change.after =
            item && item.status !== "paused"
              ? {
                  ...item,
                  status: "manual",
                  nextAttemptAt:
                    item.status === "issuing" ? 0 : item.nextAttemptAt,
                }
              : item;
          pending.current.set(hash, change);
          setRecords(current().queue);
          return "memory" as const;
        }
        setRecords(next);
        return "saved" as const;
      };
      // Release the cross-tab lock before making the request.
      try {
        if (navigator.locks)
          return await navigator.locks.request(STORAGE_KEY, edit);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
      }
      return edit();
    },
    [current, toast],
  );

  React.useEffect(() => {
    const sync = () => {
      const { queue } = current();
      setRecords(queue);
      if (queue.some((record) => record.status === "paused")) setPaused(true);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key === STORAGE_KEY || event.key === null) sync();
    };
    sync();
    window.addEventListener("storage", onStorage);
    setQuestClaimQueueRegistrar(({ rewardClaimTxHash, subjectDid }) => {
      const hash = rewardClaimTxHash.toLowerCase();
      void updateRecords(hash, (queue) =>
        queue.some((record) => record.rewardClaimTxHash === hash)
          ? queue
          : [
              ...queue,
              {
                rewardClaimTxHash: hash,
                subjectDid,
                attempts: 0,
                createdAt: Date.now(),
                nextAttemptAt: Date.now(),
                status: "waiting",
              },
            ],
      );
    });
    return () => {
      window.removeEventListener("storage", onStorage);
      setQuestClaimQueueRegistrar(null);
    };
  }, [current, updateRecords]);

  const processClaim = React.useCallback(
    async (candidate: QueueRecord) => {
      const { rewardClaimTxHash, subjectDid } = candidate;
      const isManual = candidate.status === "manual";
      const attempts = candidate.attempts + 1;
      const reservation = await updateRecords(rewardClaimTxHash, (queue) => {
        if (queue.some((item) => item.status === "paused")) {
          setPaused(true);
          return;
        }
        const stored = queue.find(
          (item) => item.rewardClaimTxHash === rewardClaimTxHash,
        );
        if (
          !stored ||
          stored.subjectDid !== subjectDid ||
          stored.attempts !== candidate.attempts ||
          stored.status !== candidate.status ||
          stored.nextAttemptAt > Date.now()
        )
          return;
        return queue.map((item) =>
          item !== stored
            ? item
            : {
                ...stored,
                attempts,
                status: isManual ? "manual" : "issuing",
                nextAttemptAt:
                  Date.now() + CLIENT_TIMEOUT_MS + backoffMs(attempts),
              },
        );
      });
      if (
        reservation === "skipped" ||
        (reservation === "memory" && !isManual)
      ) {
        return;
      }
      const finish = (next?: QueueRecord) =>
        updateRecords(rewardClaimTxHash, (items) => {
          const index = items.findIndex(
            (item) =>
              item.rewardClaimTxHash === rewardClaimTxHash &&
              item.subjectDid === subjectDid &&
              item.attempts === attempts,
          );
          if (index < 0) return;
          const others = items.filter((_, i) => i !== index);
          return next ? [...others, next] : others;
        });
      const controller = new AbortController();
      const timeout = window.setTimeout(
        () => controller.abort(),
        CLIENT_TIMEOUT_MS,
      );
      let delay = 0;
      try {
        const response = await fetch(QUEST_CLAIM_API_PATH, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ rewardClaimTxHash, subjectDid }),
          signal: controller.signal,
        });
        const body = await responseBody(response);
        delay = retryDelayMs(response, body);
        if (!body.success && body.error === "portable_claims_paused") {
          setPaused(true);
          await finish({
            ...candidate,
            status: "paused",
            nextAttemptAt: Date.now() + Math.max(delay, 300_000),
          });
          return;
        }
        if (
          response.status === 200 &&
          body.success &&
          body.complete === true &&
          body.status === "confirmed" &&
          Array.isArray(body.claims) &&
          body.claims.length > 0 &&
          body.claims.every(
            (claim) =>
              /^0x[0-9a-f]{64}$/.test(claim?.transactionHash) &&
              Number.isSafeInteger(claim.outputIndex) &&
              claim.outputIndex >= 0,
          )
        ) {
          await finish();
          toast({
            title: "Portable quest claim confirmed",
            description: `${body.claims.length} Claim Cell${body.claims.length === 1 ? "" : "s"} issued.`,
          });
          return;
        }
        if (
          !body.success &&
          !shouldRetryQuestClaimResponse(response.status, body)
        ) {
          await finish();
          toast({
            title: "Portable quest claim failed",
            description: body.message,
            variant: "destructive",
          });
          return;
        }
      } catch {
        // Network failures and browser timeouts use the same persisted budget.
      } finally {
        window.clearTimeout(timeout);
      }

      const manual = isManual || attempts >= MAX_ATTEMPTS;
      await finish({
        ...candidate,
        attempts,
        status: manual ? "manual" : "waiting",
        nextAttemptAt:
          Date.now() + Math.max(delay, manual ? 0 : backoffMs(attempts)),
      });
      if (manual) {
        toast({
          title: "Portable claim still pending",
          description:
            "Retry the portable claim next to Points. Your rewards will not be submitted again.",
        });
      }
    },
    [toast, updateRecords],
  );

  const [tick, wake] = React.useReducer((tick: number) => tick + 1, 0);
  const issue = React.useCallback(
    async (candidate: QueueRecord) => {
      if (processing.current || PORTABLE_QUEST_CLAIMS_PAUSED || paused) return;
      processing.current = true;
      try {
        await processClaim(candidate);
      } finally {
        processing.current = false;
        wake();
      }
    },
    [paused, processClaim],
  );

  React.useEffect(() => {
    if (PORTABLE_QUEST_CLAIMS_PAUSED || paused || processing.current) return;
    const now = Date.now();
    const next = records.find(
      (item) => item.status === "waiting" && item.nextAttemptAt <= now,
    );
    if (next) {
      void issue(next);
      return;
    }
    const due = records
      .map((item) => item.nextAttemptAt)
      .filter((at) => at > now);
    if (!due.length) return;
    const timer = window.setTimeout(
      wake,
      Math.min(2_147_483_647, Math.min(...due) - now),
    );
    return () => window.clearTimeout(timer);
  }, [issue, paused, records, tick]);

  const waitingForRetry = records.filter((item) => item.status === "manual");
  const ready = waitingForRetry.find(
    (item) => item.nextAttemptAt <= Date.now(),
  );
  const manual = ready ?? waitingForRetry[0];
  return (
    <ClaimQueueContext.Provider
      value={{
        paused,
        manual,
        retry:
          ready && !records.some((item) => item.status === "issuing")
            ? () => void issue(ready)
            : undefined,
      }}
    >
      {children}
    </ClaimQueueContext.Provider>
  );
}
