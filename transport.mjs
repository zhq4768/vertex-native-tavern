import { bufferReply, builtinTool, chooseTool, explicitlySelected, deliveryMode, formatUsage, stopUsageMode, tagNamePattern, twinStaging, usageSummary } from "./delivery.mjs";
import { encodeInput } from "./input.mjs";

const endpoint = "/api/backends/chat-completions/generate";
const segmentBudget = 32768;
const maxSegments = 5;
export const resumeRetryDefaults = { retryCount: 3, retrySeconds: 10 };
const transientStatuses = new Set([429, 503]);
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);
const apiErrorLabel = /^\[API\s*(?:Error|错误|錯誤)\]/i;
const statusMessage = /\b(?:http(?:\s+status)?|status(?:\s+code)?)\s*[:=]?\s*(429|503)\b|\b(503)\s+(?:Service\s+)?Unavailable\b|\b(429)\s+(?:Too\s+Many\s+Requests|Resource\s+Exhausted)\b/i;
const nativeToolFields = ["toolCall", "toolResponse", "functionCall", "functionResponse", "executableCode", "codeExecutionResult"];
const validRegion = value => typeof value === "string" && value.length <= 63 &&
  /^(?:global|us|eu|[a-z]+(?:-[a-z]+)+\d+)$/.test(value);

export function parseFallbackRegions(value) {
  const regions = [...new Set((typeof value === "string" ? value : "").trim().split(/[\s,，]+/).filter(Boolean))];
  return regions.length <= 2 && regions.every(validRegion) ? regions : null;
}

