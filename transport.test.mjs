import { test } from "node:test";
import assert from "node:assert/strict";
import { prepareNativeRequest, restoreNativeStream, tagRule, vertexFetch } from "./transport.mjs";
import { encodeInput } from "./input.mjs";

const origin = "http://127.0.0.1:8000";
const route = "/api/backends/chat-completions/generate";
const config = { enabled: true };
const request = { chat_completion_source: "vertexai", model: "gemini-4-argon", stream: true,
  max_tokens: 500000, messages: [{ role: "user", content: "Write the next chapter." }] };
const frame = (parts, finishReason) => ({ candidates: [{ index: 0, content: { role: "model", parts }, finishReason }] });
const tool = (text, willContinue) => ({
  functionCall: { name: "vertex_deliver_text", partialArgs: [{ jsonPath: "$.content", stringValue: text, willContinue }], willContinue },
});
const encode = value => `data: ${typeof value === "string" ? value : JSON.stringify(value)}\n\n`;
const upstream = (...frames) => new Response(frames.map(encode).join(""), {
  headers: { "content-type": "text/event-stream" },
});
const visible = text => text.split("\n").filter(line => line.startsWith("data: {"))
  .flatMap(line => JSON.parse(line.slice(6)).candidates || [])
  .flatMap(candidate => candidate.content?.parts || []).filter(part => !part.thought)
  .map(part => part.text || "").join("");

test("request keeps budgets and unrelated additional settings", () => {
  const result = prepareNativeRequest({ ...request, custom_include_body: '{"labels":{"fixture":"test"}}' }, config);
  const added = JSON.parse(result.custom_include_body);
  assert.equal(result.max_tokens, 500000);
  assert.equal(added.labels.fixture, "test");
  assert.equal(added.toolConfig.functionCallingConfig.streamFunctionCallArguments, true);
  assert.equal(request.messages[0].content, "Write the next chapter.");
});

test("unsupported requests pass through without changing the request", async () => {
  for (const addition of [{ reverse_proxy: "https://relay.invalid" }, { type: "quiet", stream: false },
    { tools: [{ type: "function" }] }, { custom_include_body: "toolConfig: any" },
    { enable_web_search: true, tools: [{ type: "function", function: { name: "lookup" } }] },
    { messages: [{ role: "assistant", native: { gemini: { content: { parts: [
      { toolResponse: { id: "search", response: {} } },
    ] } } } }] },
    { custom_include_body: '{"generationConfig":1}' }]) {
    assert.equal(prepareNativeRequest({ ...request, ...addition }, config), null);
  }
  const raw = new Request(origin + "/different", { method: "POST", body: "original" });
  const wrapped = vertexFetch(async req => new Response(await req.text()), () => config, undefined, origin);
  assert.equal(await (await wrapped(raw)).text(), "original");
});

test("initial HTTP then SSE 429 retry the same request within one retry budget", async () => {
  const requests = [];
  const wrapped = vertexFetch(async (_, init) => {
    requests.push(JSON.parse(init.body));
    if (requests.length === 1) return Response.json({ error: { code: 429 } }, { status: 429 });
    if (requests.length === 2) return upstream({ candidates: [{ content: { parts: [
      { text: "[API Error] RESOURCE_EXHAUSTED" },
    ] } }] });
    return upstream(frame([tool("Recovered", false)], "STOP"), "[DONE]");
  }, () => ({ ...config, retryCount: 2, retrySeconds: 0 }), undefined, origin);
  const response = await wrapped(route, { method: "POST", body: JSON.stringify({ ...request, max_tokens: 8192 }) });
  assert.equal(visible(await response.text()), "Recovered");
  assert.equal(requests.length, 3);
  assert.deepEqual(requests.slice(1), [requests[0], requests[0]]);
});

test("native Standard 429 fallback changes only region and keeps it for the next segment", async () => {
  const sent = [], diagnostics = [];
  const wrapped = vertexFetch(async (_, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return Response.json({ error: { code: 429 } }, { status: 429 });
    if (sent.length === 2) return upstream({ candidates: [{ index: 0, content: { parts: [
      { text: "[API 错误]\nVertex AI endpoint failed with status 429: exhausted" },
    ] } }] });
    if (sent.length === 3) return upstream(frame([tool("First. ", true)], "MAX_TOKENS"));
    return upstream(frame([tool("Second.", false)], "STOP"));
  }, () => ({ ...config, retryCount: 2, retrySeconds: 0, fallbackRegions: "us, eu" }),
  undefined, origin, diagnostic => diagnostics.push(diagnostic));
  const response = await wrapped(route, { method: "POST", body: JSON.stringify({
    ...request, max_tokens: 90000, vertexai_auth_mode: "full", vertexai_region: "global",
  }) });
  assert.equal(visible(await response.text()), "First. Second.");
  assert.deepEqual(sent.map(body => body.vertexai_region), ["global", "us", "eu", "eu"]);
  assert.deepEqual(sent.slice(1, 3).map(body => ({ ...body, vertexai_region: "global" })), [sent[0], sent[0]]);
  assert.deepEqual(diagnostics.at(-1).events.filter(item => item.stage === "region-switch")
    .map(({ fromRegion, region }) => [fromRegion, region]), [["global", "us"], ["us", "eu"]]);
});

test("region fallback cannot replay a segment after new text or change Express and 503 requests", async () => {
  for (const [auth, status, partial, count, expected] of [
    ["full", 429, true, 2, ["global"]], ["full", 429, false, 0, ["global"]],
    ["full", 503, false, 1, ["global", "global"]], ["express", 429, false, 1, ["global", "global"]],
  ]) {
    const regions = [];
    const wrapped = vertexFetch(async (_, init) => {
      regions.push(JSON.parse(init.body).vertexai_region);
      if (partial) return upstream(frame([tool("Keep this. ", true)]), { error: { code: status } });
      return Response.json({ error: { code: status } }, { status });
    }, () => ({ ...config, retryCount: count, retrySeconds: 0, fallbackRegions: "us" }), undefined, origin);
    const response = await wrapped(route, { method: "POST", body: JSON.stringify({
      ...request, vertexai_auth_mode: auth, vertexai_region: "global",
    }) });
    const text = await response.text();
    if (partial) assert.equal(visible(text), "Keep this. ");
    assert.deepEqual(regions, expected);
  }
});

