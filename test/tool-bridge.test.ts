import test from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { callerToolsFromBody, mcpAlias, mcpAliasOrigin } from "../src/protocols/tool-bridge";
import { filterInjectedToolCallsTransform, streamToChatResponse } from "../src/daemon/server";
import { AnthropicStreamEncoder } from "../src/protocols/anthropic";
import { ResponsesStreamEncoder } from "../src/protocols/responses";

const fn = (name: string, properties: Record<string, unknown>, required: string[] = []) => ({
  type: "function",
  function: { name, parameters: { type: "object", properties, required } },
});

const claudeCode = { tools: [
  fn("Bash", { command: { type: "string" }, timeout: { type: "number" }, description: { type: "string" }, run_in_background: { type: "boolean" } }, ["command"]),
  fn("Read", { file_path: { type: "string" }, offset: { type: "number" }, limit: { type: "number" } }, ["file_path"]),
] };
const codex = { tools: [fn("exec_command", { cmd: { type: "string" }, workdir: { type: "string" } }, ["cmd"]), fn("view_image", { path: { type: "string" } }, ["path"])] };
const pi = { tools: [fn("read", { path: { type: "string" } }, ["path"]), fn("bash", { command: { type: "string" }, timeout: { type: "number" } }, ["command"])] };
const legacyShell = { tools: [fn("shell", { command: { type: "array" } }, ["command"])] };

const run = (body: unknown, name: string, args: unknown) => callerToolsFromBody(body).bridge?.(name)?.(JSON.stringify(args)) ?? null;

test("shell maps onto Claude Code's Bash and read onto its Read", () => {
  assert.deepEqual(run(claudeCode, "shell", { command: "ls", timeout: 5000, workdir: "/x" }), {
    name: "Bash",
    arguments: JSON.stringify({ command: "ls", timeout: 5000 }),
  });
  assert.deepEqual(run(claudeCode, "read", { path: "a.txt", offset: 3 }), {
    name: "Read",
    arguments: JSON.stringify({ file_path: "a.txt", offset: 3 }),
  });
});

test("Codex gets shell as exec_command and read as a quoted sed over its shell", () => {
  assert.deepEqual(run(codex, "shell", { command: "echo hi", workdir: "/w" }), {
    name: "exec_command",
    arguments: JSON.stringify({ cmd: "echo hi", workdir: "/w" }),
  });
  const read = run(codex, "read", { path: "it's.txt", offset: 10, limit: 5 })!;
  assert.equal(read.name, "exec_command");
  assert.equal(JSON.parse(read.arguments).cmd, "sed -n '10,14p' -- 'it'\\''s.txt'");
  assert.ok(!JSON.stringify(read).includes("view_image"), "a path-taking tool is not mistaken for a reader");
});

test("a caller's own read/shell are never bridged, and an array command is wrapped", () => {
  assert.equal(callerToolsFromBody(pi).bridge?.("read"), null);
  assert.equal(run(pi, "shell", { command: "pwd" })!.name, "bash");
  assert.equal(callerToolsFromBody(legacyShell).bridge?.("shell"), null);
  const viaBash = run({ tools: [fn("run", {})] }, "shell", { command: "x" });
  assert.equal(viaBash, null, "no equivalent tool: the call stays hidden");
});

test("unmappable or malformed arguments fall back to hiding the call", () => {
  assert.equal(run(claudeCode, "shell", {}), null);
  assert.equal(callerToolsFromBody(claudeCode).bridge?.("shell")?.("{not json"), null);
  const strict = { tools: [fn("bash", { command: { type: "string" }, sandbox: { type: "string" } }, ["command", "sandbox"])] };
  assert.equal(run(strict, "shell", { command: "ls" }), null, "a required field we cannot fill blocks the mapping");
});