function statusFromMessage(message) {
  const match = statusMessage.exec(message);
  if (match) return Number(match[1] || match[2] || match[3]);
  if (/\bRESOURCE_EXHAUSTED\b/i.test(message)) return 429;
  if (/\bUNAVAILABLE\b/i.test(message)) return 503;
  return 0;
}
const terminal = new Set(["STOP", "MAX_TOKENS", "SAFETY", "RECITATION", "BLOCKLIST",
  "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "MODEL_ARMOR"]);

function transientStatus(data) {
  if (data.promptFeedback?.blockReason) return 0;
  if (object(data.error)) {
    const code = Number(data.error.code);
    if (code >= 400 && code <= 599) return transientStatuses.has(code) ? code : 0;
    if (data.error.status === "UNAVAILABLE") return 503;
    if (data.error.status === "RESOURCE_EXHAUSTED") return 429;
    return statusFromMessage(data.error.message || "");
  }
  const candidate = data.candidates?.[0];
  const content = candidate?.content;
  const text = content?.parts?.[0]?.text;
  // The TauriTavern bridge sends its API errors as a role-less text part.
  if (candidate?.finishReason || content?.role || content?.parts?.length !== 1 ||
      typeof text !== "string" || !apiErrorLabel.test(text)) return 0;
  return statusFromMessage(text);
}

function retryDelay(headers, seconds, attempt, error) {
  const ceiling = Math.max(seconds * 1000, 120000);
  const base = Math.min(seconds * 1000 * 2 ** attempt, ceiling);
  let delay = base + (attempt ? Math.floor(Math.random() * Math.min(base / 4, ceiling - base)) : 0);
  const header = headers.get("Retry-After")?.trim();
  if (header) {
    const hint = /^\d+$/.test(header) ? Number(header) * 1000 : Date.parse(header) - Date.now();
    if (hint > 300000) return null;
    if (Number.isFinite(hint)) delay = Math.max(hint, delay);
  }
  for (const detail of Array.isArray(error?.details) ? error.details : []) {
    if (detail?.['@type'] !== 'type.googleapis.com/google.rpc.RetryInfo') continue;
    const hint = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay || "");
    if (hint && Number(hint[1]) > 300) return null;
    if (hint) delay = Math.max(Number(hint[1]) * 1000, delay);
  }
  return delay;
}

function waitForRetry(delay, signal) {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", abort);
      resolve();
    }, delay);
    function abort() {
      clearTimeout(timeout);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

function nextRetry(state, headers, error) {
  if (!state || state.attempts >= state.count) return null;
  return retryDelay(headers, state.seconds, state.attempts, error);
}

async function retryHttp(response, state) {
  while (transientStatuses.has(response.status) && state.attempts < state.count) {
    // TauriTavern normally forwards HTTP failures as SSE. The HTTP fallback
    // also handles structured hints when the bridge returns a JSON response.
    const payload = response.headers.get("content-type")?.includes("json")
      ? await response.clone().json().catch(() => null) : null;
    const delay = nextRetry(state, response.headers, payload?.error);
    if (delay === null) break;
    try { await response.body?.cancel(); } catch {}
    response = await state.retry(delay, response.status, ++state.attempts);
  }
  return response;
}

export function prepareNativeRequest(body, settings) {
  const mode = deliveryMode(settings);
  if (mode === "off" || body.chat_completion_source !== "vertexai" || ["quiet", "impersonate"].includes(body.type) ||
      !Array.isArray(body.messages) ||
      body.reverse_proxy || !/^gemini-[\w.-]+$/i.test(body.model || "") ||
      /image|nano-banana|embedding/i.test(body.model) ||
      (settings.model && settings.model !== body.model) ||
      body.functions?.length ||
      body.function_call || body.messages.some(m => !object(m)) ||
      body.json_schema || body.responseSchema || (body.response_format && body.response_format.type !== "text") ||
      (body.responseMimeType && body.responseMimeType !== "text/plain") ||
      (body.n ?? 1) !== 1 || (body.best_of ?? 1) !== 1 || body.enable_web_search || body.use_google_search ||
      body.use_url_context || body.request_images) return null;
  if (body.dryRun || twinStaging(body)) return null;
  let added = body.custom_include_body;
  if (added == null || (typeof added === "string" && !added.trim())) added = {};
  else if (typeof added === "string") {
    try { added = JSON.parse(added); } catch { return null; }
  }
  if (!object(added) || ("generationConfig" in added && !object(added.generationConfig)) ||
      "continuationToken" in added || "responseSchema" in added || "responseJsonSchema" in added || "responseMimeType" in added ||
      ["candidateCount", "responseSchema", "responseJsonSchema", "responseMimeType"].some(k => k in (added.generationConfig || {}))) return null;
  const declaration = chooseTool(body, added, settings);
  if (!declaration) return null;
  const { name } = declaration;
  if (body.messages.some(m => Array.isArray(m.native?.gemini?.content?.parts) &&
      m.native.gemini.content.parts.some(p => p?.executableCode || p?.codeExecutionResult))) return null;
  if ((!declaration.parametersJsonSchema || !explicitlySelected(body, added, name)) &&
      body.messages.some(m => m.role === "tool" || m.role === "function" || m.tool_calls?.length ||
        (Array.isArray(m.native?.gemini?.content?.parts) && m.native.gemini.content.parts.some(part =>
          object(part) && nativeToolFields.some(field => field in part))))) return null;
  const fields = Object.keys((declaration.parametersJsonSchema ?? declaration.parameters).properties);
  const continuation = body.type === "continue";
  const instruction = `Deliver the visible reply through ${name} once.${fields.length === 1 ? ` Put the reply in ${fields[0]}.` : ""} Preserve the requested language, formatting and section order.` +
    (continuation ? " Start at the exact end of the previous assistant reply. Return only the new suffix, without a recap, heading, repeated opening or a second copy of earlier sections." : "");
  const messages = [...body.messages];
  const last = messages.at(-1);
  // TwinTail has already attached its own delivery instructions.
  if (settings.toolMode !== "twintail") {
    if (last?.role === "user" && typeof last.content === "string") {
      messages[messages.length - 1] = { ...last, content: last.content + "\n\n" + instruction };
    } else if (last?.role === "user" && Array.isArray(last.content)) {
      messages[messages.length - 1] = { ...last, content: [...last.content, { type: "text", text: instruction }] };
    } else {
      messages.push({ role: "user", content: instruction });
    }
  }
  const { tools, toolConfig, tool_config: legacyConfig, tool_choice, ...request } = body;
  const { tool_config, ...additional } = added;
  return { ...request, stream: true, messages, custom_include_body: JSON.stringify({
    ...additional,
    tools: [{ functionDeclarations: [declaration] }],
    toolConfig: { functionCallingConfig: { mode: "ANY", allowedFunctionNames: [name],
      streamFunctionCallArguments: mode === "stream" && body.stream === true } },
  }) };
}

function helperFullMode(body) {
  const match = declaration => declaration?.name === "response_body" &&
    typeof declaration.description === "string" && declaration.description.startsWith("以下是创作的详细内容说明");
  if (Array.isArray(body.tools) && body.tools.some(tool => match(tool?.function))) return true;
  try {
    const bodyExtras = typeof body.custom_include_body === "string" ? JSON.parse(body.custom_include_body) : body.custom_include_body;
    return Array.isArray(bodyExtras?.tools) && bodyExtras.tools.some(tool =>
      Array.isArray(tool?.functionDeclarations) && tool.functionDeclarations.some(match));
  } catch { return false; }
}

export function tagRule(settings) {
  const { tag, exempt = "", count = 1 } = settings;
  if (!tagNamePattern.test(tag || "") || (exempt && (!tagNamePattern.test(exempt) || exempt === tag)) ||
      !Number.isInteger(count) || count < 1 || count > 999) return null;
  const markers = new Map();
  for (const name of exempt ? [tag, exempt] : [tag]) {
    markers.set("<" + name + ">", [name, 1]);
    markers.set("</" + name + ">", [name, -1]);
  }
  const max = Math.max(...[...markers.keys()].map(key => key.length));
  let pending = "", depth = 0, exemptDepth = 0, pairs = 0;
  return text => {
    const source = pending + text;
    for (let i = source.indexOf("<"); i !== -1; i = source.indexOf("<", i + 1)) {
      const end = source.indexOf(">", i + 1);
      if (end < 0 || end - i >= max) continue;
      const marker = markers.get(source.slice(i, end + 1));
      if (!marker) continue;
      const [name, change] = marker;
      if (name === exempt) exemptDepth = Math.max(0, exemptDepth + change);
      else if (!exemptDepth && (change > 0 || depth > 0)) {
        depth += change;
        if (!depth && ++pairs === count) return end + 1 - pending.length;
      }
    }
    const tail = source.slice(-(max - 1));
    const start = tail.lastIndexOf("<");
    const suffix = start < 0 ? "" : tail.slice(start);
    pending = [...markers.keys()].some(marker => marker !== suffix && marker.startsWith(suffix)) ? suffix : "";
    return null;
  };
}

class StreamProtocolError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function createDecoder(settings, delivery = {}) {
  const cut = tagRule(settings);
  const name = delivery.name ?? builtinTool;
  const fieldValues = new Map();
  let previous = "", finish = "", incompleteArgs = false, hasText = false, usedTool = false;
  const body = [];
  let segmentStart = 0, buffered = "", replayOffset = 0;
  let replay = delivery.previousReply ?? "";
  let overlap = replay.slice(-2048);
  function accept(text = "", flush = false) {
    if (replayOffset) {
      const expected = replay.slice(replayOffset, replayOffset + text.length);
      if (!flush && text === expected && replayOffset + text.length < replay.length) {
        replayOffset += text.length;
        return "";
      }
      let common = 0;
      while (common < expected.length && text[common] === expected[common]) common++;
      text = text.slice(common);
      replay = "";
      replayOffset = 0;
    }
    if (overlap) {
      buffered += text;
      const probe = replay.slice(0, 64);
      if (probe.length === 64 && buffered.startsWith(probe)) {
        text = buffered.slice(64);
        replayOffset = 64;
        overlap = buffered = "";
        return accept(text, flush);
      }
      if (!flush && (probe.startsWith(buffered) || overlap.includes(buffered))) return "";
      text = buffered;
      for (let length = Math.min(text.length, overlap.length); length >= 32; length--) {
        if (overlap.endsWith(text.slice(0, length))) {
          text = text.slice(length);
          break;
        }
      }
      overlap = buffered = replay = "";
    }
    return text;
  }
  return {
    frame(data, canContinue = false) {
      if (data.error || data.promptFeedback?.blockReason) return { data, end: true, status: "上游结束或拦截" };
      if (delivery.staging) {
        const reason = data.candidates?.[0]?.finishReason ?? data.choices?.[0]?.finish_reason;
        if (reason && reason !== "FINISH_REASON_UNSPECIFIED") finish = reason;
        return { data };
      }
      for (const choice of data.choices || []) {
        const { native } = choice.delta || {};
        const parts = native?.gemini?.content?.parts;
        if (native?.gemini && (usedTool || (Array.isArray(parts) &&
            parts.some(part => part?.functionCall?.name === name)))) {
          // The final TauriTavern snapshot feeds chat history. Use the restored
          // visible message for future turns when this snapshot contains our tool.
          delete native.gemini;
          if (Object.keys(native).length === 0) delete choice.delta.native;
        }
      }
      if (data.candidates?.length > 1) throw new Error("收到多个候选，无法确定正文");
      const candidate = data.candidates?.[0];
      if (!candidate) return { data };
      const reason = candidate.finishReason;
      const parts = [];
      let stopped = false;
      for (const part of candidate.content?.parts || []) {
        const call = part.functionCall;
        let text;
        if (call?.name === name || (incompleteArgs && call && !call.name)) {
          usedTool = true;
          if (delivery.fields) {
            for (const arg of call.partialArgs ?? []) {
              const field = arg.jsonPath?.slice(2);
              if (delivery.fields.includes(field) && typeof arg.stringValue === "string") {
                fieldValues.set(field, (fieldValues.get(field) ?? "") + arg.stringValue);
              }
            }
            for (const field of delivery.fields) {
              const snapshot = call.args?.[field];
              if (typeof snapshot === "string") {
                if (!snapshot.startsWith(fieldValues.get(field) ?? "")) throw new Error("正文栏目参数前后不一致");
                fieldValues.set(field, snapshot);
              }
            }
            incompleteArgs = call.willContinue ?? call.partialArgs?.at(-1)?.willContinue ?? false;
            continue;
          }
          const field = delivery.field ?? "content";
          const paths = [`$.${field}`, `$['${field}']`, `$["${field}"]`];
          const pieces = (call.partialArgs || []).filter(arg => paths.includes(arg.jsonPath));
          if (call.partialArgs?.length !== undefined && pieces.length !== call.partialArgs.length) {
            throw new Error("收到未预期的正文字段");
          }
          if (!pieces.length && typeof call.args?.[field] === "string") {
            if (!call.args[field].startsWith(previous)) throw new Error("工具参数前后不一致");
            text = call.args[field].slice(previous.length);
            incompleteArgs = call.willContinue === true;
          } else {
            text = pieces.map(arg => typeof arg.stringValue === "string" ? arg.stringValue : "").join("");
            // Vertex omits false continuation flags, including on the final empty call frame.
            incompleteArgs = (call.willContinue ?? pieces.at(-1)?.willContinue) === true;
          }
          previous += text;
        } else if (typeof part.text === "string" && !part.thought) {
          if (apiErrorLabel.test(part.text) && !candidate.finishReason) {
            return { data, end: true, status: "TauriTavern 报告上游错误" };
          }
          text = part.text;
        } else {
          if (call) throw new Error("收到未预期的函数调用");
          parts.push(part);
          continue;
        }
        if (text) {
          text = accept(text);
        }
        if (text) {
          hasText = true;
          const end = cut?.(text) ?? null;
          const delivered = end === null ? text : text.slice(0, end);
          body.push(delivered);
          parts.push(call ? { text: delivered } : { ...part, text: delivered });
          if (end !== null) { stopped = true; break; }
        }
      }
      if (!stopped && reason && reason !== "FINISH_REASON_UNSPECIFIED") {
        if (delivery.fields && reason === "STOP") {
          if (!usedTool || incompleteArgs || delivery.required.some(field => !fieldValues.get(field)?.trim())) {
            throw new Error("预设正文工具缺少必填栏目或参数尚未闭合");
          }
          buffered += delivery.fields.map(field => fieldValues.get(field)).filter(Boolean).join("\n\n");
        }
        const tail = delivery.fields && usedTool ? buffered : accept("", true);
        if (tail) {
          const end = cut?.(tail) ?? null;
          const delivered = end === null ? tail : tail.slice(0, end);
          hasText = true;
          body.push(delivered);
          parts.push({ text: delivered });
          stopped = end !== null;
        }
      }
      if (stopped) {
        finish = "STOP";
        return { data: { candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts } }] },
          tagStopped: true };
      }
      if (canContinue && !delivery.fields && ["MAX_TOKENS", "MALFORMED_FUNCTION_CALL", "CONTINUATION"].includes(reason)) {
        const prefix = body.slice(segmentStart).some(text => text.trim()) ? body.join("") : "";
        if (prefix) {
          const { finishReason, continuationToken, ...rest } = candidate;
          return {
            data: { ...data, candidates: [{ ...rest, content: { ...candidate.content, parts } }] },
            prefix,
          };
        }
      }
      if (reason && reason !== "FINISH_REASON_UNSPECIFIED") {
        if (reason === "CONTINUATION") throw new Error("Google 要求续传；此版本的客户端扩展无法发起下一段");
        if (!terminal.has(reason)) throw new Error("上游生成未完成：" + reason);
        if (reason === "STOP" && incompleteArgs) {
          throw new StreamProtocolError("unfinished-function-call", "Google 已停止生成，但正文工具参数未闭合");
        }
        if (reason === "STOP" && !hasText) {
          throw new StreamProtocolError("empty-reply", "Google 已停止生成，但没有收到可交付的正文");
        }
        finish = reason;
      }
      return { data: { ...data, candidates: [{ ...candidate, content: { ...candidate.content, parts } }] } };
    },
    nextSegment(prefix) {
      previous = finish = buffered = "";
      incompleteArgs = hasText = false;
      segmentStart = body.length;
      overlap = prefix.slice(-2048);
      replay = prefix;
      replayOffset = 0;
    },
    complete() {
      if (!finish) throw new StreamProtocolError("missing-finish-reason", "上游断流，缺少结束状态");
      return "Google 结束状态：" + finish;
    },
  };
}

