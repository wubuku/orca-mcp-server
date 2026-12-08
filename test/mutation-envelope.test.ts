import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  buildCreateIntentParams,
  buildRespondToApprovalParams,
  buildRespondToQuestionParams,
  buildSendBody,
  buildSendParams,
  canonicalizeJson,
  computePayloadFingerprint,
  createClientOperationId,
  MAX_PROMPT_BYTES,
  OPERATION_ID_PATTERN,
} from "../src/mutation-envelope.ts";

const FIXED_UUID = () => "12345678-9abc-def0-1234-56789abcdef0";
const FIXED_NOW = 1_733_600_000_000;

describe("mutation-envelope", () => {
  it("canonicalizes objects with sorted keys and drops undefined fields", () => {
    const out = canonicalizeJson({ b: 2, a: 1, c: undefined, nested: { y: true, x: null } });
    assert.equal(out, '{"a":1,"b":2,"nested":{"x":null,"y":true}}');
  });

  it("generates durable operation IDs in <13-digit-ms>-<32-hex> format", () => {
    const opId = createClientOperationId(FIXED_UUID, FIXED_NOW);
    assert.equal(opId, "1733600000000-123456789abcdef0123456789abcdef0");
    assert.match(opId, OPERATION_ID_PATTERN);
  });

  it("produces deterministic create-intent envelope with null fence and fixed field set", () => {
    const first = buildCreateIntentParams({
      sessionId: "sess-12345678",
      worktree: "wt-main",
      agent: "claude",
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });
    const second = buildCreateIntentParams({
      sessionId: "sess-12345678",
      worktree: "wt-main",
      agent: "claude",
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });

    assert.equal(first.envelope.expectedRuntimeFence, null);
    assert.equal(first.envelope.payloadFingerprint, second.envelope.payloadFingerprint);
    assert.equal(
      first.envelope.payloadFingerprint,
      computePayloadFingerprint({
        method: "agentSession.create",
        sessionId: "sess-12345678",
        fields: { worktree: "wt-main", agent: "claude" },
      }),
    );
  });

  it("produces deterministic send envelope and enforces 256 KB blocks limit", () => {
    const params = buildSendParams({
      sessionId: "sess-12345678",
      expectedRuntimeFence: 3,
      text: "Run the test suite",
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });
    assert.equal(params.envelope.expectedRuntimeFence, 3);
    assert.equal(params.body.kind, "message");
    assert.equal(params.body.role, "user");
    assert.deepEqual(params.body.blocks, [{ type: "text", text: "Run the test suite" }]);
    assert.equal(
      params.envelope.payloadFingerprint,
      computePayloadFingerprint({
        method: "agentSession.send",
        sessionId: "sess-12345678",
        fields: { body: params.body },
      }),
    );

    const oversized = "a".repeat(MAX_PROMPT_BYTES + 1);
    assert.throws(() => buildSendBody(oversized), /exceeds 262144 UTF-8 bytes/);
  });

  it("uses host fingerprint method 'agentSession.respondTo:approval' for approvals", () => {
    const params = buildRespondToApprovalParams({
      sessionId: "sess-12345678",
      expectedRuntimeFence: 2,
      itemId: "item-99",
      expectedRevision: 1,
      optionId: "allow_once",
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });
    assert.equal(
      params.envelope.payloadFingerprint,
      computePayloadFingerprint({
        method: "agentSession.respondTo:approval",
        sessionId: "sess-12345678",
        fields: { itemId: "item-99", expectedRevision: 1, optionId: "allow_once" },
      }),
    );
  });

  it("uses host fingerprint method 'agentSession.respondTo:question' and enforces optionId/answers XOR", () => {
    const withOption = buildRespondToQuestionParams({
      sessionId: "sess-12345678",
      expectedRuntimeFence: 2,
      itemId: "item-100",
      expectedRevision: 2,
      optionId: "opt-a",
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });
    assert.equal(
      withOption.envelope.payloadFingerprint,
      computePayloadFingerprint({
        method: "agentSession.respondTo:question",
        sessionId: "sess-12345678",
        fields: { itemId: "item-100", expectedRevision: 2, optionId: "opt-a" },
      }),
    );

    const answers = [{ questionId: "q1", optionIds: ["opt-1"], other: "custom" }];
    const withAnswers = buildRespondToQuestionParams({
      sessionId: "sess-12345678",
      expectedRuntimeFence: 2,
      itemId: "item-100",
      expectedRevision: 2,
      answers,
      randomUuid: FIXED_UUID,
      now: FIXED_NOW,
    });
    assert.equal(
      withAnswers.envelope.payloadFingerprint,
      computePayloadFingerprint({
        method: "agentSession.respondTo:question",
        sessionId: "sess-12345678",
        fields: { itemId: "item-100", expectedRevision: 2, answers },
      }),
    );

    // Neither provided -> reject
    assert.throws(
      () =>
        buildRespondToQuestionParams({
          sessionId: "sess-12345678",
          expectedRuntimeFence: 2,
          itemId: "item-100",
          expectedRevision: 2,
        }),
      /exactly one/,
    );

    // Both provided -> reject
    assert.throws(
      () =>
        buildRespondToQuestionParams({
          sessionId: "sess-12345678",
          expectedRuntimeFence: 2,
          itemId: "item-100",
          expectedRevision: 2,
          optionId: "opt-a",
          answers,
        }),
      /exactly one/,
    );
  });
});