test("native service-account text uses global only for supported models with no selected region", async () => {
  for (const [model, auth, region, expected] of [
    ["gemini-4-carbon", "full", undefined, ["global", "eu"]],
    ["gemini-4-neon", "full", "", ["global", "eu"]],
    ["gemini-4-hydrogen", "full", undefined, ["global", "eu"]],
    ["gemini-4-carbon", "full", "us", ["us", "eu"]],
    ["gemini-4-argon", "full", undefined, [undefined, undefined]],
    ["gemini-4-carbon", "express", undefined, [undefined, undefined]],
  ]) {
    const sent = [];
    const wrapped = vertexFetch(async (_, init) => {
      sent.push(JSON.parse(init.body).vertexai_region);
      if (sent.length === 1) return new Response(null, { status: 429 });
      return upstream(frame([tool("Recovered.", false)], "STOP"));
    }, () => ({ ...config, retryCount: 1, retrySeconds: 0, fallbackRegions: "eu" }), undefined, origin);
    const response = await wrapped(route, { method: "POST", body: JSON.stringify({
      ...request, max_tokens: 8192, model, vertexai_auth_mode: auth, vertexai_region: region,
    }) });
    assert.equal(visible(await response.text()), "Recovered.");
    assert.deepEqual(sent, expected);
  }
});

test("cached native requests retain the original location across HTTP and in-stream 429", async () => {
  const cache = "projects/example/locations/us/cachedContents/fixture";
  for (const addition of [{ cachedContent: cache }, { cached_content: cache },
    { custom_include_body: JSON.stringify({ cachedContent: cache }) },
    { custom_include_body: { cached_content: cache } }]) {
    for (const primary of ["us", undefined]) {
      const sent = [];
      const wrapped = vertexFetch(async (_, init) => {
        sent.push(JSON.parse(init.body));
        if (sent.length === 1) return new Response(null, { status: 429 });
        if (sent.length === 2) return upstream({ error: { code: 429 } });
        return upstream(frame([tool("Same region.", false)], "STOP"));
      }, () => ({ ...config, retryCount: 2, retrySeconds: 0, fallbackRegions: "eu" }), undefined, origin);
      const response = await wrapped(route, { method: "POST", body: JSON.stringify({
        ...request, ...addition, model: "gemini-4-carbon", max_tokens: 8192,
        vertexai_auth_mode: "full", vertexai_region: primary,
      }) });
      assert.equal(visible(await response.text()), "Same region.");
      assert.deepEqual(sent.map(body => body.vertexai_region), [primary, primary, primary]);
      assert.deepEqual(sent.slice(1), [sent[0], sent[0]]);
    }
  }
});

test("stream read failure diagnostics preserve output and contain no raw response text", async () => {
  const chunk = new TextEncoder().encode(encode(frame([tool("Already delivered.", true)])));
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(chunk); },
    pull(controller) { controller.error(new Error("private transport error")); },
  }, { highWaterMark: 0 }), { headers: { "content-type": "text/event-stream" } });
  let diagnostic;
  const wrapped = vertexFetch(async () => response, () => config, undefined, origin, record => { diagnostic = record; });
  const result = await wrapped(route, { method: "POST", body: JSON.stringify(request) });
  assert.equal(visible(await result.text()), "Already delivered.");
  assert.equal(diagnostic.outcome, "stream-error");
  const readError = diagnostic.events.find(item => item.stage === "body-read-error");
  assert.equal(readError.bytesRead, chunk.byteLength);
  assert.ok(Number.isInteger(readError.lastReadAgoMs));
  assert.doesNotMatch(JSON.stringify(diagnostic), /private transport error|Already delivered/);
});

test("same-origin adapter consumes Google native SSE on the same URL", async () => {
  let count = 0;
  const signal = new AbortController().signal;
  const wrapped = vertexFetch(async (input, init) => {
    assert.equal(input, route);
    const req = new Request(new URL(input, origin), init);
    count++;
    assert.equal(req.url, origin + route);
    assert.equal(req.headers.get("x-fixture"), "original");
    assert.equal(req.headers.has("X-Server-Timeout"), false);
    assert.equal(init.signal, signal);
    assert.equal((await req.json()).max_tokens, 32768);
    return upstream(frame([{ thought: true, text: "Reasoned." }, tool("Part ", true)]),
      frame([tool("two", false)], "STOP"), { usageMetadata: { totalTokenCount: 11 } });
  }, () => config, undefined, origin);
  const response = await wrapped(route, { method: "POST", body: JSON.stringify(request), headers: { "x-fixture": "original" }, signal });
  const output = await response.text();
  assert.equal(count, 1);
  assert.equal(visible(output), "Part two");
  assert.match(output, /"thought":true/);
  assert.match(output, /"totalTokenCount":11/);
  assert.match(output, /data: \[DONE\]/);
});

test("native v1 chains short requests with the original messages, tool and complete visible prefix", async () => {
  const longOpening = Array.from({ length: 180 }, (_, i) => `第${i}号站台的灯还亮着。`).join(" ");
  const first = longOpening + " The pilot walked along the pier. An old boat was waiting alongside the last post.";
  const overlap = "An old boat was waiting alongside the last post.";
  const second = " A small light blinked in the cabin.";
  const third = " She stepped aboard.";
  const sent = [];
  const wrapper = vertexFetch(async (_input, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length === 1) return upstream(frame([tool(first, true)], "MAX_TOKENS"),
      { usageMetadata: { totalTokenCount: 15 } }, "[DONE]");
    if (sent.length === 2) return upstream(frame([tool(overlap.slice(0, 20), true)]),
      frame([tool(overlap.slice(20) + second, true)], "MALFORMED_FUNCTION_CALL"));
    const prefix = first + second;
    return upstream(frame([tool(prefix.slice(0, 33), true)]), frame([tool(prefix.slice(33), true)]),
      frame([tool(third, false)], "STOP"), { choices: [{ delta: { native: {
        gemini: { content: { role: "model", parts: [{ text: third }] } },
      } } }] });
  }, () => config, undefined, origin);
  const response = await wrapper(route, { method: "POST", body: JSON.stringify({
    ...request,
    max_tokens: 80000,
    custom_include_body: '{"generationConfig":{"maxOutputTokens":80000,"temperature":0.8}}',
    messages: [{ role: "system", content: "Preset" }, ...request.messages],
  }) });
  const text = await response.text();
  assert.equal(visible(text), first + second + third);
  assert.equal((text.match(/\[DONE\]/g) || []).length, 1);
  assert.match(text, /"totalTokenCount":15/);
  assert.doesNotMatch(text, /MAX_TOKENS|MALFORMED_FUNCTION_CALL|continuationToken|"native"/);
  assert.deepEqual(sent.map(entry => entry.max_tokens), [32768, 32768, 14464]);
  for (const [i, entry] of sent.entries()) {
    const added = JSON.parse(entry.custom_include_body);
    assert.equal(added.generationConfig.maxOutputTokens, entry.max_tokens);
    assert.equal(added.generationConfig.temperature, 0.8);
    assert.deepEqual(added.tools, JSON.parse(sent[0].custom_include_body).tools);
    assert.deepEqual(added.toolConfig, JSON.parse(sent[0].custom_include_body).toolConfig);
    if (i) {
      assert.deepEqual(entry.messages.slice(0, -2), sent[0].messages);
      assert.deepEqual(entry.messages.at(-2), { role: "assistant", content: i === 1 ? first : first + second });
      assert.equal(entry.messages.at(-1).role, "user");
      assert.match(entry.messages.at(-1).content, /vertex_deliver_text.*content/);
      assert.ok(!entry.messages.at(-1).content.includes(first));
    }
  }
  assert.deepEqual(sent[0].messages, prepareNativeRequest({
    ...request, messages: [{ role: "system", content: "Preset" }, ...request.messages],
  }, config).messages);
});

