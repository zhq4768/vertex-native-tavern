export const builtinTool = "vertex_deliver_text";
export const toolNamePattern = /^[A-Za-z_][\w.:-]{0,63}$/;
export const tagNamePattern = /^[A-Za-z_][\w.:~\x2d]{0,63}$/;
const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const maxResponseBytes = 32 * 1024 * 1024;

export function deliveryMode(settings) {
  if (["off", "stream", "buffer"].includes(settings.mode)) return settings.mode;
  return settings.enabled ? "stream" : "off";
}

export function stopUsageMode(settings) {
  if (["immediate", "brief", "complete"].includes(settings.stopUsage)) return settings.stopUsage;
  return settings.waitForStopUsage ? "complete" : "immediate";
}

export function explicitlySelected(body, added, name) {
  const native = added.toolConfig ?? added.tool_config ?? body.toolConfig ?? body.tool_config;
  const cfg = native?.functionCallingConfig ?? native?.function_calling_config;
  const names = cfg?.allowedFunctionNames ?? cfg?.allowed_function_names;
  return body.tool_choice?.function?.name === name ||
    (cfg?.mode === "ANY" && Array.isArray(names) && names.length === 1 && names[0] === name);
}

// The helper owns staging and must receive the unmodified JSON or curtain tags.
export function twinStaging(body) {
  if (body.tools?.length || body.tool_choice && !["auto", "none"].includes(body.tool_choice)) return "";
  const spec = body.json_schema ?? body.response_format?.json_schema;
  if (spec) {
    const n = /^staged_manuscript_(4|6|10)$/.exec(spec.name)?.[1];
    const props = (spec.value ?? spec.schema)?.properties;
    if (!n || !props) return "";
    for (let i = 1; i <= Number(n); i++) {
      const fields = props["seg_" + i]?.properties;
      if (String(fields?.beat?.type).toLowerCase() !== "string" ||
          String(fields?.text?.type).toLowerCase() !== "string") return "";
    }
    return "json";
  }
  const has = (content, marker) => typeof content === "string" ? content.includes(marker) :
    Array.isArray(content) && content.some(p => typeof p?.text === "string" && p.text.includes(marker));
  const user = body.messages.findLast(m => m.role === "user");
  return has(user?.content, "[Curtain Staging:") && body.messages.some(m =>
    m.role === "system" && has(m.content, "<xml_curtain_staging_contract>")) ? "curtain" : "";
}

export function chooseTool(body, added, settings) {
  const selection = settings.toolMode || "builtin";
  const selectedName = { builtin: builtinTool, response_body: "response_body", soliumbra: "soliumbra_reply", twintail: "submit_story_output" }[selection]
    ?? settings.customTool?.trim();
  if (!toolNamePattern.test(selectedName ?? "")) return null;
  const openai = body.tools ?? [];
  const google = added.tools ?? [];
  if (!Array.isArray(openai) || !Array.isArray(google) || (openai.length && google.length)) return null;
  if (openai.some(tool => tool?.type !== "function" || !tool.function) ||
      google.some(tool => Object.keys(tool ?? {}).length !== 1 ||
        !Array.isArray(tool?.functionDeclarations) || !tool.functionDeclarations.length)) return null;
  if ([added.toolConfig, added.tool_config, body.toolConfig, body.tool_config].filter(v => v != null).length > 1) return null;
  const declarations = [...openai.map(tool => tool.function), ...google.flatMap(tool => tool.functionDeclarations)];
  if (declarations.some(item => !toolNamePattern.test(item?.name ?? ""))) return null;
  const matches = declarations.filter(item => item?.name === selectedName);
  if (declarations.length && (selection === "builtin" || matches.length !== 1)) return null;
  if (declarations.length > 1 && !explicitlySelected(body, added, selectedName)) return null;
  if (!declarations.length && !["builtin", "response_body"].includes(selection)) return null;
  const choice = body.tool_choice;
  if (choice === "none" || (choice != null && !["auto", "required", "none"].includes(choice) &&
      choice?.function?.name !== selectedName)) return null;
  const nativeConfig = added.toolConfig ?? added.tool_config ?? body.toolConfig ?? body.tool_config;
  if (nativeConfig) {
    const config = nativeConfig.functionCallingConfig ?? nativeConfig.function_calling_config;
    const names = config?.allowedFunctionNames ?? config?.allowed_function_names;
    if (!config || ![undefined, "AUTO", "ANY"].includes(config.mode) ||
        (names != null && (!Array.isArray(names) || (names.length && (names.length !== 1 || names[0] !== selectedName))))) return null;
  }
  const input = matches[0];
  if (selection === "twintail" && (declarations.length !== 1 ||
      input?.description !== "Emit the entire reply inside this tool. Place every part of the answer in the response field and do not write plain assistant text outside this tool call." ||
      (input.parametersJsonSchema ?? input.parameters)?.properties?.response?.description !==
        "Complete reply text following all requested tags and structure.")) return null;
  if (selection === "custom" && !input?.parametersJsonSchema && !input?.parameters) return null;
  const schema = input?.parametersJsonSchema ?? input?.parameters ?? {
    type: "OBJECT", properties: { content: { type: "STRING" } }, required: ["content"],
  };
  if (!isObject(schema) || String(schema.type).toLowerCase() !== "object" || !isObject(schema.properties) || !Array.isArray(schema.required)) return null;
  const keys = Object.keys(schema.properties);
  if (!keys.length || keys.some(key => !/^[A-Za-z_][\w-]{0,63}$/.test(key) || typeof schema.properties[key] !== "object" ||
    String(schema.properties[key]?.type).toLowerCase() !== "string") || schema.required.some(key => !keys.includes(key))) return null;
  if (selection === "soliumbra") {
    if (keys.length < 2 || !schema.required.length) return null;
  } else if (keys.length !== 1 || (selection !== "custom" && keys[0] !== (selection === "twintail" ? "response" : "content")) ||
      schema.required.length !== 1 || schema.required[0] !== keys[0]) return null;
  const description = input?.description ?? "Deliver the visible reply.";
  // A full-restructure helper can store the complete prompt in this field.
  if (typeof description !== "string" || new TextEncoder().encode(description).length > 512) return null;
  const parametersJsonSchema = {
    ...schema, type: "object", properties: Object.fromEntries(keys.map(key => [key, { ...schema.properties[key], type: "string" }])),
  };
  return input ? { name: selectedName, description, parametersJsonSchema } : { name: selectedName, description, parameters: schema };
}

