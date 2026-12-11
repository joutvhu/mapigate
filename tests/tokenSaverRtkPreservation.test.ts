import test from "node:test";
import assert from "node:assert/strict";
import { convertResponsesApiFormat } from "../src/core/adapters/responsesAdapter.js";
import {
  autoDetectFilter,
  buildOutput,
  gitStatus,
  RtkMethod,
  TokenSaverCoordinator,
} from "../src/core/tokenSaver/index.js";

const fileContents = Array.from(
  { length: 300 },
  (_, i) => `  ${i + 1}|file content line ${i + 1} with trailing spaces  `
).join("\r\n");
const diff = `diff --git a/a.ts b/a.ts\n@@ -1,30 +1,30 @@\n-old\n+new\n${" context line\n".repeat(30)}`;

function process(body: unknown, clientFormat: string): void {
  TokenSaverCoordinator.process(body, { clientFormat }, { rtkEnabled: true });
}

test("RTK preserves OpenAI read outputs by call ID while compressing other tools", () => {
  for (const name of ["Read", "read_file", "readFile", "read_file_v2", "view", "view_file"]) {
    const body = {
      messages: [
        { role: "assistant", tool_calls: [
          { id: "read-string", type: "function", function: { name, arguments: "{}" } },
          { id: "read-array", type: "function", function: { name, arguments: "{}" } },
          { id: "shell", type: "function", function: { name: "Bash", arguments: "{}" } },
        ] },
        { role: "tool", tool_call_id: "read-string", content: fileContents },
        { role: "tool", tool_call_id: "shell", content: diff },
        { role: "tool", tool_call_id: "read-array", content: [{ type: "text", text: fileContents }] },
        { role: "tool", tool_call_id: "unknown", content: diff },
      ],
    };
    process(body, "openai");
    assert.equal(body.messages[1].content, fileContents, name);
    assert.deepEqual(body.messages[3].content, [{ type: "text", text: fileContents }], name);
    assert.notEqual(body.messages[2].content, diff, "known non-reader still compresses");
    assert.notEqual(body.messages[4].content, diff, "unknown ID keeps existing behavior");
  }
});

test("RTK preserves Anthropic read outputs by tool_use_id", () => {
  const body = {
    messages: [
      { role: "assistant", content: [
        { type: "tool_use", id: "read-string", name: "Read", input: {} },
        { type: "tool_use", id: "shell", name: "Bash", input: {} },
        { type: "tool_use", id: "read-array", name: "read_file", input: {} },
      ] },
      { role: "user", content: [
        { type: "tool_result", tool_use_id: "read-string", content: fileContents },
        { type: "tool_result", tool_use_id: "shell", content: diff },
        { type: "tool_result", tool_use_id: "read-array", content: [{ type: "text", text: fileContents }] },
        { type: "tool_result", tool_use_id: "unknown", content: diff },
      ] },
    ],
  };
  process(body, "anthropic");
  const results = body.messages[1].content;
  assert.equal(results[0].content, fileContents);
  assert.deepEqual(results[2].content, [{ type: "text", text: fileContents }]);
  assert.notEqual(results[1].content, diff);
  assert.notEqual(results[3].content, diff);
});

test("RTK preserves Responses read outputs by call_id before and after route conversion", () => {
  const input = [
    { type: "function_call", call_id: "read-string", name: "read_file", arguments: "{}" },
    { type: "function_call", call_id: "read-array", name: "Read", arguments: "{}" },
    { type: "function_call", call_id: "shell", name: "Bash", arguments: "{}" },
    { type: "function_call_output", call_id: "read-string", output: fileContents },
    { type: "function_call_output", call_id: "read-array", output: [{ type: "input_text", text: fileContents }] },
    { type: "function_call_output", call_id: "shell", output: diff },
  ];
  const direct = { input: structuredClone(input) };
  process(direct, "responses");
  assert.equal(direct.input[3].output, fileContents);
  assert.deepEqual(direct.input[4].output, [{ type: "input_text", text: fileContents }]);
  assert.notEqual(direct.input[5].output, diff);

  const converted = convertResponsesApiFormat({ input: structuredClone(input) });
  process(converted, "responses");
  const results = converted.messages.filter((message: any) => message.role === "tool");
  assert.equal(results.find((result: any) => result.tool_call_id === "read-string").content, fileContents);
  assert.equal(results.find((result: any) => result.tool_call_id === "read-array").content, fileContents);
  assert.notEqual(results.find((result: any) => result.tool_call_id === "shell").content, diff);
});

test("RTK preserves Kiro read output by toolUseId", () => {
  const body = {
    conversationState: {
      history: [{ assistantResponseMessage: { toolUses: [
        { toolUseId: "read", name: "read_file", input: {} },
        { toolUseId: "shell", name: "Bash", input: {} },
      ] } }],
      currentMessage: { userInputMessage: { userInputMessageContext: { toolResults: [
        { toolUseId: "read", status: "success", content: [{ text: fileContents }] },
        { toolUseId: "shell", status: "success", content: [{ text: diff }] },
      ] } } },
    },
  };
  process(body, "kiro");
  const results = body.conversationState.currentMessage.userInputMessage.userInputMessageContext.toolResults;
  assert.equal(results[0].content[0].text, fileContents);
  assert.notEqual(results[1].content[0].text, diff);
});