test("503 on a follow-up retries the exact segment and leaves the budget and later segments intact", async () => {
  const requests = [];
  const wrapper = vertexFetch(async (_input, init) => {
    requests.push(init.body);
    switch (requests.length) {
      case 1:
        return upstream(frame([tool("First. ", true)], "MAX_TOKENS"));
      case 2:
      case 4:
        return new Response(null, { status: 503, headers: { "Retry-After": "0" } });
      case 3:
        return upstream(frame([tool("Second. ", true)], "MAX_TOKENS"));
      default:
        return upstream(frame([tool("Third.", false)], "STOP"));
    }
  }, () => ({ ...config, retrySeconds: 0 }), undefined, origin);
  const output = await (await wrapper(route, { method: "POST", body: JSON.stringify({ ...request, max_tokens: 80000 }) })).text();
  assert.equal(visible(output), "First. Second. Third.");
  assert.equal(requests[1], requests[2]);
  assert.equal(requests[3], requests[4]);
  assert.deepEqual(requests.map(body => JSON.parse(body).max_tokens), [32768, 32768, 32768, 14464, 14464]);
  assert.equal((output.match(/\[DONE\]/g) || []).length, 1);
});

test("configured retries include both 503 and 429 frames before follow-up output", async () => {
  const errorFrame = { candidates: [{ index: 0, content: {
    parts: [{ text: "[API 错误]\nVertex AI endpoint failed with status 503: temporarily unavailable" }],
  } }] };
  const requests = [];
  const wrapper = vertexFetch(async (_input, init) => {
    requests.push(init.body);
    if (requests.length === 1) return upstream(frame([tool("First. ", true)], "MAX_TOKENS"));
    if (requests.length === 2) return upstream({ usageMetadata: { totalTokenCount: 15 } }, errorFrame, "[DONE]");
    if (requests.length === 3) return upstream({ error: { code: 429, status: "RESOURCE_EXHAUSTED" } });
    return upstream(frame([tool("Second.", false)], "STOP"));
  }, () => ({ ...config, retryCount: 2, retrySeconds: 0 }), undefined, origin);
  const output = await (await wrapper(route, { method: "POST", body: JSON.stringify(request) })).text();
  assert.equal(visible(output), "First. Second.");
  assert.equal(requests.length, 4);
  assert.equal(requests[1], requests[2]);
  assert.equal(requests[2], requests[3]);
  assert.doesNotMatch(output, /status 503/);
});

test("503 after new text keeps the text already sent and stops without replay", async () => {
  let count = 0;
  const wrapper = vertexFetch(async () => {
    count++;
    if (count === 1) {
      return upstream(frame([tool("First. ", true)], "MAX_TOKENS"), { error: { code: 503 } });
    }
    return upstream(frame([tool("Second is partial.", true)]), { error: { code: 503, status: "UNAVAILABLE" } });
  }, () => config, undefined, origin);
  const output = await (await wrapper(route, { method: "POST", body: JSON.stringify(request) })).text();
  assert.equal(visible(output), "First. Second is partial.");
  assert.match(output, /"code":503/);
  assert.equal(count, 2);
});

test("503 respects configured retry limits and an upstream request above the wait limit", async () => {
  for (const [retryCount, retryAfter, expectedCalls] of [[2, "0", 4], [0, "0", 2], [2, "301", 2]]) {
    let count = 0;
    const wrapper = vertexFetch(async () => {
      count++;
      if (count === 1) return upstream(frame([tool("First.", true)], "MAX_TOKENS"));
      return new Response(null, { status: 503, headers: { "Retry-After": retryAfter } });
    }, () => ({ ...config, retryCount, retrySeconds: 0 }), undefined, origin);
    const output = await (await wrapper(route, { method: "POST", body: JSON.stringify(request) })).text();
    assert.equal(visible(output), "First.");
    assert.match(output, /HTTP 503/);
    assert.equal(count, expectedCalls);
  }
});

test("cancelling while waiting to retry a follow-up prevents another request", async () => {
  const cancel = new AbortController();
  let count = 0;
  let notification;
  const wrapper = vertexFetch(async () => {
    count++;
    if (count === 1) return upstream(frame([tool("First.", true)], "MAX_TOKENS"));
    return new Response(null, { status: 503, headers: { "Retry-After": "3" } });
  }, () => ({ ...config, retryCount: 3, retrySeconds: 5 }), message => {
    if (message.includes("503")) {
      notification = message;
      setTimeout(() => cancel.abort(), 10);
    }
  }, origin);
  const response = await wrapper(route, { method: "POST", body: JSON.stringify(request), signal: cancel.signal });
  assert.equal(visible(await response.text()), "First.");
  assert.equal(count, 2);
  assert.match(notification, /5 秒后重试（1\/3）/);
});

test("native safety ends the existing stream without opening another request", async () => {
  let count = 0;
  const wrapper = vertexFetch(async () => {
    count++;
    return upstream(frame([tool("Partial text.", true)]), frame([], "SAFETY"));
  }, () => config, undefined, origin);
  const response = await wrapper(route, { method: "POST", body: JSON.stringify(request) });
  assert.match(await response.text(), /SAFETY/);
  assert.equal(count, 1);
});