export function restoreNativeStream(response, settings, notify = () => {}, continuation) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  let reader = response.body.getReader();
  let decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const receive = createDecoder(settings, continuation?.delivery);
  const usageMode = stopUsageMode(settings);
  let incoming = "", sourceDone = false, ended = false, pendingPrefix = "";
  let tagStopped = false, receivedStopUsage = false, upstreamFinish, usageSeen = false;
  let tailDeadline, visibleChars = 0, usage = {};
  let retryState = continuation?.retryState;
  let responseHeaders = response.headers;
  let bytesRead = 0, lastRead;
  const report = continuation?.report ?? (() => {});
  const reportReadEnd = stage => report(stage, { bytesRead, lastReadAgoMs: lastRead === undefined
    ? null : Math.round(performance.now() - lastRead) });
  const event = value => encoder.encode("data: " + (typeof value === "string" ? value : JSON.stringify(value)) + "\n\n");
  const reportSegment = () => report("segment-finish", { visibleChars, finishReason: upstreamFinish,
    outputBudget: continuation?.budget?.(), ...usage });
  async function stop(controller, status, outcome, fields = {}) {
    ended = true;
    notify(status);
    reportSegment();
    report("end", { outcome, usageSeen, ...fields });
    controller.enqueue(event("[DONE]"));
    controller.close();
    try { await reader.cancel(); } catch {}
  }
  function finishTagged(controller) {
    if (usageMode !== "immediate") {
      controller.enqueue(event({ candidates: [{ index: 0, finishReason: "STOP", content: { role: "model", parts: [] } }] }));
    }
    return stop(controller, receivedStopUsage ? "已按标签截停，已收到上游用量" : "已按标签截停，未收到后续用量",
      "tag-stop", { finishReason: upstreamFinish, usageAfterTag: receivedStopUsage });
  }
  function finishStream(controller) {
    if (tagStopped) return finishTagged(controller);
    if (continuation?.delivery?.staging && !upstreamFinish) {
      // Report missing metadata without injecting an error into the helper's staged reply.
      return stop(controller, "双马尾分段流缺少结束状态，请检查结尾", "stream-error", { errorCode: "missing-finish-reason" });
    }
    const outcome = upstreamFinish === "MAX_TOKENS" ? "output-limit" :
      terminal.has(upstreamFinish) && upstreamFinish !== "STOP" ? "blocked" : "finished";
    return stop(controller, receive.complete(), outcome, { finishReason: upstreamFinish });
  }
  async function attach(next) {
    if (!ended) next = await retryHttp(next, retryState);
    if (ended) {
      await next.body?.cancel();
      return;
    }
    if (!next.ok || !next.body || !next.headers.get("content-type")?.includes("text/event-stream")) {
      await next.body?.cancel();
      throw new Error("Vertex 正文续写请求未建立流，HTTP " + next.status);
    }
    reader = next.body.getReader();
    responseHeaders = next.headers;
    decoder = new TextDecoder();
    incoming = "";
    sourceDone = false;
    bytesRead = 0;
    lastRead = undefined;
  }
  async function openNext() {
    const prefix = pendingPrefix;
    pendingPrefix = "";
    try { await reader.cancel(); } catch {}
    if (ended) return;
    reportSegment();
    upstreamFinish = undefined;
    visibleChars = 0;
    usage = {};
    receive.nextSegment(prefix);
    retryState.attempts = 0;
    await attach(await continuation.open(prefix));
  }
  const stream = new ReadableStream({
    async pull(controller) {
      try {
        while (!ended) {
          const separator = /\r?\n\r?\n/.exec(incoming);
          if (!separator) {
            if (sourceDone) {
              if (!tagStopped && !upstreamFinish) reportReadEnd("upstream-eof");
              if (!pendingPrefix) return finishStream(controller);
              await openNext();
              continue;
            }
            let chunk;
            try {
              if (tailDeadline !== undefined) {
                if (performance.now() >= tailDeadline) return finishTagged(controller);
                let timer;
                try {
                  chunk = await Promise.race([reader.read(), new Promise(resolve => {
                    timer = setTimeout(resolve, Math.max(0, tailDeadline - performance.now()));
                  })]);
                } finally { clearTimeout(timer); }
                if (chunk === undefined) return finishTagged(controller);
              } else chunk = await reader.read();
            } catch (error) {
              if (!ended && error?.name !== "AbortError") reportReadEnd("body-read-error");
              throw error;
            }
            if (ended) return;
            const { value, done } = chunk;
            sourceDone = done;
            if (value?.byteLength) {
              bytesRead += value.byteLength;
              lastRead = performance.now();
            }
            incoming += decoder.decode(value, { stream: !done });
            // Some TauriTavern bridges close immediately after the final data line.
            if (done && incoming.trim()) incoming += "\n\n";
            continue;
          }
          const block = incoming.slice(0, separator.index);
          incoming = incoming.slice(separator.index + separator[0].length);
          const data = block.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5).trimStart()).join("\n");
          if (!data) continue;
          if (data.trim() === "[DONE]") {
            if (!pendingPrefix) return finishStream(controller);
            await openNext();
            continue;
          }
          const parsed = JSON.parse(data);
          Object.assign(usage, formatUsage(parsed.usageMetadata));
          const choiceReason = continuation?.delivery?.staging && parsed.choices?.[0]?.finish_reason;
          const reason = parsed.candidates?.[0]?.finishReason ?? (choiceReason === "stop" ? "STOP" :
            choiceReason === "length" ? "MAX_TOKENS" : undefined);
          if (terminal.has(reason) || ["CONTINUATION", "MALFORMED_FUNCTION_CALL"].includes(reason)) upstreamFinish = reason;
          const status = transientStatus(parsed);
          if (tagStopped) {
            if (status || parsed.error || parsed.promptFeedback?.blockReason ||
                parsed.candidates?.[0]?.content?.parts?.some(part => apiErrorLabel.test(part.text || ""))) {
              report("upstream-error", status ? { status } : {});
              return finishTagged(controller);
            }
            if (object(parsed.usageMetadata)) {
              receivedStopUsage = usageSeen = true;
              controller.enqueue(event({ usageMetadata: parsed.usageMetadata }));
              return;
            }
            continue;
          }
          if (status) {
            report("upstream-error", { status });
            if (pendingPrefix) {
              await openNext();
              continue;
            }
            const delay = nextRetry(retryState, responseHeaders, parsed.error);
            if (delay !== null) {
              try { await reader.cancel(); } catch {}
              if (ended) return;
              await attach(await retryState.retry(delay, status, ++retryState.attempts));
              continue;
            }
          }
          if (retryState && (parsed.candidates?.some(candidate => candidate.finishReason || candidate.content?.parts?.length)
              || parsed.choices?.some(choice => choice.finish_reason || Object.keys(choice.delta || {}).some(key => key !== "role")))) {
            retryState.attempts = retryState.count;
          }
          const restored = receive.frame(parsed, continuation?.available());
          if (restored.prefix) pendingPrefix = restored.prefix;
          else if (terminal.has(restored.data.candidates?.[0]?.finishReason)) pendingPrefix = "";
          if (!restored.end) {
            for (const part of restored.data.candidates?.[0]?.content?.parts ?? []) {
              if (typeof part.text !== "string" || !part.text || part.thought) continue;
              visibleChars += [...part.text].length;
              report("text");
            }
          }
          if (object(parsed.usageMetadata)) usageSeen = true;
          if (restored.tagStopped) {
            pendingPrefix = "";
            tagStopped = true;
            receivedStopUsage = object(parsed.usageMetadata);
            report("tag-stop");
            const { candidates } = restored.data;
            const [{ finishReason, ...visible }] = candidates;
            if (usageMode !== "immediate") {
              // Leave the UI stream open, but never forward the hidden tail or its history snapshot.
              controller.enqueue(event({ candidates: [visible] }));
              if (receivedStopUsage) controller.enqueue(event({ usageMetadata: parsed.usageMetadata }));
              if (usageMode === "brief") tailDeadline = performance.now() + 250;
              notify("正文已按标签截停，等待 Google 结束并回报用量");
              return;
            }
            controller.enqueue(event({ ...restored.data, ...(receivedStopUsage ? { usageMetadata: parsed.usageMetadata } : {}) }));
            return finishTagged(controller);
          }
          controller.enqueue(event(restored.data));
          if (restored.end) await stop(controller, restored.status, parsed.promptFeedback?.blockReason ? "blocked" : "upstream-error",
            { finishReason: upstreamFinish });
          return;
        }
      } catch (error) {
        if (ended) return;
        if (error?.name === "AbortError") {
          await stop(controller, "Vertex 生成已取消", "cancelled");
          return;
        }
        if (tagStopped) {
          report("tail-error");
          return finishTagged(controller);
        }
        controller.enqueue(event({ error: { code: "vertex_text_transport", message: error.message } }));
        const errorCode = error instanceof StreamProtocolError ? error.code : undefined;
        await stop(controller, error.message, "stream-error", { finishReason: upstreamFinish, errorCode });
      }
    },
    cancel(reason) {
      ended = true;
      reportSegment();
      report("end", { outcome: "cancelled", usageSeen });
      continuation?.cancel(reason);
      return reader.cancel(reason);
    },
  });
  const headers = new Headers(response.headers);
  headers.delete("content-length");
  headers.delete("content-encoding");
  return new Response(stream, { status: response.status, headers });
}