test("RTK does not classify padded numbered file output as git status", () => {
  const input = Array.from({ length: 40 }, (_, i) =>
    `${String(200 + i).padStart(6, " ")}|func foo() error { return nil }`
  ).join("\n");
  assert.notEqual(autoDetectFilter(input)?.filterName, "git-status");
  assert.equal(gitStatus(input), input);
  assert.equal(RtkMethod.compressText(input).text, input);
});

test("RTK git status preserves unknown input and recognizes real status", () => {
  const unknown = "Unrecognized status output\n".repeat(12);
  assert.equal(gitStatus(unknown), unknown);
  const incomplete = "On branch main\nChanges not staged for commit:\n  unsupported: src/a.ts";
  assert.equal(gitStatus(incomplete), incomplete);
  const emptyPath = "On branch main\n M \nA  \n?? ";
  assert.equal(gitStatus(emptyPath), emptyPath);
  const porcelain = "## main\n M src/a.ts\n?? new.txt\nA  src/b.ts";
  assert.equal(autoDetectFilter(porcelain)?.filterName, "git-status");
  assert.match(gitStatus(porcelain), /Modified: 1 files/);
  assert.match(gitStatus(porcelain), /Untracked: 1 files/);
  assert.match(gitStatus("On branch main\nnothing to commit, working tree clean"), /clean — nothing to commit/);
});

test("RTK git status preserves whitespace-leading paths in mixed porcelain output", () => {
  const leading = " leading-space.txt";
  const modified = ["## main", ...Array.from({ length: 9 }, (_, i) => ` M normal-file-${i}-with-long-path.txt`), ` M ${leading}`].join("\n");
  const summary = gitStatus(modified);
  assert.match(summary, /Modified: 10 files/);
  assert.ok(summary.includes(`   ${leading}`));

  const body = { messages: [
    { role: "assistant", tool_calls: [{ id: "shell", type: "function", function: { name: "Bash", arguments: "{}" } }] },
    { role: "tool", tool_call_id: "shell", content: modified },
  ] };
  process(body, "openai");
  assert.ok(body.messages[1].content.includes(leading));

  const untracked = Array.from({ length: 3 }, (_, i) => `??  leading-space-${i}.txt`).join("\n");
  assert.equal(autoDetectFilter(untracked)?.filterName, "git-status");
  assert.match(gitStatus(untracked), /Untracked: 3 files/);
  assert.ok(gitStatus(untracked).includes("    leading-space-0.txt"));

  const nulDelimited = `?? normal-file.txt\0?? ${leading}\0`;
  assert.equal(gitStatus(nulDelimited), nulDelimited);
  assert.equal(RtkMethod.compressText(nulDelimited.repeat(20)).text, nulDelimited.repeat(20));
});

test("RTK build output preserves unknown lines and diagnostics in their original order", () => {
  const input = [
    "npm warn old",
    ...Array.from({ length: 10 }, (_, i) => `Compiling crate${i} v1.0.0`),
    "Useful artifact: artifact-output.bin",
    "error[E0001]: compilation failed",
    " --> src/main.rs:1:1",
    "  | diagnostic context",
    "custom diagnostic following error",
    ...Array.from({ length: 10 }, (_, i) => `Downloading crate${i} v1.0.0`),
    "BUILD FAILED",
  ].join("\n");
  const output = buildOutput(input);
  const expected = ["npm warn old", "Compiled 10 packages", "Useful artifact: artifact-output.bin", "error[E0001]: compilation failed", " --> src/main.rs:1:1", "  | diagnostic context", "custom diagnostic following error", "Downloaded 10 packages", "BUILD FAILED"];
  assert.deepEqual(output.split("\n"), expected);
  assert.equal(RtkMethod.compressText(input).text, output);
});

test("RTK builds status and build summaries without dropping intervening output", () => {
  const input = [
    "npm warn deprecated a: warning", "npm warn deprecated b: warning", "npm warn deprecated c: warning",
    "npm warn deprecated d: warning", "npm warn one", "npm warn two", "npm warn three",
    "npm warn four", "npm warn five", "npm warn six", "artifact: keep this", "Compiling single v1.0.0",
    "between progress", "Downloading single v1.0.0", "BUILD SUCCESS",
  ].join("\n");
  assert.equal(buildOutput(input), input);
  const compressed = buildOutput(`${input}\nCompiling a v1.0.0\nCompiling b v1.0.0`);
  assert.equal(compressed, `${input}\nCompiled 2 packages`);
});

test("RTK preserves error results, traces and Anthropic cache breakpoints", () => {
  const trace = `${diff}TypeError: failed\n at caller (source.ts:1:1)`;
  assert.equal(RtkMethod.compressText(trace).text, trace);
  const body = {
    messages: [
      { role: "tool", tool_call_id: "error", is_error: true, content: diff },
      { role: "tool", tool_call_id: "status", status: "error", content: diff },
      { role: "user", cache_control: { type: "ephemeral" }, content: [{ type: "tool_result", content: diff }] },
      { role: "user", content: [
        { type: "tool_result", is_error: true, content: diff },
        { type: "tool_result", cache_control: { type: "ephemeral" }, content: diff },
      ] },
    ],
  };
  const original = structuredClone(body);
  process(body, "anthropic");
  assert.deepEqual(body, original);

  const responses = { input: [
    { type: "function_call_output", call_id: "failed", is_error: true, output: diff },
    { type: "function_call_output", call_id: "error", status: "error", output: [{ type: "input_text", text: diff }] },
  ] };
  const originalResponses = structuredClone(responses);
  process(responses, "responses");
  assert.deepEqual(responses, originalResponses);
});
