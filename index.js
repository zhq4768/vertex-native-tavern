import { deliveryMode, stopUsageMode, tagNamePattern, toolNamePattern } from "./delivery.mjs";
import { parseFallbackRegions, resumeRetryDefaults, vertexFetch } from "./transport.mjs";

const id = "vertex-native-text-transport";
const version = "1.2.1";
const context = globalThis.SillyTavern?.getContext?.();
const registered = Symbol.for(id);
const num = new Intl.NumberFormat("zh-CN");
const node = (tag, className, text) => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
};
const modes = [["off", "关闭 · 普通 Vertex"], ["stream", "流式抗截断"], ["buffer", "非流式抗截断"]];
const tools = [["builtin", "内置正文工具"], ["response_body", "酒馆助手 response_body"],
  ["twintail", "双马尾 · 自动识别三种传输"],
  ["custom", "指定单字段工具"], ["soliumbra", "小猫 soliumbra_reply · 多字段"]];
const encodings = [["off", "关闭 · 原文"], ["unicode", "Unicode"], ["alternate", "隔字 Unicode"],
  ["table", "高频字表"], ["gbk", "GBK 十六进制"], ["auto", "自动 · 按估算 token"]];
const outcomes = { running: "进行中", finished: "已结束", "tag-stop": "标签截停", cancelled: "已取消",
  "native-passthrough": "酒馆直通", blocked: "上游拦截", "upstream-error": "上游报错",
  "stream-error": "流式错误", "http-error": "HTTP 错误", "network-error": "网络错误",
  "non-stream-response": "收到非流式响应", "output-limit": "达到输出上限", "input-error": "输入格式需调整" };

