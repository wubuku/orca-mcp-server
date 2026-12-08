import crypto from "node:crypto";

export const AGENT_SESSION_ID_PATTERN = /^[A-Za-z0-9_-]{8,128}$/;
export const STRUCTURED_AGENT_ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
export const OPERATION_ID_PATTERN = /^\d{13}-[0-9a-f]{32}$/;
export const MAX_PROMPT_BYTES = 256 * 1024;
export const MAX_BLOCKS = 64;
export const MAX_RESPONSE_OPTION_ID_LENGTH = 512;
export const MAX_QUESTION_ANSWER_QUESTIONS = 4;
export const MAX_QUESTION_ANSWER_OPTIONS = 64;

export interface AgentSessionMutationEnvelope {
  sessionId: string;
  clientOperationId: string;
  expectedRuntimeFence: number | null;
  payloadFingerprint: string;
}

export interface SendTextBlock {
  type: "text";
  text: string;
}

export interface SendBody {
  kind: "message";
  role: "user";
  blocks: SendTextBlock[];
}

export interface QuestionAnswerInput {
  questionId: string;
  optionIds: string[];
  other?: string;
}

export function isAgentSessionId(value: unknown): value is string {
  return typeof value === "string" && AGENT_SESSION_ID_PATTERN.test(value);
}

export function isStructuredAgentId(value: unknown): value is string {
  return typeof value === "string" && STRUCTURED_AGENT_ID_PATTERN.test(value);
}

export function isIdentifier(value: unknown, maxLength = 512): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= maxLength &&
    value === value.trim()
  );
}

export function isDurableOperationId(value: unknown): value is string {
  return typeof value === "string" && OPERATION_ID_PATTERN.test(value);
}

