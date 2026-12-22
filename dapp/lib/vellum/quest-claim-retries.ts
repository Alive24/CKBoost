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

export function readQueue(): QueueRecord[] {
  try {
    const value = window.localStorage.getItem(STORAGE_KEY);
    if (!value) return [];
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    const records: QueueRecord[] = [];
    const seen = new Set<string>();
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
        if (seen.has(request.rewardClaimTxHash)) continue;
        seen.add(request.rewardClaimTxHash);
        const attempts =
          Number.isSafeInteger(item.attempts) && item.attempts >= 0
            ? item.attempts
            : 0;
        const nextAttemptAt = Number.isFinite(item.nextAttemptAt)
          ? item.nextAttemptAt
          : 0;
        const paused = item.status === "paused" && nextAttemptAt > Date.now();
        records.push({
          ...request,
          attempts,
          nextAttemptAt,
          createdAt: item.createdAt || Date.now(),
          status: paused
            ? "paused"
            : attempts >= MAX_ATTEMPTS || item.status === "manual"
              ? "manual"
              : "waiting",
        });
      } catch {
        // A corrupt entry must not hide other pending rewards.
      }
    }
    return records;
  } catch {
    return [];
  }
}