if (globalThis.__TAURITAVERN__ && context?.extensionSettings && !globalThis[registered]) {
  globalThis[registered] = true;
  const readSettings = () => context.extensionSettings[id] || {};
  const recent = new Map();
  let panel;
  let status;
  let refresh = () => {};
  const notify = text => { if (status?.isConnected) status.textContent = text; };
  const liveChat = () => globalThis.SillyTavern.getContext()?.chat ?? [];
  globalThis.fetch = vertexFetch(globalThis.fetch.bind(globalThis), readSettings, notify, location.origin, record => {
    recent.set(record.request, record);
    if (recent.size > 8) recent.delete(recent.keys().next().value);
    refresh();
  }, {
    readInput: () => liveChat().findLast(message => message.is_user && !message.is_system)?.mes,
    readHistory: () => liveChat().filter(message => !message.is_system && typeof message.mes === "string")
      .map(message => ({ role: message.is_user ? "user" : "assistant", content: message.mes })),
    countTokens: typeof context.getTextTokens === "function" && Number.isInteger(context.tokenizers?.GEMMA)
      ? text => context.getTextTokens(context.tokenizers.GEMMA, text).length : undefined,
  });

  function buildPanel() {
    const stored = readSettings();
    const panel = node("details", "vnt-panel");
    panel.id = id;
    panel.open = deliveryMode(stored) !== "off";
    const header = node("summary", "vnt-header");
    const badge = node("small", "vnt-badge");
    header.append(node("span", "vnt-title", "Vertex 原生正文传输"), badge);
    const grid = node("div", "vnt-body");
    panel.append(header, grid);

    function group(title, description, fold = false) {
      const card = node(fold ? "details" : "section", "vnt-group");
      card.append(node(fold ? "summary" : "h3", "vnt-group-title", title));
      const body = node("div", "vnt-group-body");
      if (description) body.append(node("p", "vnt-description", description));
      const fields = node("div", "vnt-grid");
      body.append(fields);
      card.append(body);
      grid.append(card);
      return fields;
    }

    function field(container, title, value, options = {}) {
      const label = node("label", options.wide ? "vnt-field vnt-wide" : "vnt-field");
      label.append(node("span", "vnt-label", title));
      const input = node(options.choices ? "select" : "input", "text_pole");
      if (options.choices) {
        for (const [key, text] of options.choices) {
          const option = node("option", "", text);
          option.value = key;
          input.append(option);
        }
      } else {
        input.type = options.min === undefined ? "text" : "number";
        input.placeholder = options.placeholder ?? "";
        if (input.type === "number") {
          input.min = options.min;
          input.max = options.max;
          input.step = 1;
          input.required = true;
        } else input.spellcheck = false;
      }
      input.value = value ?? "";
      label.append(input);
      container.append(label);
      return input;
    }

    const transport = group("正文交付", "流式档边生成边显示，非流式档检查后整段交付。手动继续只交付后缀。");
    const mode = field(transport, "抗截断模式", deliveryMode(stored), { choices: modes, wide: true });
    const toolMode = field(transport, "正文工具兼容", stored.toolMode ?? "builtin", { choices: tools });
    const model = field(transport, "指定模型", stored.model, { placeholder: "留空用于兼容模型" });
    const toolHint = node("small", "vnt-description vnt-wide");
    transport.append(toolHint);
    const custom = field(transport, "预设工具名", stored.customTool, { placeholder: "例如 game_content", wide: true });

    const stop = group("截停与用量", "结束标签之后的内容不会交付。若本轮需要表格摘要，截停设在摘要之后。", true);
    const tag = field(stop, "截停标签", stored.tag, { placeholder: "留空关闭" });
    const count = field(stop, "完整标签对", stored.count ?? 1, { min: 1, max: 999 });
    const exempt = field(stop, "豁免标签", stored.exempt, { placeholder: "可选" });
    const stopUsage = field(stop, "截停后等待用量", stopUsageMode(stored), { choices: [
      ["immediate", "立即断开"], ["brief", "最多等 250 毫秒"], ["complete", "等待 Google 完成"],
    ] });

    const routing = group("长文与恢复", "429 可尝试备用区。显式缓存请求固定原区。重试次数设为 0 可关闭重试。", true);
    const segmentTokens = field(routing, "续写单段预算", stored.segmentTokens ?? 32768, { min: 1024, max: 65536 });
    const retryCount = field(routing, "每段重试次数", stored.retryCount ?? resumeRetryDefaults.retryCount, { min: 0, max: 20 });
    const retrySeconds = field(routing, "首次重试间隔（秒）", stored.retrySeconds ?? resumeRetryDefaults.retrySeconds, { min: 0, max: 300 });
    const fallbackRegions = field(routing, "429 备用区域", stored.fallbackRegions, { placeholder: "最多两个，例如 us, eu" });

    const input = group("输入转码", "实验功能。只转换能唯一匹配的楼层，核对时忽略首尾空白和换行格式差异。自动档也会比较原文。", true);
    const encoding = field(input, "转码方式", stored.inputEncoding ?? "off", { choices: encodings });
    const inputScope = field(input, "转码范围", stored.inputScope ?? "current", { choices: [
      ["current", "本轮用户输入"], ["recent", "本轮输入＋最近两条 AI 楼层"], ["chat", "可核验的聊天楼层"],
    ] });
    status = node("small", "vnt-status", "设置自动保存");
    status.setAttribute("role", "status");
    grid.append(status);

    const diagnostics = node("details", "vnt-group vnt-diagnostics");
    diagnostics.append(node("summary", "vnt-group-title", "最近请求"));
    const diagnosticBody = node("div", "vnt-group-body");
    const bar = node("div", "vnt-actions");
    const requests = node("select", "text_pole");
    requests.setAttribute("aria-label", "选择 Vertex 请求");
    const summary = node("div", "vnt-diagnostic-summary");
    const raw = node("details", "vnt-raw");
    const log = node("pre", "vnt-log");
    raw.append(node("summary", "", "查看诊断详情"), log);
    const copy = node("button", "menu_button", "复制诊断");
    copy.type = "button";
    bar.append(requests, copy);
    diagnosticBody.append(bar, summary, raw);
    diagnostics.append(diagnosticBody);
    grid.append(diagnostics);

    let pinned;
    function showRecord() {
      const record = recent.get(Number(requests.value));
      summary.replaceChildren();
      log.textContent = record ? JSON.stringify({ extensionVersion: version, ...record }, null, 2) : "暂无请求";
      copy.disabled = !record;
      if (!record) {
        summary.append(node("p", "vnt-description", "下一次 Vertex 请求会显示在这里。"));
        return;
      }
      for (const [label, value] of [
        ["状态", outcomes[record.outcome] ?? record.outcome],
        ["首段正文", record.firstTextMs == null ? "—" : (record.firstTextMs / 1000).toFixed(1) + " 秒"],
        ["正文字符", record.totals ? num.format(record.totals.visibleChars) : "—"],
        ["已回传 token", record.totals?.totalTokens == null ? "—" : num.format(record.totals.totalTokens)],
      ]) {
        const metric = node("div", "vnt-metric");
        metric.append(node("small", "vnt-description", label), node("strong", "", value));
        summary.append(metric);
      }
      for (const line of record.segments) {
        const amount = (label, value) => value == null ? "" : label + " " + num.format(value);
        const counts = [amount("输入", line.promptTokens), amount("缓存", line.cachedTokens), amount("思考", line.thoughtTokens),
          amount("正文", line.outputTokens)].filter(Boolean).join(" · ");
        const label = ["第 " + line.segment + " 段", line.finishReason ?? "未获结束码", num.format(line.visibleChars) + " 字符",
          counts || "未回传数字用量"].join(" · ");
        summary.append(node("small", "vnt-segment-line", label));
      }
    }
    refresh = () => {
      if (!diagnostics.open) return;
      requests.replaceChildren(...[...recent.values()].reverse().map(record => {
        const option = node("option", "", "#" + record.request + " · " + (outcomes[record.outcome] ?? record.outcome));
        option.value = record.request;
        return option;
      }));
      if (recent.has(pinned)) requests.value = pinned;
      showRecord();
    };
    diagnostics.addEventListener("toggle", refresh);
    requests.addEventListener("change", () => { pinned = Number(requests.value); showRecord(); });
    copy.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(log.textContent);
        notify("诊断已复制");
      } catch { notify("无法访问剪贴板，请展开诊断后手动复制"); }
    });

    function updateSummary() {
      badge.textContent = modes.find(([key]) => key === mode.value)?.[1] ?? "关闭";
      panel.dataset.mode = mode.value;
      custom.parentElement.hidden = toolMode.value !== "custom";
      inputScope.disabled = encoding.value === "off";
      toolHint.textContent = ({
        response_body: "接管纯正文工具。酒馆助手请使用「输出防截断」格式。",
        twintail: "单字段 response 支持正文续写。真流 1 / 2 保留原始结构，仅在收到内容前重试 429 / 503，由双马尾负责拆段。未识别时直通。",
        soliumbra: "按预设字段顺序交付各栏目。依赖工具回调的预设请使用酒馆原生路径。",
        custom: "要求预设本轮已声明同名工具，且只有一个必填字符串字段，字段名自动识别。",
      })[toolMode.value] ?? "";
      toolHint.hidden = !toolHint.textContent;
    }
    updateSummary();
    panel.addEventListener("change", event => {
      if (diagnostics.contains(event.target)) return;
      updateSummary();
      if (![count, retryCount, retrySeconds, segmentTokens].every(field => field.validity.valid)) {
        notify("请按字段范围填写整数");
        return;
      }
      if (!parseFallbackRegions(fallbackRegions.value)) {
        notify("请填写最多两个合法的 Vertex 区域代码");
        return;
      }
      if (toolMode.value === "custom" && !toolNamePattern.test(custom.value.trim())) {
        notify("请填写合法的预设工具名");
        return;
      }
      const stopTag = tag.value.trim(), exemptTag = exempt.value.trim();
      if (stopTag && (!tagNamePattern.test(stopTag) || (exemptTag && (!tagNamePattern.test(exemptTag) || exemptTag === stopTag)))) {
        notify("截停和豁免标签必须是不同的合法标签");
        return;
      }
      context.extensionSettings[id] = {
        mode: mode.value, toolMode: toolMode.value, customTool: custom.value.trim(), model: model.value.trim(),
        tag: stopTag, count: count.valueAsNumber, exempt: exemptTag, stopUsage: stopUsage.value,
        segmentTokens: segmentTokens.valueAsNumber, retryCount: retryCount.valueAsNumber, retrySeconds: retrySeconds.valueAsNumber,
        fallbackRegions: fallbackRegions.value.trim(), inputEncoding: encoding.value, inputScope: inputScope.value,
      };
      context.saveSettingsDebounced?.();
      notify("设置已保存，下一次请求生效");
    });
    return panel;
  }

  function mount() {
    const source = document.getElementById("chat_completion_source");
    if (source?.value !== "vertexai") {
      panel?.remove();
      return;
    }
    // The source selector stays outside the provider-specific subtree gates.
    panel ??= buildPanel();
    if (source.nextElementSibling !== panel) source.after(panel);
  }

  const observer = new MutationObserver(mount);
  let observedDrawer;
  function watchDrawer() {
    const connection = document.getElementById("rm_api_block");
    const button = document.getElementById("sys-settings-button");
    const drawer = button?.contains(connection) ? button : connection ?? button;
    if (drawer !== observedDrawer) {
      observer.disconnect();
      if (drawer) observer.observe(drawer, { childList: true, subtree: true });
      observedDrawer = drawer;
    }
    mount();
  }

  const events = context.eventTypes ?? context.event_types;
  const ready = events?.APP_READY ?? events?.APP_INITIALIZED;
  for (const event of [ready, events?.CHATCOMPLETION_SOURCE_CHANGED, events?.MAIN_API_CHANGED]) {
    if (event) context.eventSource?.on(event, watchDrawer);
  }
  document.addEventListener("change", ({ target }) => {
    if (target?.id === "chat_completion_source" || target?.id === "main_api") watchDrawer();
  });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchDrawer, { once: true });
  else watchDrawer();
}