/**
 * Mirrors Orca's `canonicalize()` in
 * `src/shared/agent-session/lifecycle/operations/structured-agent-session-mutation.ts`.
 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value ?? null);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalizeJson).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, entry]) => `${JSON.stringify(key)}:${canonicalizeJson(entry)}`)
    .join(",")}}`;
}

export function computePayloadFingerprint(input: {
  method: string;
  sessionId: string;
  fields: Record<string, unknown>;
}): string {
  const canonical = canonicalizeJson({
    method: input.method,
    sessionId: input.sessionId,
    fields: input.fields,
  });
  return crypto.createHash("sha256").update(canonical, "utf8").digest("hex");
}

export function createClientOperationId(
  randomUuid: () => string = () => crypto.randomUUID(),
  now: number = Date.now(),
): string {
  const timestamp = Math.trunc(now).toString();
  const entropy = randomUuid().replaceAll("-", "").toLowerCase();
  if (!/^\d{13}$/.test(timestamp) || !/^[0-9a-f]{32}$/.test(entropy)) {
    throw new Error("Unable to create a durable clientOperationId");
  }
  return `${timestamp}-${entropy}`;
}

export function buildSendBody(text: string): SendBody {
  if (typeof text !== "string" || text.length === 0) {
    throw new Error("Message text must be a non-empty string");
  }
  const blocks: SendTextBlock[] = [{ type: "text", text }];
  if (blocks.length < 1 || blocks.length > MAX_BLOCKS) {
    throw new Error(`SendBody blocks count must be between 1 and ${MAX_BLOCKS}`);
  }
  const byteLen = Buffer.byteLength(JSON.stringify(blocks), "utf8");
  if (byteLen > MAX_PROMPT_BYTES) {
    throw new Error(
      `Message body exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes (${byteLen} bytes)`,
    );
  }
  return {
    kind: "message",
    role: "user",
    blocks,
  };
}

export function buildCreateIntentParams(args: {
  sessionId?: string;
  worktree: string;
  agent: string;
  clientOperationId?: string;
  randomUuid?: () => string;
  now?: number;
}): {
  envelope: AgentSessionMutationEnvelope;
  worktree: string;
  agent: string;
} {
  const randomUuid = args.randomUuid ?? (() => crypto.randomUUID());
  const sessionId = args.sessionId ?? randomUuid();
  if (!isAgentSessionId(sessionId)) {
    throw new Error(
      `Invalid sessionId '${sessionId}': must match ${AGENT_SESSION_ID_PATTERN.source}`,
    );
  }
  if (!isIdentifier(args.worktree)) {
    throw new Error("Invalid worktree selector: must be a non-empty trimmed string");
  }
  if (!isStructuredAgentId(args.agent)) {
    throw new Error(
      `Invalid agent '${args.agent}': must match ${STRUCTURED_AGENT_ID_PATTERN.source}`,
    );
  }
  const clientOperationId =
    args.clientOperationId ?? createClientOperationId(randomUuid, args.now);
  if (!isDurableOperationId(clientOperationId)) {
    throw new Error(
      `Invalid clientOperationId '${clientOperationId}': expected <13-digit-ms>-<32-hex>`,
    );
  }

  // Matches `structuredAgentSessionCreateFingerprint` fixed field set.
  const payloadFingerprint = computePayloadFingerprint({
    method: "agentSession.create",
    sessionId,
    fields: {
      worktree: args.worktree,
      agent: args.agent,
      resumeFrom: undefined,
      forkFrom: undefined,
      tabId: undefined,
      firstMessage: undefined,
      optionsMode: undefined,
      options: undefined,
    },
  });

  return {
    envelope: {
      sessionId,
      clientOperationId,
      expectedRuntimeFence: null,
      payloadFingerprint,
    },
    worktree: args.worktree,
    agent: args.agent,
  };
}

export function buildSendParams(args: {
  sessionId: string;
  expectedRuntimeFence: number;
  text: string;
  clientOperationId?: string;
  randomUuid?: () => string;
  now?: number;
}): {
  envelope: AgentSessionMutationEnvelope;
  body: SendBody;
} {
  if (!isAgentSessionId(args.sessionId)) {
    throw new Error(
      `Invalid sessionId '${args.sessionId}': must match ${AGENT_SESSION_ID_PATTERN.source}`,
    );
  }
  if (!Number.isInteger(args.expectedRuntimeFence) || args.expectedRuntimeFence <= 0) {
    throw new Error("expectedRuntimeFence must be a positive integer");
  }
  const clientOperationId =
    args.clientOperationId ?? createClientOperationId(args.randomUuid, args.now);
  if (!isDurableOperationId(clientOperationId)) {
    throw new Error(
      `Invalid clientOperationId '${clientOperationId}': expected <13-digit-ms>-<32-hex>`,
    );
  }

  const body = buildSendBody(args.text);
  const payloadFingerprint = computePayloadFingerprint({
    method: "agentSession.send",
    sessionId: args.sessionId,
    fields: { body },
  });

  return {
    envelope: {
      sessionId: args.sessionId,
      clientOperationId,
      expectedRuntimeFence: args.expectedRuntimeFence,
      payloadFingerprint,
    },
    body,
  };
}

export function buildRespondToApprovalParams(args: {
  sessionId: string;
  expectedRuntimeFence: number;
  itemId: string;
  expectedRevision: number;
  optionId: string;
  clientOperationId?: string;
  randomUuid?: () => string;
  now?: number;
}): {
  envelope: AgentSessionMutationEnvelope;
  itemId: string;
  expectedRevision: number;
  optionId: string;
} {
  if (!isAgentSessionId(args.sessionId)) {
    throw new Error(`Invalid sessionId '${args.sessionId}'`);
  }
  if (!Number.isInteger(args.expectedRuntimeFence) || args.expectedRuntimeFence <= 0) {
    throw new Error("expectedRuntimeFence must be a positive integer");
  }
  if (!isIdentifier(args.itemId)) {
    throw new Error("Invalid itemId");
  }
  if (!Number.isInteger(args.expectedRevision) || args.expectedRevision <= 0) {
    throw new Error("expectedRevision must be a positive integer");
  }
  if (!isIdentifier(args.optionId, MAX_RESPONSE_OPTION_ID_LENGTH)) {
    throw new Error("Invalid optionId");
  }
  const clientOperationId =
    args.clientOperationId ?? createClientOperationId(args.randomUuid, args.now);
  if (!isDurableOperationId(clientOperationId)) {
    throw new Error(`Invalid clientOperationId '${clientOperationId}'`);
  }

  // Host computes fingerprint with method = 'agentSession.respondTo:approval'.
  const payloadFingerprint = computePayloadFingerprint({
    method: "agentSession.respondTo:approval",
    sessionId: args.sessionId,
    fields: {
      itemId: args.itemId,
      expectedRevision: args.expectedRevision,
      optionId: args.optionId,
    },
  });

  return {
    envelope: {
      sessionId: args.sessionId,
      clientOperationId,
      expectedRuntimeFence: args.expectedRuntimeFence,
      payloadFingerprint,
    },
    itemId: args.itemId,
    expectedRevision: args.expectedRevision,
    optionId: args.optionId,
  };
}

export function buildRespondToQuestionParams(args: {
  sessionId: string;
  expectedRuntimeFence: number;
  itemId: string;
  expectedRevision: number;
  optionId?: string;
  answers?: QuestionAnswerInput[];
  clientOperationId?: string;
  randomUuid?: () => string;
  now?: number;
}): {
  envelope: AgentSessionMutationEnvelope;
  itemId: string;
  expectedRevision: number;
  optionId?: string;
  answers?: QuestionAnswerInput[];
} {
  if (!isAgentSessionId(args.sessionId)) {
    throw new Error(`Invalid sessionId '${args.sessionId}'`);
  }
  if (!Number.isInteger(args.expectedRuntimeFence) || args.expectedRuntimeFence <= 0) {
    throw new Error("expectedRuntimeFence must be a positive integer");
  }
  if (!isIdentifier(args.itemId)) {
    throw new Error("Invalid itemId");
  }
  if (!Number.isInteger(args.expectedRevision) || args.expectedRevision <= 0) {
    throw new Error("expectedRevision must be a positive integer");
  }

  const hasOptionId = args.optionId !== undefined;
  const hasAnswers = args.answers !== undefined;
  if (hasOptionId === hasAnswers) {
    throw new Error("Provide exactly one of 'optionId' or 'answers' for question responses");
  }

  if (hasOptionId && !isIdentifier(args.optionId, MAX_RESPONSE_OPTION_ID_LENGTH)) {
    throw new Error("Invalid optionId");
  }

  if (hasAnswers) {
    if (
      !Array.isArray(args.answers) ||
      args.answers.length < 1 ||
      args.answers.length > MAX_QUESTION_ANSWER_QUESTIONS
    ) {
      throw new Error(
        `'answers' must be an array of 1..${MAX_QUESTION_ANSWER_QUESTIONS} question answers`,
      );
    }
    for (const answer of args.answers) {
      if (
        !answer ||
        typeof answer !== "object" ||
        typeof answer.questionId !== "string" ||
        answer.questionId.length < 1 ||
        answer.questionId.length > MAX_RESPONSE_OPTION_ID_LENGTH
      ) {
        throw new Error("Each answer must include a valid non-empty questionId");
      }
      if (
        !Array.isArray(answer.optionIds) ||
        answer.optionIds.length > MAX_QUESTION_ANSWER_OPTIONS ||
        !answer.optionIds.every((id) => isIdentifier(id, MAX_RESPONSE_OPTION_ID_LENGTH))
      ) {
        throw new Error("Each answer.optionIds must be an array of valid option IDs");
      }
      if (answer.other !== undefined && typeof answer.other !== "string") {
        throw new Error("answer.other must be a string if provided");
      }
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(args.answers), "utf8");
    if (serializedBytes > MAX_PROMPT_BYTES) {
      throw new Error(`answers payload exceeds ${MAX_PROMPT_BYTES} UTF-8 bytes`);
    }
  }

  const clientOperationId =
    args.clientOperationId ?? createClientOperationId(args.randomUuid, args.now);
  if (!isDurableOperationId(clientOperationId)) {
    throw new Error(`Invalid clientOperationId '${clientOperationId}'`);
  }

  const fields: Record<string, unknown> = {
    itemId: args.itemId,
    expectedRevision: args.expectedRevision,
    ...(hasOptionId ? { optionId: args.optionId } : {}),
    ...(hasAnswers ? { answers: args.answers } : {}),
  };

  // Host computes fingerprint with method = 'agentSession.respondTo:question'.
  const payloadFingerprint = computePayloadFingerprint({
    method: "agentSession.respondTo:question",
    sessionId: args.sessionId,
    fields,
  });

  return {
    envelope: {
      sessionId: args.sessionId,
      clientOperationId,
      expectedRuntimeFence: args.expectedRuntimeFence,
      payloadFingerprint,
    },
    itemId: args.itemId,
    expectedRevision: args.expectedRevision,
    ...(hasOptionId ? { optionId: args.optionId } : {}),
    ...(hasAnswers ? { answers: args.answers } : {}),
  };
}