export function formatUsage(raw) {
  if (!isObject(raw)) return {};
  return Object.fromEntries(Object.entries({ promptTokens: raw.promptTokenCount, cachedTokens: raw.cachedContentTokenCount,
    outputTokens: raw.candidatesTokenCount, thoughtTokens: raw.thoughtsTokenCount, totalTokens: raw.totalTokenCount })
    .filter(([, value]) => Number.isSafeInteger(value) && value >= 0));
}

export function usageSummary(segments) {
  const fields = ["promptTokens", "cachedTokens", "outputTokens", "thoughtTokens", "totalTokens"];
  const totals = Object.fromEntries(fields.flatMap(field => {
    const values = segments.map(item => item[field]).filter(value => value !== undefined);
    return values.length ? [[field, values.reduce((sum, value) => sum + value, 0)]] : [];
  }));
  return { ...totals, visibleChars: segments.reduce((sum, item) => sum + item.visibleChars, 0),
    reportedSegments: segments.filter(item => item.totalTokens !== undefined || item.outputTokens !== undefined).length };
}

export async function bufferReply(response, clientStream, signal) {
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes("text/event-stream")) return response;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const parts = [];
  let pending = "", bytes = 0, finishReason, usageMetadata, error, promptFeedback, done = false;
  try {
    for (let chunk; !(chunk = await reader.read()).done;) {
      bytes += chunk.value.byteLength;
      if (bytes > maxResponseBytes) throw new Error("缓冲回复超过 32 MiB");
      pending += decoder.decode(chunk.value, { stream: true });
      let end;
      while ((end = pending.indexOf("\n\n")) >= 0) {
        const text = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (!text.startsWith("data: ")) continue;
        if (text === "data: [DONE]") { done = true; continue; }
        const data = JSON.parse(text.slice(6));
        error ??= data.error;
        promptFeedback ??= data.promptFeedback;
        usageMetadata = data.usageMetadata ?? usageMetadata;
        const candidate = data.candidates?.[0];
        if (candidate?.finishReason) finishReason = candidate.finishReason;
        parts.push(...(candidate?.content?.parts ?? []));
      }
    }
    if (!error && !promptFeedback?.blockReason && (!done || !finishReason)) throw new Error("缓冲回复缺少结束状态");
  } catch (cause) {
    await reader.cancel().catch(() => {});
    error = { code: "vertex_text_transport", message: cause.message };
  } finally { reader.releaseLock(); }
  signal?.throwIfAborted();
  const content = { role: "model", parts };
  const successful = { candidates: [{ index: 0, content, finishReason }], usageMetadata };
  const data = error ? { error } : promptFeedback?.blockReason ? { promptFeedback } : successful;
  const headers = new Headers(response.headers);
  if (clientStream) {
    return new Response(`data: ${JSON.stringify(data)}\n\ndata: [DONE]\n\n`, { headers });
  }
  headers.set("content-type", "application/json; charset=utf-8");
  const openaiFinish = finishReason === "STOP" ? "stop" : finishReason === "MAX_TOKENS" ? "length" : "content_filter";
  const json = data === successful ? { ...successful, responseContent: content, choices: [{ index: 0,
    message: { role: "assistant", content: parts.filter(part => !part.thought).map(part => part.text ?? "").join(""),
      reasoning_content: parts.filter(part => part.thought).map(part => part.text ?? "").join("") },
    finish_reason: openaiFinish }] } : data;
  return new Response(JSON.stringify(json), { status: error ? 502 : (promptFeedback?.blockReason ? 400 : 200), headers });
}