test("TauriTavern history snapshot does not replay the extension's tool call", async () => {
  const parts = [tool("Part ", true), { functionCall: { partialArgs: [{ jsonPath: "$.content", stringValue: "two" }] } }];
  const snapshot = content => ({ choices: [{ index: 0, delta: { native: {
    gemini: { content: { role: "model", parts: content } },
  } } }] });
  const output = await restoreNativeStream(upstream(
    frame([tool("Part ", true)]), frame([tool("two", false)], "STOP"), snapshot(parts),
  ), config).text();
  assert.equal(visible(output), "Part two");
  assert.doesNotMatch(output, /functionCall|vertex_deliver_text|"native"/);
  assert.match(output, /data: \[DONE\]/);

  const nativePlain = [{ text: "Ordinary", thoughtSignature: "keep" }];
  const plainOutput = await restoreNativeStream(upstream(
    frame(nativePlain, "STOP"), snapshot(nativePlain),
  ), config).text();
  assert.match(plainOutput, /"native":\{"gemini":/);
  assert.match(plainOutput, /"thoughtSignature":"keep"/);
});

test("tag counting respects nested tags, exemptions and partial closing tags", () => {
  const cut = tagRule({ tag: "A", count: 2, exempt: "skip" });
  assert.equal(cut("<skip><A>ignored</A></skip><A><A>nested</A></A>"), null);
  assert.equal(cut("<A>keep</"), null);
  assert.equal(cut("A>extra"), 2);
});

test("tag stop keeps the closing tag and cancels the source", async () => {
  let cancelled = false;
  const reader = new ReadableStream({
    start(controller) {
      const encoder = new TextEncoder();
      controller.enqueue(encoder.encode(encode(frame([tool("<A>正文</", true)]))));
      controller.enqueue(encoder.encode(encode(frame([tool("A>drop", true)]))));
    },
    cancel() { cancelled = true; },
  });
  const response = new Response(reader, { headers: { "content-type": "text/event-stream" } });
  const output = await restoreNativeStream(response, { ...config, tag: "A" }).text();
  assert.equal(visible(output), "<A>正文</A>");
  assert.match(output, /"finishReason":"STOP"/);
  assert.ok(cancelled);
});

test("optional tag stop shows the cut immediately and drains only usage from the same request", async () => {
  let source, calls = 0;
  const encoder = new TextEncoder();
  const send = value => source.enqueue(encoder.encode(encode(value)));
  const reports = [];
  const wrapper = vertexFetch(async () => {
    calls++;
    return new Response(new ReadableStream({ start(controller) { source = controller; } }), {
      headers: { "content-type": "text/event-stream" },
    });
  }, () => ({ ...config, tag: "A", waitForStopUsage: true }), undefined, origin, record => reports.push(record));
  const response = await wrapper(route, { method: "POST", body: JSON.stringify(request) });
  const reader = response.body.getReader();
  send(frame([tool("<A>保留</A>尾巴", true)]));
  const first = new TextDecoder().decode((await reader.read()).value);
  assert.equal(visible(first), "<A>保留</A>");
  assert.doesNotMatch(first, /STOP|\[DONE\]/);
  const usageMetadata = { promptTokenCount: 17, candidatesTokenCount: 20, totalTokenCount: 37 };
  send({ ...frame([tool("还在生成", false)], "MAX_TOKENS"), usageMetadata });
  send({ choices: [{ delta: { native: { gemini: { content: { parts: [{ text: "隐藏历史" }] } } } } }] });
  send("[DONE]");
  let tail = "";
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) tail += new TextDecoder().decode(chunk.value);
  assert.equal(visible(tail), "");
  assert.doesNotMatch(tail, /还在生成|隐藏历史|"native"/);
  assert.deepEqual(JSON.parse(tail.split("\n")[0].slice(6)), { usageMetadata });
  assert.match(tail, /"finishReason":"STOP"[\s\S]*\[DONE\]/);
  assert.equal(calls, 1);
  assert.equal(reports.at(-1).outcome, "tag-stop");
  assert.equal(reports.at(-1).usageAfterTag, true);
  assert.equal(reports.at(-1).finishReason, "MAX_TOKENS");
});

test("recent-request diagnostics report attempts and first text without recording payloads or error text", async () => {
  let calls = 0;
  const reports = [];
  const wrapper = vertexFetch(async () => {
    if (++calls === 1) return upstream({ error: { code: 429, message: "private upstream message" } });
    return upstream(frame([tool("private reply", false)], "STOP"));
  }, () => ({ ...config, retryCount: 1, retrySeconds: 0 }), undefined, origin, record => reports.push(record));
  const run = input => wrapper(route, { method: "POST", headers: { Authorization: "Bearer private-key" }, body: JSON.stringify(input) });
  const response = await run({ ...request, messages: [{ role: "user", content: "private prompt" }] });
  await response.text();
  const record = reports.at(-1);
  assert.equal(record.outcome, "finished");
  assert.equal(record.finishReason, "STOP");
  assert.ok(Number.isInteger(record.firstTextMs));
  assert.deepEqual(record.events.map(item => item.stage), ["request", "http", "upstream-error", "retry", "request", "http", "text", "segment-finish", "end"]);
  assert.deepEqual(record.events.filter(item => item.stage === "retry").map(({ status, attempt, waitMs }) => [status, attempt, waitMs]), [[429, 1, 0]]);
  assert.doesNotMatch(JSON.stringify(reports), /private|Bearer/);
  await run({ ...request, enable_web_search: true });
  assert.equal(reports.at(-1).outcome, "native-passthrough");
  assert.equal(reports.at(-1).request, 2);
});

const send = (fetch, payload) => fetch(route, { method: "POST", body: JSON.stringify(payload) });
const named = (name, args, willContinue = false) => ({ functionCall: { name, args, willContinue } });
const schema = (properties, required = Object.keys(properties)) => ({ type: "OBJECT", properties, required });
const stringField = { type: "STRING" };
const helper = { functionDeclarations: [{ name: "response_body", description: "Return visible text.",
  parameters: schema({ content: stringField }) }] };

test("buffered mode keeps native transport and withholds a long answer until it is complete", async () => {
  let complete, started;
  const go = new Promise(resolve => { complete = resolve; });
  const sent = new Promise(resolve => { started = resolve; });
  const wrap = vertexFetch(async (_, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.stream, true);
    assert.equal(JSON.parse(payload.custom_include_body).toolConfig.functionCallingConfig.streamFunctionCallArguments, false);
    const encoder = new TextEncoder();
    return new Response(new ReadableStream({ async start(controller) {
      controller.enqueue(encoder.encode(encode(frame([tool("Opening. ", true)]))));
      started();
      await go;
      controller.enqueue(encoder.encode(encode(frame([tool("Complete.", false)], "STOP"))));
      controller.close();
    } }), { headers: { "content-type": "text/event-stream" } });
  }, () => ({ mode: "buffer" }), undefined, origin);
  let returned = false;
  const result = send(wrap, { ...request, max_tokens: 8192 }).then(response => { returned = true; return response; });
  await sent;
  assert.equal(returned, false);
  complete();
  const response = await result;
  assert.equal(visible(await response.text()), "Opening. Complete.");
});

