import { randomBytes } from "node:crypto";

import { ccc } from "@ckb-ccc/core";

import type { QuestClaimRequest } from "@/lib/vellum/quest-claims";
import {
  rpcUrl,
  trustedProtocolTypeHash,
  type QuestClaimEnvironment,
} from "./config";
import type { ClaimExecution } from "./execution";
import { broadcastPreparedQuestClaim, prepareQuestClaim } from "./issuer";
import { reconstructQuestCompletions } from "./provenance";
import { issueQuestClaims } from "./service";
import { NetlifyQuestClaimStore } from "./store";

export function createQuestClient(url: string, execution: ClaimExecution) {
  return new ccc.ClientPublicTestnet({
    url,
    fallbacks: [],
    maxConcurrent: 6,
    transport: {
      request: (payload) =>
        execution.measure(`rpc.${payload.method}`, async () => {
          const response = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
            signal: AbortSignal.any([
              execution.signal,
              AbortSignal.timeout(10_000),
            ]),
          });
          return response.json();
        }),
    },
  });
}

export function issueQuestClaimsFromEnvironment(
  request: QuestClaimRequest,
  execution: ClaimExecution,
  environment: QuestClaimEnvironment = process.env,
) {
  const protocolTypeHash = trustedProtocolTypeHash(environment);
  const client = createQuestClient(rpcUrl(environment), execution);
  return issueQuestClaims(request, environment, {
    broadcast: (...args) =>
      execution.measure("broadcast", () =>
        broadcastPreparedQuestClaim(...args),
      ),
    client,
    now: () => Math.floor(Date.now() / 1_000),
    prepare: (...args) =>
      execution.measure("prepare", () => prepareQuestClaim(...args, client)),
    reconstruct: (...args) =>
      execution.measure("provenance", () =>
        reconstructQuestCompletions(...args, protocolTypeHash, execution),
      ),
    store: new NetlifyQuestClaimStore(execution),
    token: () => randomBytes(32).toString("base64url"),
  });
}
