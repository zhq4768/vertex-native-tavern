const han = /\p{Script=Han}/u;
const encoded = /(?:\\u(?:[0-9a-f]{4}|\{[0-9a-f]+\})|\{(?:[0-9a-f]{4})+\}|\[VTX:[^\]]*\])/i;
// A heart or numeric comparison such as "<3" must not hide the following text.
const tokens = /(<(?![\d\s])[^<>\r\n]+>|```[\s\S]*?```)|\p{Script=Han}+/gu;
const maxRequestBytes = 8 * 1024 * 1024;
let gbkMap;

function getGbkMap() {
  if (gbkMap) return gbkMap;
  const decoder = new TextDecoder("gbk", { fatal: true });
  const mapping = new Map();
  for (let lead = 0x81; lead <= 0xfe; lead++) {
    for (let trail = 0x40; trail <= 0xfe; trail++) {
      if (trail === 0x7f) continue;
      try {
        const result = decoder.decode(Uint8Array.of(lead, trail));
        if (han.test(result) && !mapping.has(result)) mapping.set(result, ((lead << 8) | trail).toString(16).toUpperCase());
      } catch { /* Unassigned code point. */ }
    }
  }
  gbkMap = mapping;
  return mapping;
}

const unicode = char => {
  const cp = char.codePointAt(0);
  return cp <= 0xffff ? `\\u${cp.toString(16).padStart(4, "0")}` : `\\u{${cp.toString(16)}}`;
};

function convert(text, mode) {
  let explain = "";
  let entries;
  if (mode === "table") {
    const counts = new Map();
    for (const char of text) if (han.test(char)) counts.set(char, (counts.get(char) ?? 0) + 1);
    entries = new Map([...counts].filter(([, count]) => count >= 3).sort((a, b) => b[1] - a[1]).slice(0, 64)
      .map(([char], i) => [char, i.toString(36)]));
    explain = `[VTX:字表 ${[...entries].map(([char, key]) => `${key}=${char}`).join(" ")}]。正文中的 ~编号~ 用该表还原，其余 Unicode 转义照常读取。`;
  } else if (mode === "gbk") explain = "[VTX:GBK]。花括号内每四个十六进制字符表示一个 GBK 双字节汉字。";
  else explain = "[VTX:Unicode]。将正文中的 Unicode 转义还原为原字符后阅读。";
  const converted = text.replace(tokens, (match, markup) => {
    if (markup) return match;
    if (mode === "gbk") {
      const map = getGbkMap();
      return [...match].map(char => map.has(char) ? `{${map.get(char)}}` : char).join("").replace(/\}\{/g, "");
    }
    return [...match].map((char, i) => {
      if (mode === "alternate" && i % 2) return char;
      return entries?.has(char) ? `~${entries.get(char)}~` : unicode(char);
    }).join("");
  });
  return converted === text ? text : `${explain}\n${converted}`;
}

async function encodeMessage(text, mode, countTokens, signal) {
  if (!han.test(text) || encoded.test(text)) return { value: text, format: "original" };
  signal?.throwIfAborted();
  if (mode !== "auto") return { value: convert(text, mode), format: mode };
  let best = await countTokens(text);
  if (!Number.isFinite(best) || best <= 0) throw new Error("Tokenizer returned no count");
  let value = text, format = "original";
  for (const candidate of ["alternate", "table", "gbk"]) {
    signal?.throwIfAborted();
    const converted = convert(text, candidate);
    if (converted === text) continue;
    const estimate = await countTokens(converted);
    if (!Number.isFinite(estimate) || estimate <= 0) throw new Error("Tokenizer returned no count");
    if (estimate < best) { best = estimate; value = converted; format = candidate; }
  }
  return { value, format };
}

// Normalize for comparison only. Encode the outgoing string, including its
// actual whitespace, rather than replacing it with the local chat copy.
const floorKey = text => text.trim().replace(/\r\n?/g, "\n");
const wrappedReply = /^<([\p{L}_:][\p{L}\p{N}._:-]*)>([^<>]+)<\/\1>$/u;

function selectMessages(messages, scope, rawInput, history) {
  const index = messages.findLastIndex(message => message?.role === "user");
  const selected = new Set();
  const current = typeof rawInput === "string" ? floorKey(rawInput) : "";
  const chat = Array.isArray(history) ? history : [];
  const entries = scope === "recent" ? chat.filter(item => item?.role === "assistant").slice(-2) :
    scope === "chat" ? chat : [];
  for (const role of ["user", "assistant"]) {
    const matching = new Map();
    for (const item of entries) {
      if (item?.role === role && typeof item.content === "string") {
        const key = floorKey(item.content);
        if (key) matching.set(key, 1 + (matching.get(key) ?? 0));
      }
    }
    const includeCurrent = role === "user" && current && !matching.has(current);
    if (includeCurrent) matching.set(current, 1);
    if (!matching.size) continue;
    const outbound = new Map();
    messages.forEach((message, position) => {
      if (message?.role !== role || message.tool_calls?.length || message.function_call || message.native ||
          typeof message.content !== "string") return;
      const key = floorKey(message.content);
      // Only unwrap a single balanced tag around an entire recent AI reply.
      // Never search within tag names, attributes or mixed preset/chat strings.
      const inner = role === "assistant" && scope === "recent" ? wrappedReply.exec(key)?.[2].trim() : undefined;
      if (matching.has(key) && matching.has(inner)) {
        outbound.set(key, -1);
        outbound.set(inner, -1);
        return;
      }
      const target = matching.has(key) ? key : inner;
      if (matching.has(target)) outbound.set(target, outbound.has(target) ? -1 : position);
    });
    for (const [text, position] of outbound) {
      if (includeCurrent && text === current && position !== index) continue;
      if (position >= 0 && matching.get(text) === 1) selected.add(position);
    }
  }
  return selected;
}

export async function encodeInput(body, settings, rawInput, countTokens, signal, history) {
  const mode = settings.inputEncoding;
  if (!["unicode", "alternate", "table", "gbk", "auto"].includes(mode) || body.type === "continue") return { body };
  const selected = selectMessages(body.messages, settings.inputScope, rawInput, history);
  if (!selected.size) return { body, format: "original", reason: "no-exact-chat-match" };
  if (mode === "auto" && !countTokens) return { body, format: "original", reason: "tokenizer-unavailable" };
  const encoder = new TextEncoder();
  if ([...selected].reduce((sum, index) => sum + encoder.encode(body.messages[index].content).byteLength, 0) > maxRequestBytes) {
    return { body, format: "original", reason: "size-limit" };
  }
  const messages = [...body.messages];
  const formats = new Set();
  let encodedMessages = 0;
  try {
    for (const index of selected) {
      const source = messages[index];
      const { value, format } = await encodeMessage(source.content, mode, countTokens, signal);
      if (value === source.content) continue;
      messages[index] = { ...source, content: value };
      formats.add(format);
      encodedMessages++;
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    return { body, format: "original", reason: mode === "auto" ? "tokenizer-error" : "codec-error" };
  }
  signal?.throwIfAborted();
  if (!encodedMessages) return { body, format: "original", reason: "no-benefit" };
  const outgoing = { ...body, messages };
  if (encoder.encode(JSON.stringify(outgoing)).byteLength > maxRequestBytes) return { body, format: "original", reason: "size-limit" };
  return { body: outgoing, format: [...formats].join(","), encodedMessages };
}