test("the native JSON caller gets validated complete content and failures never look successful", async () => {
  const ok = vertexFetch(async () => upstream(frame([tool("正文完整。", false)], "STOP"),
    { usageMetadata: { totalTokenCount: 17 } }), () => ({ mode: "stream" }), undefined, origin);
  const payload = { ...request, max_tokens: 8192, stream: false };
  const result = await send(ok, payload);
  assert.match(result.headers.get("content-type"), /json/);
  const json = await result.json();
  assert.equal(json.responseContent.parts[0].text, "正文完整。");
  assert.equal(json.usageMetadata.totalTokenCount, 17);
  const bad = vertexFetch(async () => upstream(frame([tool("Incomplete", true)])), () => ({ mode: "buffer" }), undefined, origin);
  const failure = await send(bad, payload);
  assert.equal(failure.status, 502);
  assert.match((await failure.json()).error.message, /结束状态/);
});

test("response_body compatibility consumes only the explicitly enabled helper tool", async () => {
  let outbound;
  const reply = "开头。<天气>晴</天气>正文<状态>稳定</状态><记忆>记录</记忆>";
  const wrapped = vertexFetch(async (_, init) => {
    outbound = JSON.parse(init.body);
    return upstream(frame([named("response_body", { content: reply })], "STOP"));
  }, () => ({ mode: "stream", toolMode: "response_body" }), undefined, origin);
  const payload = { ...request, max_tokens: 8192, custom_include_body: JSON.stringify({ tools: [helper],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["response_body"] } } }) };
  assert.equal(prepareNativeRequest(payload, config), null);
  assert.equal(visible(await (await send(wrapped, payload)).text()), reply);
  const added = JSON.parse(outbound.custom_include_body);
  assert.equal(added.tools[0].functionDeclarations[0].name, "response_body");
  assert.deepEqual(added.toolConfig.functionCallingConfig.allowedFunctionNames, ["response_body"]);
  assert.equal(prepareNativeRequest({ ...payload, tools: [{ type: "function", function: { name: "lookup" } }] },
    { mode: "stream", toolMode: "response_body" }), null);
  const oversized = { ...helper.functionDeclarations[0], description: "对话历史".repeat(300) };
  assert.equal(prepareNativeRequest({ ...payload, custom_include_body: { tools: [{ functionDeclarations: [oversized] }] } },
    { mode: "stream", toolMode: "response_body" }), null);
  const full = { ...oversized, description: "以下是创作的详细内容说明：\n" + oversized.description };
  const rejected = await send(wrapped, { ...payload, custom_include_body: { tools: [{ functionDeclarations: [full] }] } });
  assert.equal(rejected.status, 400);
  assert.equal((await rejected.json()).error.code, "response_body_full_mode");
});

test("preset multi-field delivery checks required fields and uses declared order", async () => {
  const declaration = { type: "function", function: { name: "soliumbra_reply", parameters: {
    ...schema({ plan: stringField, body: stringField, summary: stringField }), propertyOrdering: ["plan", "body", "summary"],
  } } };
  const payload = { ...request, max_tokens: 90000, tools: [declaration] };
  const settings = { mode: "stream", toolMode: "soliumbra" };
  const good = vertexFetch(async (_, init) => {
    assert.equal(JSON.parse(init.body).max_tokens, 65536);
    return upstream(frame([named("soliumbra_reply", { summary: "记忆", body: "正文", plan: "规划" })], "STOP"));
  }, () => settings, undefined, origin);
  assert.equal(visible(await (await send(good, payload)).text()), "规划\n\n正文\n\n记忆");
  const incomplete = vertexFetch(async () => upstream(frame([named("soliumbra_reply", { plan: "规划", body: "正文" })], "STOP")),
    () => settings, undefined, origin);
  const text = await (await send(incomplete, payload)).text();
  assert.match(text, /缺少必填栏目/);
  assert.equal(visible(text), "");
  const skipped = vertexFetch(async () => upstream(frame([{ text: "裸正文" }], "STOP")),
    () => settings, undefined, origin);
  const rejected = await (await send(skipped, payload)).text();
  assert.match(rejected, /缺少必填栏目/);
  assert.equal(visible(rejected), "");
});

test("manual Continue keeps the existing reply and strips a replayed prefix", async () => {
  const earlier = "Earlier chapters remain anchored in the original assistant message. The weather panel stays at the top.";
  const suffix = " Fresh words, status and memory.";
  const wrapped = vertexFetch(async (_, init) => {
    const payload = JSON.parse(init.body);
    assert.equal(payload.type, "continue");
    assert.equal(payload.messages[1].content, earlier);
    assert.match(payload.messages.at(-1).content, /only the new suffix/);
    return upstream(frame([tool(earlier.slice(0, 32), true)]), frame([tool(earlier.slice(32) + suffix, false)], "STOP"));
  }, () => ({ mode: "stream" }), undefined, origin);
  const response = await send(wrapped, { ...request, max_tokens: 8192, type: "continue",
    messages: [...request.messages, { role: "assistant", content: earlier }] });
  assert.equal(visible(await response.text()), suffix);
});

test("diagnostics sum reported segment usage and preserve missing data alongside visible characters", async () => {
  let calls = 0, report;
  const wrapped = vertexFetch(async (_, init) => {
    const { max_tokens } = JSON.parse(init.body);
    assert.equal(max_tokens, 20000);
    if (++calls === 1) return upstream(frame([tool("前段🙂。", true)], "MAX_TOKENS"));
    return upstream(frame([tool("后段。", false)], "STOP"), { usageMetadata: {
      promptTokenCount: 100, candidatesTokenCount: 4, thoughtsTokenCount: 2, totalTokenCount: 106,
    } });
  }, () => ({ mode: "stream", segmentTokens: 20000 }), undefined, origin, record => { report = record; });
  assert.equal(visible(await (await send(wrapped, request)).text()), "前段🙂。后段。");
  assert.deepEqual(report.segments.map(s => [s.outputBudget, s.finishReason, s.visibleChars, s.totalTokens]),
    [[20000, "MAX_TOKENS", 4, undefined], [20000, "STOP", 3, 106]]);
  assert.deepEqual(report.totals, { visibleChars: 7, reportedSegments: 1, promptTokens: 100, outputTokens: 4, thoughtTokens: 2, totalTokens: 106 });
});

