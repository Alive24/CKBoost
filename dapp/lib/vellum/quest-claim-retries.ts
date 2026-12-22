import type { QuestClaimQueueRegistration } from "./quest-claim-queue";
import {
  parseQuestClaimRequest,
  type QuestClaimResponse,
} from "./quest-claims";

export const STORAGE_KEY = "ckboost:vellum-quest-claims";
export const MAX_ATTEMPTS = 5;
export const CLIENT_TIMEOUT_MS = 27_000;

export type QueueRecord = QuestClaimQueueRegistration & {
  attempts: number;
  createdAt: number;
  nextAttemptAt: number;
  status: "issuing" | "manual" | "paused" | "waiting";
};

export function backoffMs(attempts: number) {
  return Math.min(300_000, 15_000 * 2 ** (attempts - 1));
}

export function retryDelayMs(response: Response, body: QuestClaimResponse) {
  const header = response.headers.get("Retry-After")?.trim();
  const seconds = body.retryAfterSeconds;
  const requested =
    typeof seconds === "number" && Number.isFinite(seconds)
      ? seconds * 1000
      : 0;
  const headerDelay = !header
    ? 0
    : /^\d+$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header) - Date.now();
  return Math.min(
    8.64e15 - Date.now(),
    Math.max(0, requested, headerDelay || 0),
  );
}

export function readQueue(): QueueRecord[] | null {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    if (value === null) return [];
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return null;
    const records = new Map<string, QueueRecord>();
    for (const item of parsed) {
      if (
        !item ||
        !["waiting", "issuing", "manual", "paused"].includes(item.status)
      )
        continue;
      try {
        const request = parseQuestClaimRequest({
          rewardClaimTxHash: item.rewardClaimTxHash,
          subjectDid: item.subjectDid,
        });
        const existing = records.get(request.rewardClaimTxHash);
        const attempts = Math.max(
          existing?.attempts ?? 0,
          Number.isSafeInteger(item.attempts) ? item.attempts : 0,
        );
        const nextAttemptAt = Math.max(
          existing?.nextAttemptAt ?? 0,
          Number.isFinite(item.nextAttemptAt) ? item.nextAttemptAt : 0,
        );
        const paused =
          existing?.status === "paused" ||
          (item.status === "paused" && nextAttemptAt > Date.now());
        const manual =
          existing?.status === "manual" ||
          item.status === "manual" ||
          attempts >= MAX_ATTEMPTS ||
          (existing && existing.subjectDid !== request.subjectDid);
        records.set(request.rewardClaimTxHash, {
          ...(existing ?? request),
          attempts,
          nextAttemptAt,
          createdAt: existing?.createdAt ?? item.createdAt ?? Date.now(),
          status: paused ? "paused" : manual ? "manual" : "waiting",
        });
      } catch {
        // A corrupt entry must not hide other pending rewards.
      }
    }
    return [...records.values()];
  } catch {
    return null;
  }
}
