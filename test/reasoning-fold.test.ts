import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { budgetExhaustedFrame, budgetRetryGate, reasoningToContentTransform } from "../src/daemon/server";

function frame(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

async function run(frames: string[]): Promise<string> {
  const out: string[] = [];
  const tx = reasoningToContentTransform();
  const stream = Readable.from(frames).pipe(tx);
  for await (const chunk of stream) out.push(String(chunk));
  return out.join("");
}

const reasoningOnly = [
  frame({ id: "gen-1", model: "hy4-flash-free", choices: [{ index: 0, delta: { role: "assistant", reasoning: "thinking" } }] }),
  frame({ id: "gen-1", model: "hy4-flash-free", choices: [{ index: 0, delta: { role: "assistant", reasoning: " harder" } }] }),
];

test("a reasoning-only stream that hit the budget reports why, instead of folding a cut thought", async () => {
  const out = await run([
    ...reasoningOnly,
    frame({ id: "gen-1", model: "hy4-flash-free", choices: [{ index: 0, finish_reason: "length", delta: { role: "assistant", content: "" } }] }),
    "data: [DONE]\n\n",
  ]);
  assert.match(out, /reasoning_budget_exhausted/, "the caller is told the answer never started");
  assert.doesNotMatch(out, /"content":"thinking harder"/, "the truncated thought is not passed off as the answer");
});

test("the budget-exhausted frame names the model and the way out", () => {
  const body = budgetExhaustedFrame({ reasoning: "x".repeat(120), envelope: { id: "gen-1", model: "hy4-flash-free" } });
  assert.match(body, /hy4-flash-free/);
  assert.match(body, /raise max_tokens/);
  assert.match(body, /120 reasoning characters/);
});

test("a reasoning-only stream that stopped on its own is folded into content", async () => {
  const out = await run([
    ...reasoningOnly,
    frame({ id: "gen-1", model: "hy4-flash-free", choices: [{ index: 0, finish_reason: "stop", delta: { role: "assistant", content: "" } }] }),
    "data: [DONE]\n\n",
  ]);
  assert.match(out, /"content":"thinking harder"/, "the caller gets the only text the model produced");
  assert.doesNotMatch(out, /reasoning_budget_exhausted/);
});

test("a stream that already produced content is never folded", async () => {
  const out = await run([
    frame({ id: "gen-2", model: "big-pickle", choices: [{ index: 0, delta: { role: "assistant", content: "answer" } }] }),
    frame({ id: "gen-2", model: "big-pickle", choices: [{ index: 0, finish_reason: "length", delta: { role: "assistant", content: "" } }] }),
    "data: [DONE]\n\n",
  ]);
  assert.doesNotMatch(out, /reasoning_budget_exhausted/, "a cut answer is still an answer");
  assert.match(out, /"content":"answer"/);
});

const thinkingThen = (finish: string) => [
  frame({ id: "gen-2", model: "muse-ember-1.1-free", choices: [{ index: 0, delta: { role: "assistant", reasoning: "spending the budget" } }] }),
  frame({ id: "gen-2", model: "muse-ember-1.1-free", choices: [{ index: 0, delta: {}, finish_reason: finish }] }),
  frame({ id: "gen-2", model: "muse-ember-1.1-free", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2000 } }),
  "data: [DONE]\n\n",
];

async function gate(frames: string[], canRetry: boolean, retry: string[] | null): Promise<{ out: string; calls: number }> {
  let calls = 0;
  const gated = budgetRetryGate(Readable.from(frames), {
    canRetry,
    onExhausted: async () => {
      calls += 1;
      return retry ? Readable.from(retry) : null;
    },
  });
  const out: string[] = [];
  for await (const chunk of gated) out.push(String(chunk));
  return { out: out.join(""), calls };
}

test("a turn that only thought is retried with a wider budget instead of arriving empty", async () => {
  const answered = [frame({ id: "gen-3", choices: [{ index: 0, delta: { content: "the answer" } }] }), "data: [DONE]\n\n"];
  const { out, calls } = await gate(thinkingThen("length"), true, answered);
  assert.equal(calls, 1, "the retry ran once");
  assert.match(out, /the answer/, "the caller sees the retried answer");
  assert.doesNotMatch(out, /spending the budget/, "the empty attempt is not forwarded");
});

test("a stream that answered is never retried", async () => {
  const { out, calls } = await gate(thinkingThen("stop"), true, null);
  assert.equal(calls, 0);
  assert.match(out, /spending the budget/, "reasoning still reaches the client for the fold to use");
  assert.match(out, /finish_reason":"stop/);
});

test("a tool call short-circuits the retry", async () => {
  const frames = [
    frame({ id: "gen-4", choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "read", arguments: "{}" } }] } }] }),
    frame({ id: "gen-4", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }),
  ];
  const { out, calls } = await gate(frames, true, null);
  assert.equal(calls, 0);
  assert.match(out, /tool_calls/);
});

test("no retry is attempted when the model does not reason", async () => {
  const { calls } = await gate(thinkingThen("length"), false, null);
  assert.equal(calls, 0);
});

test("an empty turn is retried even when the model does not reason", async () => {
  const empty = [
    frame({ id: "gen-5", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }),
    frame({ id: "gen-5", choices: [], usage: { prompt_tokens: 12, completion_tokens: 0 } }),
    "data: [DONE]\n\n",
  ];
  const answered = [frame({ id: "gen-6", choices: [{ index: 0, delta: { content: "second time" } }] }), "data: [DONE]\n\n"];
  const { out, calls } = await gate(empty, false, answered);
  assert.equal(calls, 1, "the silent stop is retried once");
  assert.match(out, /second time/, "the caller gets the retried answer");
});

test("an empty turn whose retry also fails stays empty instead of hanging", async () => {
  const empty = [frame({ id: "gen-7", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }), "data: [DONE]\n\n"];
  const { out, calls } = await gate(empty, false, null);
  assert.equal(calls, 1);
  assert.match(out, /finish_reason":"stop/, "the empty attempt is forwarded when there is nothing better");
});