test("brief usage mode can receive accounting but cancels a stalled hidden tail", async () => {
  const settings = { tag: "end", count: 1, stopUsage: "brief" };
  const closed = await restoreNativeStream(upstream(frame([tool("<end>ok</end>hidden", true)]),
    { usageMetadata: { totalTokenCount: 17 } }), settings).text();
  assert.equal(visible(closed), "<end>ok</end>");
  assert.match(closed, /totalTokenCount/);
  let cancelled = false;
  const slow = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(encode(frame([tool("<end>ok</end>", true)])))); },
    cancel() { cancelled = true; },
  }), { headers: { "content-type": "text/event-stream" } });
  assert.equal(visible(await restoreNativeStream(slow, settings).text()), "<end>ok</end>");
  assert.equal(cancelled, true);
});

test("input encoding modifies only an exact current user message, and auto may keep the original", async () => {
  const body = { messages: [{ role: "system", content: "记忆表格" }, { role: "assistant", content: "上回正文" },
    { role: "user", content: "你好，你好。<tag>世界</tag>" }] };
  const raw = body.messages.at(-1).content;
  for (const inputEncoding of ["unicode", "alternate", "table", "gbk"]) {
    const encoded = await encodeInput(body, { inputEncoding }, raw);
    assert.equal(encoded.format, inputEncoding);
    assert.notEqual(encoded.body.messages.at(-1).content, raw);
    assert.match(encoded.body.messages.at(-1).content, /<tag>/);
    assert.deepEqual(encoded.body.messages.slice(0, -1), body.messages.slice(0, -1));
  }
  assert.equal((await encodeInput(body, { inputEncoding: "unicode" }, "找不到原文")).body, body);
  assert.equal((await encodeInput(body, { inputEncoding: "auto" }, raw, text => text.length)).body, body);
  const automatic = await encodeInput(body, { inputEncoding: "auto" }, raw, text => text.includes("[VTX:GBK]") ? 10 : 20);
  assert.equal(automatic.format, "gbk");
  const history = [...body.messages, { role: "assistant", content: "尚未发送的旧楼" }];
  for (const inputScope of ["recent", "chat"]) {
    const result = await encodeInput(body, { inputEncoding: "unicode", inputScope }, raw, undefined, undefined, history);
    assert.equal(result.encodedMessages, 2);
    assert.equal(result.body.messages[0].content, "记忆表格");
    assert.notEqual(result.body.messages[1].content, "上回正文");
  }
});

test("a heart or numeric comparison cannot swallow Han text before a closing bracket or tag", async () => {
  const raw = '<3 甲 > <3 乙<标签 属性="保留">丙</标签>\r<3 丁\n```中文代码```';
  const body = { messages: [{ role: "user", content: raw }] };
  for (const inputEncoding of ["unicode", "alternate", "table", "gbk"]) {
    const result = await encodeInput(body, { inputEncoding }, raw);
    const text = result.body.messages[0].content.split("\n").slice(1).join("\n");
    assert.doesNotMatch(text, /[甲乙丙丁]/);
    assert.ok(text.startsWith("<3 "));
    assert.ok(text.includes('<标签 属性="保留">'));
    assert.ok(text.includes("</标签>\r<3 "));
    assert.ok(text.endsWith("\n```中文代码```"));
    assert.equal(body.messages[0].content, raw);
  }
});

test("recent TT floors survive CRLF + trimming and single tags without changing the transmitted layout", async () => {
  const history = [
    { role: "assistant", content: "更早一楼" }, { role: "assistant", content: "离开" },
    { role: "assistant", content: "\r\n 甲\r\n乙  " }, { role: "user", content: "  丙\r\n丁\t" },
  ];
  const messages = [{ role: "system", content: "离开" }, history[0],
    { role: "assistant", content: "<离开>离开</离开>" },
    { role: "assistant", content: "甲\n乙" }, { role: "user", content: "\t丙\n丁  " }];
  const sent = [], records = [];
  const wrapped = vertexFetch(async (_, init) => {
    sent.push(JSON.parse(init.body));
    return upstream(frame([tool("ok", false)], "STOP"));
  }, () => ({ ...config, inputEncoding: "unicode", inputScope: "recent" }), undefined, origin,
  report => records.push(report), { readInput: () => history.at(-1).content, readHistory: () => history });
  const response = await wrapped(route, { method: "POST", body: JSON.stringify({ ...request, messages }) });
  assert.equal(visible(await response.text()), "ok");
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].messages.slice(0, 2), messages.slice(0, 2));
  assert.ok(sent[0].messages[2].content.endsWith("\n<离开>\\u79bb\\u5f00</离开>"));
  assert.ok(sent[0].messages[3].content.endsWith("\n\\u7532\n\\u4e59"));
  // The built-in delivery mode appends a separate tool instruction.
  const [input, instruction] = sent[0].messages[4].content.split("\n\n");
  assert.ok(input.endsWith("\n\t\\u4e19\n\\u4e01  "));
  assert.match(instruction, /vertex_deliver_text/);
  assert.equal(records.at(-1).events.find(e => e.stage === "input-encoding").count, 3);
  assert.doesNotMatch(JSON.stringify(records), /离开|更早一楼/);
});

test("normalization stays role scoped, rejects ambiguous repeats and does not search preset fragments", async () => {
  const assistant = content => ({ role: "assistant", content });
  const settings = { inputScope: "recent", inputEncoding: "unicode" };
  for (const [messages, history] of [
    [[assistant(" 离开 "), assistant("离开")], [assistant("离开")]],
    [[assistant("离开")], [assistant("离开\r\n"), assistant(" 离开 ")]],
    [[assistant("<标签>离开</标签>"), assistant("离开")], [assistant("离开")]],
    [[assistant("<标签>离开</标签>")], [assistant("离开"), assistant("<标签>离开</标签>")]],
    [[assistant("<离开>正文</离开>"), assistant("预设：离开"), assistant("离开\n其他文字"),
      assistant("<离开>离开</别处>"), assistant('<指令 动作="离开">离开</指令>'),
      { role: "user", content: "离开" }, { role: "system", content: "离开" }], [assistant("离开")]],
  ]) {
    const body = { messages };
    const result = await encodeInput(body, settings, undefined, undefined, undefined, history);
    assert.equal(result.body, body);
    assert.equal(result.reason, "no-exact-chat-match");
  }
});

