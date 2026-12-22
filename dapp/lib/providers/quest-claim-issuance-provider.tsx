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
  const memory = React.useRef<QueueRecord[] | null>(null);

  const current = React.useCallback(() => memory.current ?? readQueue(), []);
  const updateRecords = React.useCallback(
    (update: (queue: QueueRecord[]) => QueueRecord[]) => {
      const next = update(current());
      try {
        window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        memory.current = next;
      }
      setRecords(next);
    },
    [current],
  );

  React.useEffect(() => {
    const sync = () => {
      const queue = current();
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
      updateRecords((queue) =>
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

  const issue = React.useCallback(
    async (candidate: QueueRecord) => {
      if (processing.current || PORTABLE_QUEST_CLAIMS_PAUSED || paused) return;
      const { rewardClaimTxHash, subjectDid } = candidate;
      const queue = current();
      const stored = queue.find(
        (item) => item.rewardClaimTxHash === rewardClaimTxHash,
      );
      const suspended = queue.some((record) => record.status === "paused");
      if (
        suspended ||
        !stored ||
        stored.subjectDid !== subjectDid ||
        stored.attempts !== candidate.attempts ||
        stored.status !== candidate.status ||
        stored.nextAttemptAt > Date.now()
      ) {
        if (suspended) setPaused(true);
        setRecords(queue);
        return;
      }

      processing.current = true;
      const attempts = stored.attempts + 1;
      const replace = (next?: QueueRecord) =>
        updateRecords((items) =>
          items.flatMap((item) => {
            if (
              item.rewardClaimTxHash !== rewardClaimTxHash ||
              item.subjectDid !== subjectDid ||
              item.attempts > attempts
            )
              return [item];
            return next ? [next] : [];
          }),
        );
      // Reserve the attempt before sending so a reload cannot reset the budget.
      replace({
        ...stored,
        attempts,
        status: "issuing",
        nextAttemptAt: Date.now() + CLIENT_TIMEOUT_MS + backoffMs(attempts),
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
          replace({
            ...stored,
            status: "paused",
            nextAttemptAt: Date.now() + Math.max(delay, 300_000),
          });
          return;
        }
        if (
          response.status === 200 &&
          body.success &&
          body.complete === true &&
          Array.isArray(body.claims)
        ) {
          replace();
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
          replace();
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
        processing.current = false;
      }

      const manual = attempts >= MAX_ATTEMPTS;
      replace({
        ...stored,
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
    [current, paused, toast, updateRecords],
  );

  const [tick, wake] = React.useReducer((tick: number) => tick + 1, 0);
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