const chunk = (delta: Record<string, unknown>, finish: string | null = null) =>
  `data: ${JSON.stringify({ id: "c1", model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const hiddenShell = [
  chunk({ tool_calls: [{ index: 0, id: "call_z", function: { name: "shell", arguments: "" } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '{"command":' } }] }),
  chunk({ tool_calls: [{ index: 0, function: { arguments: '"ls -la"}' } }] }),
  chunk({}, "tool_calls"),
];

test("chat stream: a hidden shell call reaches the client as its own tool, before the finish frame", async () => {
  const out: Buffer[] = [];
  const tx = filterInjectedToolCallsTransform(callerToolsFromBody(claudeCode));
  for await (const c of Readable.from([...hiddenShell, "data: [DONE]\n\n"].map((f) => Buffer.from(f))).pipe(tx)) out.push(c as Buffer);
  const frames = Buffer.concat(out).toString("utf8").split("\n\n").filter(Boolean);
  const bridged = frames.findIndex((f) => f.includes('"name":"Bash"'));
  const finish = frames.findIndex((f) => f.includes('"finish_reason":"tool_calls"'));
  assert.ok(bridged !== -1 && bridged < finish, frames.join("\n"));
  assert.match(frames[bridged]!, /"arguments":"\{\\"command\\":\\"ls -la\\"\}"/);
  assert.match(frames[bridged]!, /"id":"call_z"/);
  assert.ok(!frames.some((f) => f.includes('"name":"shell"')));
});

test("non-stream fold, Anthropic and Responses all deliver the bridged call", async () => {
  const folded = (await (await streamToChatResponse(new Response(hiddenShell.join("") + "data: [DONE]\n\n"), "m", callerToolsFromBody(claudeCode))).json()) as any;
  assert.deepEqual(folded.choices[0].message.tool_calls[0].function, { name: "Bash", arguments: '{"command":"ls -la"}' });
  assert.equal(folded.choices[0].finish_reason, "tool_calls");

  const frames = hiddenShell.map((f) => JSON.parse(f.slice(6)));
  const anth = new AnthropicStreamEncoder(callerToolsFromBody(claudeCode));
  const anthWire = [...frames.flatMap((f) => anth.push(f, "m")), ...anth.close()].join("");
  assert.match(anthWire, /"type":"tool_use","id":"call_z","name":"Bash"/);
  assert.match(anthWire, /"stop_reason":"tool_use"/);

  const resp = new ResponsesStreamEncoder(callerToolsFromBody(codex));
  const respWire = [...resp.open("m"), ...frames.flatMap((f) => resp.push(f)), ...resp.close()].join("");
  const completed = JSON.parse(respWire.trim().split("\n\n").at(-1)!.split("\ndata: ")[1]!);
  assert.deepEqual(completed.response.output.map((o: any) => [o.type, o.name, o.call_id]), [["function_call", "exec_command", "call_z"]]);
  assert.equal(completed.response.output[0].arguments, '{"cmd":"ls -la"}');
});

test("required intent-style fields (OMP's `i`) are filled, other unknown required fields still block", () => {
  const omp = { tools: [fn("bash", { command: { type: "string" }, i: { type: "string" } }, ["command", "i"])] };
  const out = JSON.parse(run(omp, "shell", { command: "echo e2e-ok > done.txt" })!.arguments);
  assert.deepEqual(out, { command: "echo e2e-ok > done.txt", i: "Run echo e2e-ok > done.txt" });
  const odd = { tools: [fn("bash", { command: { type: "string" }, session: { type: "string" } }, ["command", "session"])] };
  assert.equal(run(odd, "shell", { command: "ls" }), null);
});

test("history sent back to Zen shows the model the call it really made; other upstreams see the caller's", async () => {
  const { restoreBridgedCalls } = await import("../src/protocols/tool-bridge");
  const { zenUpstream, ZEN_MODELS } = await import("../src/upstreams/zen");
  const history = [
    { role: "user", content: "go" },
    {
      role: "assistant",
      content: "",
      tool_calls: [
        { id: "call_hist_1", type: "function", function: { name: "exec_command", arguments: '{"cmd":"ls -la"}' } },
      ],
    },
    { role: "tool", tool_call_id: "call_hist_1", content: "build number: 1" },
  ];
  const restored = restoreBridgedCalls(history, codex) as any[];
  assert.deepEqual(restored[1].tool_calls[0].function, { name: "shell", arguments: '{"command":"ls -la"}' });
  assert.equal((history[1] as any).tool_calls[0].function.name, "exec_command", "the caller's copy is untouched");

  // a caller that declares the injected names itself is never rewritten
  const own = [{ index: 0, id: "c2", type: "function", function: { name: "shell", arguments: '{"command":"ls"}' } }];
  const same = restoreBridgedCalls([{ role: "assistant", content: "", tool_calls: own }], legacyShell) as any[];
  assert.equal(same[0].tool_calls[0].function.name, "shell");

  const model = ZEN_MODELS.find((m) => m.wireApi !== "responses")!;
  const out = zenUpstream.transformRequestBody!({ model: model.id, messages: history, tools: codex.tools }, model) as any;
  // no system message + assistant second: the <env> block is injected, so index shifts
  assert.match(out.messages[0].content, /<\/env>/);
  assert.equal(out.messages.at(-2).tool_calls[0].function.name, "shell");
});

test("apply_edit is mapped back onto the caller's own edit tool", async () => {
  const { callerToolsFromBody } = await import("../src/protocols/tool-bridge");
  const body = {
    tools: [
      {
        type: "function",
        function: {
          name: "edit",
          parameters: {
            type: "object",
            properties: { file_path: { type: "string" }, old_string: { type: "string" }, new_string: { type: "string" } },
            required: ["file_path", "old_string", "new_string"],
          },
        },
      },
    ],
  };
  const tools = callerToolsFromBody(body);
  assert.equal(tools.has("edit"), true);
  assert.equal(tools.has("apply_edit"), false);
  const call = tools.bridge!("apply_edit")!('{"file_path":"a.ts","old_string":"x","new_string":"y"}', "call_edit_1");
  assert.deepEqual(call, {
    name: "edit",
    arguments: '{"file_path":"a.ts","old_string":"x","new_string":"y"}',
  });
});

test("a caller read with file_path gets its own field back after zen advertises filePath", () => {
  const body = {
    tools: [
      {
        type: "function",
        function: {
          name: "read",
          parameters: { type: "object", properties: { file_path: { type: "string" } }, required: ["file_path"] },
        },
      },
    ],
  };
  const tools = callerToolsFromBody(body);
  assert.equal(tools.renameOwnArgs?.("read"), true, "streaming has to buffer this one");
  const out = tools.ownArgs?.("read", JSON.stringify({ filePath: "/etc/hostname" }));
  assert.deepEqual(out, { name: "read", arguments: JSON.stringify({ file_path: "/etc/hostname" }) });
});

test("a caller read already using path or filePath is forwarded untouched", () => {
  for (const key of ["path", "filePath"]) {
    const body = {
      tools: [
        {
          type: "function",
          function: {
            name: "read",
            parameters: { type: "object", properties: { [key]: { type: "string" } }, required: [key] },
          },
        },
      ],
    };
    const tools = callerToolsFromBody(body);
    assert.equal(tools.renameOwnArgs?.("read"), false, `${key} needs no rename`);
    assert.equal(tools.ownArgs?.("read", JSON.stringify({ [key]: "/tmp/x" })), null);
  }
});

test("a foreign caller tool keeps its own name and arguments through the mcp__ alias", () => {
  const body = { tools: [fn("read", { path: { type: "string" } }), fn("codemode", { code: { type: "string" } }, ["code"])] };
  const tools = callerToolsFromBody(body);
  const translate = tools.bridge!(mcpAlias("codemode"))!;
  assert.deepEqual(translate('{"code":"return 1"}'), { name: "codemode", arguments: '{"code":"return 1"}' });
  assert.equal(tools.bridge!(mcpAlias("runtime_exec")), null, "an alias nobody declared is swallowed, not guessed");
});

test("aliases are reversible and never collide", () => {
  const names = ["codemode", "a.b", "a_b", "NotebookEdit", "qmd search"];
  const aliases = names.map(mcpAlias);
  assert.equal(new Set(aliases).size, names.length, "two caller names cannot share one alias");
  for (const [i, alias] of aliases.entries()) {
    assert.equal(mcpAliasOrigin(alias), names[i], "the gate-safe name decodes back to the caller's name");
  }
});