export function vertexFetch(originalFetch, readSettings, notify = () => {}, origin = location.origin, onDiagnostic = () => {}, inputOptions = {}) {
  let sequence = 0;
  return async (input, init) => {
    const settings = readSettings();
    const mode = deliveryMode(settings);
    if (mode === "off" && [undefined, "off"].includes(settings.inputEncoding)) return originalFetch(input, init);
    let url;
    const isRequest = input instanceof Request ||
      (Object.prototype.toString.call(input) === "[object Request]" && typeof input.clone === "function");
    try {
      url = new URL(isRequest ? input.url : input, origin);
    } catch { return originalFetch(input, init); }
    const method = String(init?.method ?? (isRequest ? input.method : "GET")).toUpperCase();
    if (method !== "POST" || url.origin !== origin || url.pathname !== endpoint) {
      return originalFetch(input, init);
    }
    const request = new Request(isRequest ? input.clone() : url, init);
    let payload;
    try { payload = await request.clone().json(); } catch { return originalFetch(request); }
    if (payload?.chat_completion_source !== "vertexai") return originalFetch(request);
    let prepared = prepareNativeRequest(payload, settings);
    // Do not force streaming, change the output budget, re-encode input or insert
    // a second transport. Only guard recognized live requests before first data.
    const staging = mode !== "off" && settings.toolMode === "twintail" && payload.stream === true &&
      !payload.reverse_proxy && !payload.dryRun && !["quiet", "impersonate", "continue"].includes(payload.type) &&
      (!settings.model || settings.model === payload.model) && /^gemini-/i.test(payload.model) &&
      !/image|nano-banana|embedding/i.test(payload.model) && (payload.n ?? 1) === 1 &&
      !payload.functions?.length && !payload.function_call && !payload.request_images && (payload.best_of ?? 1) === 1 &&
      !payload.enable_web_search && !payload.use_google_search && !payload.use_url_context &&
      Array.isArray(payload.messages) && payload.messages.every(object) && twinStaging(payload);
    const started = performance.now();
    const diagnostic = { request: ++sequence, startedAt: new Date().toISOString(), mode, outcome: "running", events: [], segments: [] };
    let segments = 0;
    function report(stage, fields = {}) {
      if (diagnostic.outcome !== "running") return;
      const elapsedMs = Math.round(performance.now() - started);
      if (stage === "text") {
        if (diagnostic.firstTextMs !== undefined) return;
        diagnostic.firstTextMs = elapsedMs;
      }
      if (stage === "segment-finish") diagnostic.segments.push({ segment: segments || 1, ...fields });
      if (stage === "end") Object.assign(diagnostic, { elapsedMs, totals: usageSummary(diagnostic.segments) }, fields);
      diagnostic.events.push({ stage, elapsedMs, segment: segments || 1, ...fields });
      if (diagnostic.events.length > 40) diagnostic.events.shift();
      onDiagnostic({ ...diagnostic, events: [...diagnostic.events], segments: [...diagnostic.segments] });
    }
    const headers = new Headers(request.headers);
    headers.delete("content-length");
    if ((prepared && settings.toolMode !== "twintail") || (mode === "off" && Array.isArray(payload.messages) && !payload.reverse_proxy && !payload.tools?.length)) {
      const encoded = await encodeInput(payload, settings, inputOptions.readInput?.(), inputOptions.countTokens, request.signal,
        inputOptions.readHistory?.());
      if (encoded.format) report("input-encoding", { format: encoded.format, reason: encoded.reason, count: encoded.encodedMessages });
      if (encoded.body !== payload) {
        if (prepared) prepared = prepareNativeRequest(encoded.body, settings);
        else {
          report("end", { outcome: "native-passthrough" });
          return originalFetch(new Request(request, { headers, body: JSON.stringify(encoded.body) }));
        }
      }
    }
    if (staging) {
      prepared = payload;
      report("twintail", { format: staging });
    } else if (!prepared) {
      if (mode !== "off" && settings.toolMode === "response_body" && helperFullMode(payload)) {
        const message = "酒馆助手把预设和历史放进了 response_body 工具描述。请切换为「输出防截断」后重试。";
        notify(message);
        report("end", { outcome: "input-error", status: 400 });
        return new Response(JSON.stringify({ error: { code: "response_body_full_mode", message } }),
          { status: 400, headers: { "content-type": "application/json; charset=utf-8" } });
      }
      report("end", { outcome: "native-passthrough" });
      return originalFetch(request);
    }
    const send = async (payload, signal) => {
      const options = { headers, body: JSON.stringify(payload), ...(signal ? { signal } : {}) };
      const region = validRegion(payload.vertexai_region) ? { region: payload.vertexai_region } : {};
      report("request", region);
      const response = await (isRequest
        ? originalFetch(new Request(request, options))
        : originalFetch(input, { ...init, ...options }));
      report("http", { status: response.status, ...region });
      return response;
    };
    const added = staging ? {} : JSON.parse(prepared.custom_include_body);
    const declaration = staging ? null : added.tools[0].functionDeclarations[0];
    const previousReply = payload.type === "continue" ? payload.messages.findLast(message => message.role === "assistant")?.content : undefined;
    const delivery = staging ? { staging } : { name: declaration.name, field: Object.keys((declaration.parametersJsonSchema ?? declaration.parameters).properties)[0], previousReply: typeof previousReply === "string" ? previousReply : undefined };
    if (settings.toolMode === "soliumbra") {
      const schema = declaration.parametersJsonSchema;
      const names = Object.keys(schema.properties);
      const ordering = (Array.isArray(schema.propertyOrdering) ? schema.propertyOrdering : []).filter(name => names.includes(name));
      delivery.fields = [...new Set([...ordering, ...names])];
      delivery.required = schema.required;
    }
    const originalBudget = added.generationConfig?.maxOutputTokens ?? prepared.max_tokens;
    let remaining = originalBudget;
    let sentBudget = originalBudget;
    const serviceAccount = prepared.vertexai_auth_mode === "full";
    const pinnedCache = Boolean(prepared.cachedContent || prepared.cached_content || added.cachedContent || added.cached_content);
    const selectedRegion = typeof prepared.vertexai_region === "string" ? prepared.vertexai_region.trim().toLowerCase() : "";
    const defaultGlobal = !staging && serviceAccount && !pinnedCache && !selectedRegion &&
      /^gemini-4-(?:carbon|neon|hydrogen)$/i.test(prepared.model);
    const initialPayload = defaultGlobal ? { ...prepared, vertexai_region: "global" } : prepared;
    const regionName = defaultGlobal ? "global" : selectedRegion;
    let region = validRegion(regionName) ? regionName : undefined;
    const fallbackRegions = !staging && serviceAccount && !pinnedCache && region
      ? (parseFallbackRegions(settings.fallbackRegions) ?? []).filter(fallback => fallback !== region) : [];
    const cancel = new AbortController();
    const segmented = !staging && !delivery.fields && Number.isSafeInteger(originalBudget) && originalBudget > 65536;
    const maxSegmentBudget = Number.isInteger(settings.segmentTokens) && settings.segmentTokens >= 1024 && settings.segmentTokens <= 65536
      ? settings.segmentTokens : segmentBudget;
    const makeSegment = prefix => {
      const budget = Math.min(remaining, maxSegmentBudget);
      sentBudget = budget;
      remaining -= budget;
      segments++;
      const messages = prefix ? [
        ...prepared.messages,
        { role: "assistant", content: prefix },
        { role: "user", content: `从上一条正文的最后一个字接着写，保持原来的语言和格式。请调用一次 ${delivery.name}，把新增正文放进 ${delivery.field}，写完即结束调用。` },
      ] : prepared.messages;
      const custom = added.generationConfig?.maxOutputTokens === undefined
        ? prepared.custom_include_body
        : JSON.stringify({ ...added, generationConfig: { ...added.generationConfig, maxOutputTokens: budget } });
      return { ...initialPayload, ...(region ? { vertexai_region: region } : {}), messages,
        max_tokens: budget, custom_include_body: custom };
    };
    let nextPayload = segmented ? makeSegment("") : initialPayload;
    if (delivery.fields && Number.isSafeInteger(originalBudget) && originalBudget > 65536) {
      sentBudget = 65536;
      const extra = added.generationConfig?.maxOutputTokens === undefined ? prepared.custom_include_body : JSON.stringify({
        ...added, generationConfig: { ...added.generationConfig, maxOutputTokens: sentBudget },
      });
      nextPayload = { ...initialPayload, max_tokens: sentBudget, custom_include_body: extra };
    }
    const continuationSignal = AbortSignal.any([request.signal, cancel.signal]);
    const retryCount = Number.isInteger(settings.retryCount) && settings.retryCount >= 0 && settings.retryCount <= 20
      ? settings.retryCount : resumeRetryDefaults.retryCount;
    const retrySeconds = Number.isInteger(settings.retrySeconds) && settings.retrySeconds >= 0 && settings.retrySeconds <= 300
      ? settings.retrySeconds : resumeRetryDefaults.retrySeconds;
    const retryState = { count: retryCount, seconds: retrySeconds, attempts: 0,
      retry: async (delay, status, attempt) => {
        report("retry", { status, attempt, maxAttempts: retryCount, waitMs: delay });
        const fallback = status === 429 ? fallbackRegions.shift() : undefined;
        notify(`Vertex 第 ${segments || 1} 段遇到 ${status}，${Math.round(delay / 100) / 10} 秒后${fallback ? `切到 ${fallback}` : "重试"}（${attempt}/${retryCount}）`);
        await waitForRetry(delay, continuationSignal);
        continuationSignal.throwIfAborted();
        if (fallback) {
          report("region-switch", { fromRegion: region, region: fallback });
          region = fallback;
          nextPayload = { ...nextPayload, vertexai_region: region };
        }
        return send(nextPayload, continuationSignal);
      },
    };
    let response;
    try {
      response = await retryHttp(await send(nextPayload), retryState);
    } catch (error) {
      report("end", { outcome: continuationSignal.aborted ? "cancelled" : "network-error" });
      throw error;
    }
    if (!response.ok) {
      notify("上游 HTTP " + response.status);
      report("end", { outcome: "http-error", status: response.status });
    } else if (!response.body || !response.headers.get("content-type")?.includes("text/event-stream")) {
      report("end", { outcome: "non-stream-response", status: response.status });
    }
    const restored = restoreNativeStream(response, settings, notify, {
      retryState,
      delivery,
      budget: () => sentBudget,
      report,
      available: () => segmented && remaining > 0 && segments < maxSegments && !continuationSignal.aborted,
      open: prefix => {
        continuationSignal.throwIfAborted();
        nextPayload = makeSegment(prefix);
        notify("Vertex 正文续写，第 " + segments + " 段");
        return send(nextPayload, continuationSignal);
      },
      cancel: reason => cancel.abort(reason),
    });
    if (staging) return restored;
    return mode === "buffer" || payload.stream !== true ? bufferReply(restored, payload.stream === true, request.signal) : restored;
  };
}