test("normalized history keeps original CRLF and current mode skips stale users, tools and attachments", async () => {
  const content = "\t前文\r\n后文 \r";
  const raw = "前文\n后文";
  const user = { role: "user", content };
  const settings = { inputEncoding: "unicode", inputScope: "chat" };
  const body = { messages: [user, { role: "user", content: "其他" }] };
  const result = await encodeInput(body, settings, undefined, undefined, undefined, [{ role: "user", content: raw }]);
  assert.ok(result.body.messages[0].content.endsWith("\n\t\\u524d\\u6587\r\n\\u540e\\u6587 \r"));
  assert.equal(result.body.messages[1], body.messages[1]);
  assert.equal((await encodeInput(body, { ...settings, inputScope: "current" }, raw)).body, body);
  for (const message of [{ ...user, tool_calls: [{}] }, { ...user, native: {} }, { ...user, function_call: {} },
    { ...user, content: [{ type: "text", text: raw }] }]) {
    const original = { messages: [message] };
    assert.equal((await encodeInput(original, settings, raw)).body, original);
  }
  const continuation = { messages: [user], type: "continue" };
  assert.equal((await encodeInput(continuation, settings, raw)).body, continuation);
});

test("Vertex empty function-call terminator allows STOP and final usage to reach the client", async () => {
  const usageMetadata = { promptTokenCount: 52, candidatesTokenCount: 32, totalTokenCount: 84 };
  for (const name of ["vertex_deliver_text", "response_body"]) {
    const records = [];
    let calls = 0;
    const wrapped = vertexFetch(async (_, init) => {
      calls++;
      assert.equal(JSON.parse(init.body).max_tokens, 65535);
      const start = tool("前段", true);
      start.functionCall.name = name;
      return upstream(frame([start]), frame([{ functionCall: { partialArgs: [
        { jsonPath: "$.content", stringValue: "完整。" },
      ], willContinue: true } }]), frame([{ functionCall: {} }]),
      { ...frame([{ text: "" }], "STOP"), usageMetadata }, "[DONE]");
    }, () => ({ mode: "stream", segmentTokens: 65535, toolMode: name === "response_body" ? name : "builtin" }),
    undefined, origin, record => records.push(record));
    const output = await (await send(wrapped, request)).text();
    assert.equal(visible(output), "前段完整。");
    assert.match(output, /"finishReason":"STOP"/);
    assert.match(output, /"totalTokenCount":84/);
    assert.doesNotMatch(output, /"error"|"functionCall"/);
    assert.equal(calls, 1);
    assert.equal(records.at(-1).outcome, "finished");
    assert.equal(records.at(-1).totals.visibleChars, 5);
  }
});

test("a last argument chunk with omitted continuation flags completes the call", async () => {
  const response = upstream(frame([tool("前段", true)]), frame([{ functionCall: { partialArgs: [
    { jsonPath: "$.content", stringValue: "完成。" },
  ] } }], "STOP"), "[DONE]");
  const output = await restoreNativeStream(response, config).text();
  assert.equal(visible(output), "前段完成。");
  assert.match(output, /"finishReason":"STOP"/);
  assert.doesNotMatch(output, /"error"/);
});

test("closed call without STOP and STOP without call closure report distinct failures", async () => {
  const cases = [
    { tail: [frame([{ functionCall: {} }])], outcome: "missing-finish-reason" },
    { tail: [frame([{ text: "" }], "STOP")], outcome: "unfinished-function-call" },
    { tail: [frame([{ functionCall: { willContinue: true } }], "STOP")], outcome: "unfinished-function-call" },
  ];
  for (const { tail, outcome } of cases) {
    const records = [];
    const wrapped = vertexFetch(async () => upstream(frame([tool("部分正文", true)]), ...tail),
      () => config, undefined, origin, record => records.push(record));
    const output = await (await send(wrapped, request)).text();
    assert.equal(visible(output), "部分正文");
    assert.match(output, /"error"/);
    assert.equal(records.at(-1).outcome, "stream-error");
    assert.equal(records.at(-1).errorCode, outcome);
  }
});

test("missing terminal, unresolved continuation and malformed call remain errors", async () => {
  for (const reason of [undefined, "CONTINUATION", "MALFORMED_FUNCTION_CALL", "STOP"]) {
    const output = await restoreNativeStream(upstream(frame([tool("partial", true)], reason)), config).text();
    assert.match(output, /"error":/);
    if (reason === undefined) assert.equal(visible(output), "partial");
  }
});

test("Google length and filter statuses pass through", async () => {
  for (const reason of ["MAX_TOKENS", "SAFETY"]) {
    const output = await restoreNativeStream(upstream(frame([tool("partial", true)], reason)), config).text();
    assert.ok(output.includes(reason));
    assert.doesNotMatch(output, /"error":/);
  }
});

test("a complete final event without a blank separator still delivers finish and usage", async () => {
  const usageMetadata = { candidatesTokenCount: 5, totalTokenCount: 11 };
  const response = new Response(encode(frame([tool("正文", true)])) +
    `data: ${JSON.stringify({ ...frame([tool("完成", false)], "STOP"), usageMetadata })}`,
  { headers: { "content-type": "text/event-stream" } });
  const output = await restoreNativeStream(response, config).text();
  assert.equal(visible(output), "正文完成");
  assert.match(output, /"finishReason":"STOP"/);
  assert.match(output, /"totalTokenCount":11/);
  assert.doesNotMatch(output, /"error":/);
});

const storySettings = { mode: "stream", toolMode: "custom", customTool: "submit_story_output" };
const storyTool = { type: "function", function: { name: storySettings.customTool, parameters: schema({ response: stringField }) } };
const storyPayload = { ...request, tools: [storyTool] };

const twinSettings = { mode: "stream", toolMode: "twintail", retryCount: 1, retrySeconds: 0 };
const twinTool = { type: "function", function: { name: "submit_story_output",
  description: "Emit the entire reply inside this tool. Place every part of the answer in the response field and do not write plain assistant text outside this tool call.",
  parameters: schema({ response: { type: "string", description: "Complete reply text following all requested tags and structure." } }) } };
const curtain = { ...request, messages: [{ role: "system", content: "<xml_curtain_staging_contract>" },
  { role: "user", content: [{ type: "text", text: "[Curtain Staging: 3]" }] }] };
const staged = { ...request, json_schema: { name: "staged_manuscript_4", value: schema(Object.fromEntries(
  [1, 2, 3, 4].map(i => ["seg_" + i, schema({ beat: stringField, text: stringField })]))) } };

test("TwinTail keeps the first prompt intact and continues only response", async () => {
  const sent = [];
  const wrapped = vertexFetch(async (_, init) => {
    sent.push(JSON.parse(init.body));
    return upstream(frame([named("submit_story_output", { response: sent.length === 1 ? "上" : "下" })],
      sent.length === 1 ? "MAX_TOKENS" : "STOP"));
  }, () => twinSettings, undefined, origin);
  const output = await send(wrapped, { ...request, tools: [twinTool], tool_choice: "auto" });
  assert.equal(visible(await output.text()), "上下");
  assert.deepEqual(sent[0].messages, request.messages);
  assert.match(sent[1].messages.at(-1).content, /放进 response/);
  assert.equal(JSON.parse(sent[0].custom_include_body).toolConfig.functionCallingConfig.streamFunctionCallArguments, true);
});

test("TwinTail passes unrelated, mixed, disabled, and multi-field calls through", () => {
  for (const data of [request, storyPayload, { ...request, tools: [twinTool], tool_choice: "none" },
    { ...request, tools: [twinTool, storyTool], tool_choice: { function: { name: "submit_story_output" } } },
    { ...request, tools: [{ ...twinTool, function: { ...twinTool.function, parameters: schema({
      ...twinTool.function.parameters.properties, note: stringField }) } }] }]) {
    assert.equal(prepareNativeRequest(data, twinSettings), null);
  }
});

test("TwinTail staged streams retry only before content and keep the helper envelope", async () => {
  for (const payload of [curtain, staged]) {
    let calls = 0;
    const raw = payload === staged ? '{"seg_1":{"beat":"a","text":"甲"}}' : '<act_curtain index="1">甲</act_curtain>';
    const wrapped = vertexFetch(async (_, init) => {
      assert.deepEqual(JSON.parse(init.body), payload);
      if (++calls === 1) return payload === staged ? new Response("", { status: 429 }) : upstream({ error: { code: 503 } });
      return upstream(frame([{ text: raw }], "STOP"), "[DONE]");
    }, () => twinSettings, undefined, origin);
    assert.equal(visible(await (await send(wrapped, payload)).text()), raw);
    assert.equal(calls, 2);
  }
  let calls = 0;
  const wrapped = vertexFetch(async () => {
    calls++;
    return upstream(frame([{ text: "已收到" }]), { error: { code: 503 } });
  }, () => twinSettings, undefined, origin);
  assert.match(await (await send(wrapped, curtain)).text(), /503/);
  assert.equal(calls, 1);
});

test("TwinTail cannot be double wrapped, even with the default tool or a dry run", async () => {
  assert.equal(prepareNativeRequest(curtain, config), null);
  assert.equal(prepareNativeRequest({ ...request, tools: [twinTool], dryRun: true }, twinSettings), null);
  const records = [];
  const wrapped = vertexFetch(async () => upstream(frame([{ text: "前半" }]), "[DONE]"),
    () => twinSettings, undefined, origin, item => records.push(item));
  const text = await (await send(wrapped, staged)).text();
  assert.equal(visible(text), "前半");
  assert.doesNotMatch(text, /"error"|STOP/);
  assert.equal(records.at(-1).events.at(-1).errorCode, "missing-finish-reason");
});

test("named custom field survives partial frames, snapshots and continuation", async () => {
  const sent = [];
  const wrapped = vertexFetch(async (_, init) => {
    sent.push(JSON.parse(init.body));
    if (sent.length > 1) return upstream(frame([named("submit_story_output", { response: "尾。" })], "STOP"));
    const partial = path => ({ functionCall: { name: storySettings.customTool, willContinue: true,
      partialArgs: [{ jsonPath: path, stringValue: "文" }] } });
    return upstream(frame([partial("$.response"), partial("$['response']"), partial('$["response"]')]),
      frame([named("submit_story_output", { response: "文文文中" })], "MAX_TOKENS"));
  }, () => storySettings, undefined, origin);
  assert.equal(visible(await (await send(wrapped, storyPayload)).text()), "文文文中尾。");
  assert.equal(sent.length, 2);
  assert.match(sent[1].messages.at(-1).content, /放进 response/);
});

test("custom buffered JSON respects stop tags", async () => {
  const wrapped = vertexFetch(async () => upstream(frame([named(storySettings.customTool,
    { response: "<end>故事</end>多余文字" })], "STOP")),
    () => ({ ...storySettings, mode: "buffer", tag: "end" }), undefined, origin);
  const result = await send(wrapped, { ...storyPayload, stream: false, max_tokens: 8000 });
  assert.equal((await result.json()).responseContent.parts[0].text, "<end>故事</end>");
});

test("tool history and multiple functions require an unambiguous current selection", () => {
  const mixed = { ...storyPayload, tools: [{ type: "function", function: { name: "lookup" } }, storyTool],
    messages: [{ role: "assistant", tool_calls: [{ id: "a" }] }, { role: "tool", tool_call_id: "a", content: "OK" }, ...request.messages] };
  assert.equal(prepareNativeRequest(mixed, storySettings), null);
  const chosen = { ...mixed, tool_choice: { type: "function", function: { name: storySettings.customTool } } };
  const result = prepareNativeRequest(chosen, storySettings);
  assert.deepEqual(result.messages.slice(0, 2), mixed.messages.slice(0, 2));
  assert.deepEqual(JSON.parse(result.custom_include_body).tools[0].functionDeclarations.map(t => t.name), [storySettings.customTool]);
  assert.equal(prepareNativeRequest({ ...chosen, tools: [storyTool, storyTool] }, storySettings), null);
  assert.equal(prepareNativeRequest({ ...chosen, toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: ["lookup"] } } }, storySettings), null);
  for (const parameters of [schema({ response: stringField }, []), schema({ response: { type: "number" } }), schema({ a: stringField, b: stringField })]) {
    assert.equal(prepareNativeRequest({ ...storyPayload, tools: [{ type: "function", function: { name: storySettings.customTool, parameters } }] }, storySettings), null);
  }
});

test("native ANY target handles sibling functions and honors disabled tools", () => {
  const config = { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [storySettings.customTool] } };
  const payload = { ...request, custom_include_body: {
    tools: [{ functionDeclarations: [{ name: "lookup" }, storyTool.function] }], toolConfig: config,
  } };
  const result = prepareNativeRequest(payload, storySettings);
  assert.equal(JSON.parse(result.custom_include_body).tools[0].functionDeclarations[0].name, storySettings.customTool);
  assert.equal(prepareNativeRequest({ ...payload, toolConfig: config }, storySettings), null);
  assert.equal(prepareNativeRequest({ ...request, tool_choice: "none" }, { mode: "stream" }), null);
});
