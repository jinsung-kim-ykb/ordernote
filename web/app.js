// 오더노트 화면 로직. 세 환경에서 돈다.
//  - 일반 브라우저(GitHub Pages), 서버 설정 없음: AI 해석은 Anthropic API 키로 SDK 호출, 파일은 blob 링크로 다운로드, 인쇄 가능.
//    데이터(품목 사전·거래처·기록·오늘 작업)는 web/store.js 를 통해 이 브라우저의 localStorage 에 저장한다.
//  - 일반 브라우저, 서버 설정 있음(web/config.js 에 Supabase 주소): 로그인하고, 데이터는 서버에 유통사 단위로 저장한다.
//    그 화면(로그인·유통사·직원)은 web/account.js 가 맡는다.
//  - claude.ai Artifact(window.claude 있음): AI 해석은 claude.use("sample")로 보는 사람 계정에서 호출(키 불필요),
//    파일은 claude.use("downloads")로 저장. 외부 API 호출·직접 다운로드·인쇄는 Artifact에서 막혀 있다.
// 화면에 넣는 글은 전부 esc() 를 거친다(카톡 메시지·백업 파일은 남이 만든 글).
const ON = window.OrderNote;
const Kakao = window.OrderNoteKakao;
const Store = window.OrderNoteStore;
const Ecount = window.OrderNoteEcount;
const Confirm = window.OrderNoteConfirm;
const CONFIG = window.ORDERNOTE_CONFIG || {};
const IN_CLAUDE = typeof window.claude?.use === "function";
const DEMO_MODE = new URLSearchParams(location.search).has("demo");
// 서버 모드: web/config.js 에 Supabase 주소와 공개 키가 있을 때만. claude.ai 화면과 ?demo= 시연은 언제나 서버 없이 돈다.
const SERVER = !IN_CLAUDE && !DEMO_MODE && !!(CONFIG.supabaseUrl && CONFIG.supabaseKey && window.OrderNoteCloud);
const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => [...document.querySelectorAll(sel)];
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const norm = ON.normName;
const hasOwn = ON.hasOwn;
const pct = (a, b) => (b ? Math.round((a / b) * 100) : 0);
const DAY_NAMES = ["일", "월", "화", "수", "목", "금", "토"];
const MAX_PASTE = 300000;
// 받침 유무로 조사를 고른다: 을/를, 은/는
const particle = (word, withBatchim, without) => { const c = String(word).slice(-1).charCodeAt(0); const k = c >= 0xac00 && c <= 0xd7a3 ? (c - 0xac00) % 28 !== 0 : true; return k ? withBatchim : without; };

const state = { ws: null, sample: null, gold: null, parsed: null, orders: [], result: null, claudeSample: undefined, claudeReady: null, view: null, server: null,
  readOnly: false };   // readOnly: 서버 모드에서 다른 사람(또는 내 다른 창)이 오늘 작업을 편집 중 → 주문 처리 화면은 보기만

// ============================================================ 저장
let saveTimer = null;
function doSave() {
  saveTimer = null;
  if (!state.ws) return false;
  // 서버 모드: 이 브라우저에 임시 저장하고 바뀐 부분을 서버로 올린다. 저장 상태는 화면 위 한 줄(#sync-status)에 보인다.
  if (SERVER) { state.server?.save(); return true; }
  const ok = Store.save(state.ws);
  const el = $("#storage-status");
  if (el) el.textContent = ok ? `마지막 저장 ${new Date().toLocaleTimeString("ko-KR")}.` : "저장 실패: 이 브라우저는 저장소를 막고 있습니다(시크릿 창?).";
  if (!ok) showError("브라우저 저장소에 저장하지 못했습니다. 시크릿 창이거나 저장 공간이 막혀 있으면 데이터가 남지 않습니다. 설정 → 백업으로 내보내 두세요.");
  return ok;
}
function touch(immediate = false) {
  clearTimeout(saveTimer);
  if (immediate) return doSave();
  saveTimer = setTimeout(doSave, 300);
  return true;
}
async function flushSave() { if (saveTimer) { clearTimeout(saveTimer); doSave(); } if (state.server) await state.server.flush(); }
window.addEventListener("pagehide", () => { flushSave(); });
document.addEventListener("visibilitychange", () => { if (document.visibilityState === "hidden") flushSave(); });

function showError(msg) {
  const el = $("#error");
  el.textContent = msg || "";
  el.hidden = !msg;
  if (msg) el.scrollIntoView({ block: "nearest" });
}

// ============================================================ 샘플 데이터
async function fetchText(path) {
  const r = await fetch(path, { cache: "no-cache" });
  if (!r.ok) throw new Error(`${path} 불러오기 실패 (${r.status})`);
  return r.text();
}

async function loadSampleData() {
  if (state.sample) return state.sample;
  const d = CONFIG.data || {};
  const [items, history, orders, expected, defaultItems] = await Promise.all([
    d.items ?? fetchText("data/items.csv"), d.history ?? fetchText("data/history.json"),
    d.orders ?? fetchText("input/orders_kakao.txt"), d.expected ?? fetchText("data/expected.json"),
    d.defaultItems ?? fetchText("data/items_default.csv").catch(() => null),
  ]);
  state.sample = { items, history, orders, expected, defaultItems };
  state.gold = JSON.parse(expected);
  return state.sample;
}

// ============================================================ AI 해석기
class LLMExtractor {
  constructor(catalog, history, apiKey, model) { Object.assign(this, { catalog, history, apiKey, model, name: `AI (${model})` }); }
  async init() {
    const { default: Anthropic } = await import("./vendor/anthropic-sdk.mjs");
    this.client = new Anthropic({ apiKey: this.apiKey, dangerouslyAllowBrowser: true, maxRetries: 2, timeout: 25000 });
  }
  async extract(order) {
    let resp;
    try {
      resp = await this.client.beta.messages.create({
        model: this.model, max_tokens: 16000, system: ON.SYSTEM_PROMPT,
        messages: [{ role: "user", content: ON.llmPrompt(order, this.history, this.catalog) }],
        output_config: { effort: "low", format: { type: "json_schema", schema: ON.ORDER_SCHEMA } },
        betas: ["server-side-fallback-2026-07-01"], fallbacks: "default",
      });
    } catch (e) {
      const status = e?.status;
      throw Object.assign(new Error(`API ${status || ""} ${e?.message || e}`.trim()), { retry: !(status === 401 || status === 403 || status === 404 || status === 400) });
    }
    if (resp.stop_reason === "refusal") throw new Error("모델이 응답을 거절함");
    return ON.validateExtracted(JSON.parse(resp.content.filter((b) => b.type === "text").map((b) => b.text).join("")), order);
  }
}

const SAMPLE_FORMAT = `출력: 아래 형식의 JSON 객체 하나만 답한다. 다른 글은 쓰지 않는다.
{"lines": [{"품목명_원문": "대파", "규격": null, "수량": 3, "단위": "단", "납품일": "2026-10-18", "메모": null, "확신도": 0.95}]}
- 품목명_원문(문자열)과 확신도(0~1 숫자)는 필수. 규격·수량·단위·납품일·메모는 모르면 null.`;
const SAMPLE_STOP = {
  not_granted: "Claude 사용을 허용하지 않아서 AI 해석을 멈췄습니다.", sampling_disabled: "이 계정에서는 Claude 호출을 쓸 수 없습니다.",
  session_expired: "claude.ai 로그인이 만료됐습니다. 다시 로그인한 뒤 시도하세요.", rate_limited: "Claude 호출 한도에 걸렸습니다. 잠시 후 다시 시도하세요.",
  not_declared: "이 페이지에서 Claude 호출이 꺼져 있습니다.", capability_disabled: "이 화면에서는 Claude 호출을 쓸 수 없습니다.", capability_removed: "이 앱 버전에서는 Claude 호출을 쓸 수 없습니다.",
};

class SampleExtractor {
  constructor(catalog, history, sample) { Object.assign(this, { catalog, history, sample, name: "AI (claude.ai 계정)", concurrency: 2, stopped: "" }); }
  async extract(order) {
    if (this.stopped) throw Object.assign(new Error(this.stopped), { retry: false });
    const prompt = `${ON.SYSTEM_PROMPT}\n\n${ON.llmPrompt(order, this.history, this.catalog)}\n\n${SAMPLE_FORMAT}`;
    let data;
    try { data = await this.sample.json(prompt, { modelTier: "quick" }); }
    catch (e) {
      const code = e?.code || "upstream_error";
      if (hasOwn(SAMPLE_STOP, code)) this.stopped = SAMPLE_STOP[code];
      throw Object.assign(new Error(`${code}: ${e?.message || ""}`), { retry: code === "upstream_error" });
    }
    return ON.validateExtracted(data, order);
  }
}

/** AI가 실패한 주문은 기본(규칙) 방식으로 처리해 밤에 멈추지 않게 한다. 대체한 결과는 캐시하지 않는다(ext.fallback). */
class FallbackExtractor {
  constructor(ai, rule) { Object.assign(this, { ai, rule, name: ai.name, cacheKey: ai.name, concurrency: ai.concurrency, fallbacks: 0, _retried: new Set() }); }
  get stopped() { return this.ai.stopped; }
  async extract(order) {
    try { return await this.ai.extract(order); }
    catch (e) {
      if (e && e.retry !== false && !this._retried.has(order)) { this._retried.add(order); throw e; }
      this.fallbacks++;
      const ext = await this.rule.extract(order);
      for (const l of ext.lines) l.메모 = `AI 실패(${String(e.message).slice(0, 60)}) → 기본 방식`;
      ext.fallback = true;
      return ext;
    }
  }
}

function availableEngines() {
  const list = [{ id: "rule", label: "기본" }];
  if (IN_CLAUDE) { if (state.claudeSample) list.push({ id: "claude", label: "AI (claude.ai 계정)" }); }
  else list.push({ id: "llm", label: SERVER ? "AI 해석" : "AI 해석 (키 필요)" });   // 서버 모드: 키는 서버에만 있고 사용자는 넣지 않는다
  return list;
}

function effectiveEngine() {
  const want = state.ws.settings.engine;
  return availableEngines().some((e) => e.id === want) ? want : "rule";
}

/** 읽기 전용 화면용: AI 를 새로 부르지 않는다. 편집 중인 사람이 이미 읽어 둔 결과(오늘 작업에 저장된 것)만 쓰고, 없는 주문은 기본 방식으로 보여 준다. */
class CachedOnlyExtractor {
  constructor(name) { Object.assign(this, { name, stopped: "" }); }
  async extract() { throw Object.assign(new Error("아직 AI로 읽지 않음"), { retry: false }); }
}

function aiEngineName() {
  const s = state.ws.settings;
  if (SERVER) return SERVER_AI_NAME;
  return effectiveEngine() === "claude" ? "AI (claude.ai 계정)" : `AI (${s.model || "claude-opus-5-5"})`;
}
const SERVER_AI_NAME = "AI";   // 서버 모드의 AI 엔진 이름(모델은 서버 환경변수 ORDERNOTE_MODEL 이 정한다)

async function makeExtractor(catalog, history, cachedOnly = false) {
  const s = state.ws.settings;
  const eng = effectiveEngine();
  const rule = new ON.RuleExtractor(catalog, history);
  if (cachedOnly) return eng === "rule" ? rule : new FallbackExtractor(new CachedOnlyExtractor(aiEngineName()), rule);
  if (eng === "claude") return new FallbackExtractor(new SampleExtractor(catalog, history, state.claudeSample), rule);
  if (eng === "llm" && SERVER) {
    // 서버 쪽 AI: 브라우저는 주문 원문·거래처·날짜만 보내고, 프롬프트는 서버가 그 유통사의 품목 사전으로 만든다.
    // 그래서 방금 고친 품목 사전·직전 주문이 서버에 먼저 올라가 있어야 한다.
    await flushSave();
    return new FallbackExtractor(window.OrderNoteCloud.createServerExtractor(state.server.api, ON, { name: SERVER_AI_NAME }), rule);
  }
  if (eng === "llm") {
    if (!s.apiKey) throw new Error("설정에서 Anthropic API 키를 넣거나 주문 읽는 방법을 '기본'으로 바꾸세요.");
    const ex = new LLMExtractor(catalog, history, s.apiKey, s.model || "claude-opus-5-5");
    await ex.init();
    return new FallbackExtractor(ex, rule);
  }
  return rule;
}

async function setupClaude() {
  if (!IN_CLAUDE) { state.claudeSample = null; return; }
  $$("#print-picking, #print-detail").forEach((b) => (b.hidden = true));
  $("#s-autobackup").closest("label").hidden = true; // 링크 화면에서는 저장 확인창이 매번 뜨므로 자동 백업을 쓰지 않는다
  state.claudeSample = await window.claude.use("sample");
  const dl = await window.claude.use("downloads");
  state.noDownloads = !dl;
  if (!dl) $$("#dl-xlsx, #dl-erp, #dl-tpl, #dl-csv, #s-export, #items-export, #backup-now").forEach((b) => (b.hidden = true));
  renderEngineLine();
  if (state.view === "settings") renderSettings();
}

// ============================================================ 화면 전환
const VIEWS = ["auth", "org", "onboard", "inbox", "items", "clients", "history", "settings"];
const GATE_VIEWS = ["auth", "org", "onboard"];   // 작업공간이 열리기 전의 화면(메뉴 없음)
const HASH_TOKEN = { settings: "config" }; // 'settings' 는 claude.ai 보기창이 쓰는 이름이라 피한다
const viewFromHash = () => { const h = location.hash.slice(1); return Object.keys(HASH_TOKEN).find((k) => HASH_TOKEN[k] === h) || h; };
function showView(name) {
  state.view = name;
  for (const v of VIEWS) $(`#view-${v}`).hidden = v !== name;
  $$("#nav button").forEach((b) => (b.dataset.view === name ? b.setAttribute("aria-current", "page") : b.removeAttribute("aria-current")));
  $("#nav").hidden = GATE_VIEWS.includes(name);
  showError("");
  if (name === "items") renderItems();
  if (name === "clients") renderClients();
  if (name === "history") { renderHistory(); state.server?.inbound?.renderUsage?.(); state.server?.ecount?.renderHistory(); state.server?.notify?.renderHistory(); }   // 서버 모드: 오늘 AI 사용량(호출 수·상한), 이카운트 전송 이력, 알림톡 발송 이력
  if (name === "settings") renderSettings();
  if (name === "inbox") { renderEngineLine(); state.server?.inbound?.refresh(); }   // 서버 모드: 카카오 채널로 받은 주문 건수 확인
  renderBanners();
  // 로그인·유통사 화면에서는 주소를 건드리지 않는다(메일 링크의 토큰이 주소에 실려 온다)
  if (!IN_CLAUDE && name !== "auth" && name !== "org") { try { history.replaceState(null, "", name === "inbox" || name === "onboard" ? location.pathname + location.search : `#${HASH_TOKEN[name] || name}`); } catch { /* ignore */ } }
}

function renderChrome() {
  const ws = state.ws;
  $("#ws-name").textContent = ws ? ws.settings.유통사명 : "";
  $("#nav-items").textContent = ws ? ws.items.length : "";
  $("#nav-clients").textContent = ws ? Object.keys(ws.clients).length : "";
  $("#data-info").textContent = ws ? `품목 ${ws.items.length}개 · 거래처 ${Object.keys(ws.clients).length}곳 · 확정 ${ws.days.length}일` : "";
  $("#foot-sep").hidden = !ws;
  renderBanners();
}

function renderBanners() {
  const ws = state.ws;
  const gate = GATE_VIEWS.includes(state.view);
  $("#sample-banner").hidden = !(ws && ws.settings.sample && !gate);
  const bb = $("#backup-banner");
  if (!ws || ws.settings.sample || !ws.days.length || gate || SERVER) { bb.hidden = true; return; }   // 서버 모드에서는 데이터가 서버에 있다
  const last = ws.lastBackupAt ? new Date(ws.lastBackupAt) : null;
  const daysAgo = last ? Math.floor((Date.now() - last.getTime()) / 86400000) : null;
  const stale = daysAgo == null || daysAgo >= 3;
  bb.hidden = !stale;
  if (stale) $("#backup-banner-text").textContent = daysAgo == null ? "아직 백업 파일을 받은 적이 없습니다. 데이터는 이 브라우저에만 있습니다." : `마지막 백업이 ${daysAgo}일 전입니다.`;
}

// ============================================================ 온보딩
function startWorkspace(ws) {
  ws.settings.유통사명 = ws.settings.유통사명 || $("#ob-name").value.trim().slice(0, 40) || state.server?.me?.org?.name || "우리 유통사";
  ws.settings.onboarded = true;
  ws.createdAt = ws.createdAt || new Date().toISOString();
  state.ws = ws;
  state.result = null;
  ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
  if (!ws.session.deliveryDate) ws.session.deliveryDate = defaultDeliveryDate();
  touch(true);
  renderChrome();
  $("#orders").value = ws.session.ordersText || "";
  $("#delivery-date").value = ws.session.deliveryDate;
  $("#results").hidden = true;
  $("#progress").textContent = "";
  showView("inbox");
  parseInput();
}

function readFile(input) {
  return new Promise((resolve, reject) => {
    const f = input.files && input.files[0];
    if (!f) return reject(new Error("파일을 고르지 않았습니다"));
    if (f.size > 20_000_000) return reject(new Error("파일이 너무 큽니다(20MB 초과)"));
    const fr = new FileReader();
    fr.onload = () => resolve(decodeText(fr.result));
    fr.onerror = () => reject(new Error("파일을 읽지 못했습니다"));
    fr.readAsArrayBuffer(f);
  });
}

// UTF-8(BOM) 우선, 깨지면 EUC-KR(엑셀 기본 CSV) 로 다시 읽는다
function decodeText(buf) {
  try { return new TextDecoder("utf-8", { fatal: true }).decode(buf).replace(/^﻿/, ""); }
  catch { try { return new TextDecoder("euc-kr").decode(buf); } catch { return new TextDecoder().decode(buf); } }
}

// ============================================================ 주문 입력
function fmtDate(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function defaultDeliveryDate() {
  const s = state.ws?.settings || {};
  const d = new Date();
  d.setDate(d.getDate() + (s.leadDays ?? 1));
  const skip = new Set(s.noDeliveryDays || []);
  for (let i = 0; i < 7 && skip.has(d.getDay()); i++) d.setDate(d.getDate() + 1);
  return fmtDate(d);
}

function labelDate(iso) {
  if (!iso) return "";
  const [y, m, d] = iso.split("-").map(Number);
  return `${m}/${d}(${DAY_NAMES[new Date(y, m - 1, d).getDay()]})`;
}

/** 발신자 역할. 저장된 선택 > 설정의 담당자 이름 > 추론(1:1 방 상대가 아닌 유일한 사람, 또는 여러 방에 다 나오는 사람). 방 상대는 절대 담당자로 보지 않는다.
 *  규칙은 web/confirm.js 에 있다 — 확인서 알림톡을 만드는 서버 함수가 같은 규칙으로 같은 주문을 보게 하려고 한 곳에 두었다. */
function currentRoles(stats, parsed) {
  return Confirm.roles(ON, state.ws, stats, parsed);
}

function parseInput() {
  const ws = state.ws;
  // 읽기 전용(다른 사람이 편집 중)일 때는 서버에서 받은 오늘 작업을 그대로 읽기만 하고 아무것도 고치지 않는다
  let text = state.readOnly ? (ws.session.ordersText || "") : $("#orders").value;
  if (state.readOnly) { if ($("#orders").value !== text) $("#orders").value = text; }
  else {
    if (text.length > MAX_PASTE) { text = text.slice(0, MAX_PASTE); $("#orders").value = text; showError(`붙여넣은 글이 너무 길어 앞 ${MAX_PASTE.toLocaleString()}자만 읽습니다. 방을 나눠 붙여넣으세요.`); }
    if (ws.session.ordersText !== text) {
      if (text.trim() && !ws.session.startedAt) ws.session.startedAt = new Date().toISOString();
      ws.session.ordersText = text;
      touch();
    }
    if (!ws.session.baseDate) ws.session.baseDate = Store.today();
  }
  const parsed = Kakao.parseMessages(text, { baseDate: ws.session.baseDate || Store.today() });
  state.parsed = parsed;
  const stats = Kakao.senderStats(parsed.messages);
  const { roles, inferred } = currentRoles(stats, parsed);
  state.orders = Kakao.toOrders(parsed.messages, {
    roles, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: ws.session.deliveryDate || defaultDeliveryDate(),
  });
  const st = $("#parse-status");
  if (!text.trim()) { st.textContent = ""; $("#senders").innerHTML = ""; return; }
  const clients = new Set(state.orders.map((o) => o.거래처)).size;
  let msg = `${Kakao.describeFormat(parsed.formats)}${parsed.rooms > 1 ? ` · 카톡 방 ${parsed.rooms}개를 한 번에` : ""} · 메시지 ${parsed.messages.length}개 → 주문 ${state.orders.length}건 · 거래처 ${clients}곳`;
  if (parsed.duplicates) msg += ` · 같은 메시지 ${parsed.duplicates}개는 한 번만`;
  if (parsed.formats.includes("copy-nodate")) msg += ` · 날짜가 없어 ${labelDate(ws.session.baseDate)}에 받은 것으로 봅니다`;
  if (parsed.formats.includes("plain")) msg += " · 형식 없는 줄은 '(발신자 없음)' 주문으로 묶었습니다";
  if (inferred.length) msg += ` · ${inferred.join(", ")}${particle(inferred[inferred.length - 1], "은", "는")} 우리 담당자로 보고 뺐어요 (아니면 아래에서 바꾸세요)`;
  st.textContent = msg;
  renderSenders(stats, roles);
}

function renderSenders(stats, roles) {
  const box = $("#senders");
  if (stats.length < 2 && !(stats[0] && roles[stats[0].name] !== "order")) { box.innerHTML = ""; return; }
  box.innerHTML = `<span class="muted small" style="align-self:center">발신자:</span>` + stats.map((s) => `
    <span class="sender ${roles[s.name] === "order" ? "" : "me"}">
      <span>${esc(s.name)} <span class="muted small">${s.count}</span></span>
      <select data-sender="${esc(s.name)}" aria-label="${esc(s.name)} 역할" ${state.readOnly ? "disabled" : ""}>
        <option value="order" ${roles[s.name] === "order" ? "selected" : ""}>주문 거래처</option>
        <option value="me" ${roles[s.name] === "me" ? "selected" : ""}>우리 담당자</option>
        <option value="skip" ${roles[s.name] === "skip" ? "selected" : ""}>제외</option>
      </select>
    </span>`).join("");
  box.querySelectorAll("select").forEach((sel) => sel.addEventListener("change", () => {
    if (state.readOnly) return;
    state.ws.session.senders[sel.dataset.sender] = sel.value;
    if (sel.value === "me" && !state.ws.settings.담당자이름.includes(sel.dataset.sender)) state.ws.settings.담당자이름.push(sel.dataset.sender);
    touch();
    parseInput();
    if (state.result) process();
  }));
}

function renderEngineLine() {
  if (!state.ws) return;
  const eng = effectiveEngine();
  const names = { rule: "기본", llm: SERVER ? "AI" : "AI (API 키)", claude: "AI (claude.ai 계정)" };
  const hint = $("#engine-hint");
  if (state.ws.settings.engine !== eng) hint.textContent = `읽는 방법: 기본 (설정한 AI 방식을 이 화면에서는 쓸 수 없음)`;
  else if (eng === "rule") hint.textContent = "붙여넣으면 바로 읽어요. 못 알아들은 줄은 아래 '확인할 줄'에 모아 둡니다. AI 해석은 설정에서 켭니다.";
  else hint.textContent = `읽는 방법: ${names[eng]} · '다시 읽기'를 누르면 ${eng === "claude" ? "Claude를 호출합니다(2건씩, 처음이면 허용 여부를 묻습니다)" : "주문 1건당 1회 호출합니다"}.`;
}

// ============================================================ 처리
let processing = false;
let queued = null;
/** 주문을 읽어 결과를 그린다. cachedOnly: AI 를 새로 부르지 않고 이미 읽어 둔 결과만 쓴다(읽기 전용 화면, 남의 저장분을 받아 다시 그릴 때). */
async function process(opts = {}) {
  const cachedOnly = state.readOnly || opts.cachedOnly === true;
  if (processing) { queued = { cachedOnly: (queued ? queued.cachedOnly : true) && cachedOnly }; return; }   // 기다리는 요청 중 하나라도 '진짜 읽기'면 진짜로 읽는다
  const ws = state.ws;
  showError("");
  parseInput();
  if (!state.orders.length) { if (state.result) { state.result = null; $("#results").hidden = true; } return showError("읽을 주문이 없습니다. 카톡 대화를 붙여넣고, 발신자가 전부 '우리 담당자'로 되어 있지 않은지 확인하세요."); }
  if (!ws.items.length) return showError("품목 사전이 비어 있습니다. 품목 사전 화면에서 CSV를 올리거나 품목을 추가하세요.");
  const btn = $("#run");
  processing = true;
  btn.disabled = true;
  $("#progress").textContent = "읽는 중…";
  try {
    if (IN_CLAUDE && ws.settings.engine === "claude" && state.claudeReady) await state.claudeReady;
    const catalog = new ON.Catalog(ws.items, ws.clientAliases);
    const history = Store.history(ws);
    const extractor = await makeExtractor(catalog, history, cachedOnly);
    if (extractor.ai instanceof SampleExtractor) $("#progress").textContent = "Claude 응답 기다리는 중… (처음이면 허용 여부를 묻습니다)";
    const res = await ON.runOrders({
      orders: state.orders, catalog, history, extractor, concurrency: extractor.concurrency,
      cache: state.readOnly ? { ...ws.session.extracted } : ws.session.extracted, resolutions: ws.session.resolutions,
      noDeliveryDays: ws.settings.noDeliveryDays,
      onProgress: (done, total) => { $("#progress").textContent = `읽는 중 ${done}/${total}건`; },
    });
    state.result = res;
    render(res);
    const failed = res.resolved.filter((r) => r.사유.startsWith("구조화 실패"));
    if (state.readOnly) { $("#progress").textContent = extractor.fallbacks ? `편집 중인 사람이 아직 AI로 읽지 않은 ${extractor.fallbacks}건은 기본 방식으로 보여 줍니다` : ""; return; }
    if (cachedOnly && extractor.fallbacks) { $("#progress").textContent = `아직 AI로 읽지 않은 ${extractor.fallbacks}건은 기본 방식으로 보여 줍니다 — '다시 읽기'를 누르면 AI로 읽습니다`; return; }
    const used = extractor.ai?.usage;      // 서버 쪽 AI: 오늘 유통사가 쓴 호출 수
    $("#progress").textContent = `다 읽었어요` + (extractor.fallbacks ? ` · AI가 못 읽은 ${extractor.fallbacks}건은 기본 방식으로` : "")
      + (used && used.limit ? ` · 오늘 AI 호출 ${used.used}/${used.limit}건` : "");
    if (extractor.stopped) showError(`${extractor.stopped} 남은 주문은 기본 방식으로 읽었습니다.`);
    else if (failed.length) showError(`${failed.length}건은 읽지 못해 확인할 줄로 보냈습니다. 첫 오류: ${failed[0].line.메모}`);
    else if (res.orphaned) showError(`전에 고른 ${res.orphaned}건이 지금 주문과 맞지 않아 적용하지 않았습니다(메시지·이름을 고치면 생길 수 있어요). 확인할 줄에서 다시 골라 주세요.`);
    touch();
  } catch (e) {
    showError(e.message);
    $("#progress").textContent = "";
  } finally {
    processing = false;
    btn.disabled = false;
    if (queued) { const q = queued; queued = null; process(q); }
  }
}

// ============================================================ 결과 렌더링
/** 최근에 주문하던 거래처가 이 배치에 없으면 알린다 — 놓친 주문이 모든 문제의 시작이라서. */
function renderMissingClients(res) {
  const el = $("#missing-clients");
  const ref = res.orders.map((o) => o.수신시각.text.slice(0, 10)).sort().pop() || Store.today();
  const miss = Store.missingClients(state.ws, res.orders, ref);
  el.hidden = !miss.length;
  if (!miss.length) return;
  const dowName = DAY_NAMES[new Date(`${ref}T00:00:00`).getDay()];
  const names = miss.slice(0, 6).map((m) => `${esc(m.name)} <span class="muted">(${m.byWeekday ? `${esc(dowName)}요일마다 · ${esc(m.weekdayCount)}/${esc(Math.round(m.total / 7) || 1)}주` : `직전 주문 ${esc(labelDate(m.직전주문일))}`})</span>`).join(", ");
  const head = miss.every((m) => m.byWeekday) ? `${esc(dowName)}요일에 늘 주문하던 단골 ${miss.length}곳이 아직 안 왔어요` : `아직 주문이 없는 단골 ${miss.length}곳`;
  el.innerHTML = `<span><strong>${head}</strong> — ${names}${miss.length > 6 ? " 등" : ""}. 마감 전에 한 번 확인해 보세요.</span>`;
}

function renderTemplateButton() {
  const t = state.ws?.settings.template;
  const b = $("#dl-tpl");
  b.hidden = !t || !Object.keys(t.map).length || !!state.noDownloads;
  if (t) b.textContent = `내 서식 배송표${t.name ? ` (${t.name.replace(/\.xlsx$/i, "").slice(0, 20)})` : ""}`;
}

function isAdded(r) {
  const s = state.ws.session;
  return !!s.confirmedAt && s.confirmedKeys && !s.confirmedKeys.includes(r.key);
}

function confirmHash(text) { return ON.hashText(text); }

function render(res) {
  const s = res.summary;
  const ws = state.ws;
  $("#results").hidden = false;
  const confs = ON.confirmations(res.resolved);
  const sentN = confs.filter((c) => ws.session.sent[c.client] === confirmHash(c.text)).length;
  $("#k-orders").textContent = `${s.orders}건`;
  $("#k-orders-note").textContent = `거래처 ${s.clients}곳 · 품목 ${s.lines}줄 · ${labelDate(res.mainDate)} 납품`;
  $("#k-pending").textContent = `${s.pendingLines}줄`;
  $("#k-pending-note").textContent = s.pendingLines ? `${s.pendingOrders}건의 주문에서 · 고른 줄 ${s.resolvedLines}` : (s.resolvedLines ? `고른 줄 ${s.resolvedLines} · 남은 확인 없음` : "남은 확인 없음");
  $("#k-pending-tile").classList.toggle("warn", s.pendingLines > 0);
  $("#k-sent").textContent = `${sentN}/${confs.length}`;
  const added = ws.session.confirmedAt ? res.resolved.filter(isAdded).length : 0;
  $("#k-sent-note").textContent = added ? `확정 후 추가된 줄 ${added} — 확인서 다시 보내기` : (sentN < confs.length ? "거래처 확인서 탭에서 복사" : "모두 보냈어요");
  $("#k-auto").textContent = `${pct(s.autoLines, s.lines)}%`;
  $("#k-auto-note").textContent = `${s.autoLines}/${s.lines}줄 · 묻지 않고 바로 들어간 줄`;
  $("#tab-queue").textContent = `확인할 줄 (${s.pendingLines})`;
  renderMissingClients(res);
  renderTemplateButton();

  const evalEl = $("#eval");
  if (state.gold && state.sample && ws.settings.sample && $("#orders").value.trim() === state.sample.orders.trim() && !Object.keys(ws.session.resolutions).length) {
    const ev = ON.evaluate(res.resolved, res.orders, state.gold);
    evalEl.className = `eval ${ev.wrong.length ? "fail" : "pass"}`;
    evalEl.textContent = `샘플 정답과 비교 — 잘못 넣은 줄 ${ev.wrong.length} · 빠진 줄 ${ev.missed.length}`;
    evalEl.hidden = false;
  } else evalEl.hidden = true;

  const cs = $("#confirm-state");
  cs.textContent = ws.session.confirmedAt ? `${labelDate(ws.session.confirmedDate || res.mainDate)} 납품분 확정 ${new Date(ws.session.confirmedAt).toLocaleTimeString("ko-KR", { hour: "2-digit", minute: "2-digit" })} · 더 읽은 뒤 다시 확정하면 덮어써요` : "";
  $("#confirm-day").textContent = ws.session.confirmedAt ? `${labelDate(ws.session.confirmedDate || res.mainDate)} 납품분 다시 확정` : `${labelDate(res.mainDate)} 납품분 확정`;

  renderQueue(res);
  renderConfirm(res, confs);
  renderPicking(res);
  renderDetail(res);
  state.server?.ecount?.render();              // 서버 모드: 확정한 뒤에만 "이카운트로 보내기"가 보인다(web/ecount-ui.js)
  state.server?.notify?.render();              // 서버 모드: 확정한 뒤에만 "확인서 알림톡 보내기"가 보인다(web/notify-ui.js)
}

function table(headers, rows, rowClass = () => "", stack = false) {
  return `<div class="table-wrap"><table class="${stack ? "stack" : ""}"><thead><tr>${headers.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>` +
    `<tbody>${rows.map((r, i) => `<tr class="${rowClass(i)}">${r.map((c, j) => `<td data-label="${esc(headers[j])}">${c}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

const queueRows = (res) => res.resolved.filter((r) => r.status === "확인필요");
const sameKey = (r) => `${norm(r.line.품목명_원문)}|${ON.canonicalUnit(r.line.단위) || ""}|${r.사유.startsWith("수량") ? "q" : ""}`;

function renderQueue(res) {
  const rows = queueRows(res);
  const panel = $('[data-panel="queue"]');
  if (!rows.length) { panel.innerHTML = `<p class="empty">확인할 줄이 없습니다. 배송표를 내려받고 납품분을 확정하세요.</p>`; return; }
  const groups = new Map();
  for (const r of rows) { const k = sameKey(r); if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
  panel.innerHTML = `<p class="hint">자동으로 넣지 않은 줄입니다. <strong>확인</strong>을 눌러 품목과 수량을 고르면 바로 배송표에 들어가고, 고른 표현은 다음부터 자동으로 읽습니다. 같은 표현은 한 번에 함께 처리됩니다.</p>` +
    `<div class="row" style="margin-bottom:8px"><button type="button" class="primary small" id="queue-start">처음부터 차례로 확인 (${rows.length}줄)</button></div>` +
    table(["주문", "거래처", "원문", "이유", "후보", ""], rows.map((r) => {
      const same = groups.get(sameKey(r)).length;
      return [
        `#${r.order.순번} <span class="muted">${esc(r.order.수신시각.text.slice(11))}</span>${isAdded(r) ? ' <span class="badge add">추가분</span>' : ""}`,
        esc(r.order.거래처),
        `<strong>${esc(ON.rawText(r))}</strong>${same > 1 ? ` <span class="badge">같은 표현 ${same}건</span>` : ""}<div class="muted small">${esc(r.order.본문)}</div>`,
        esc(r.사유),
        r.후보.length ? r.후보.map((c) => `<span class="chip">${esc(c)}</span>`).join(" ") : `<span class="muted">없음</span>`,
        `<button type="button" class="small primary" data-resolve="${esc(r.key)}">확인</button>`,
      ];
    }), () => "pending", true);
  panel.querySelectorAll("[data-resolve]").forEach((b) => b.addEventListener("click", () => openResolve(b.dataset.resolve)));
  $("#queue-start")?.addEventListener("click", () => openResolve(rows[0].key));
}

function renderConfirm(res, confs) {
  const panel = $('[data-panel="confirm"]');
  const list = (confs || ON.confirmations(res.resolved)).slice().sort((a, b) => a.client.localeCompare(b.client, "ko"));
  const sent = state.ws.session.sent;
  const status = (c) => (!hasOwn(sent, c.client) ? "unsent" : sent[c.client] === confirmHash(c.text) ? "sent" : "changed");
  const done = list.filter((c) => status(c) === "sent").length;
  $("#tab-confirm").textContent = `거래처 확인서 (${done}/${list.length})`;
  panel.innerHTML = `<p class="hint">거래처 카톡에 그대로 붙여넣는 확인 문구입니다. 복사하면 '보냄'으로 표시되고 다음 거래처로 넘어갑니다. 보낸 뒤 내용이 바뀌면 '다시 보내기'로 표시됩니다.${state.server?.notify ? " 알림톡을 연결했으면 납품분을 확정한 뒤 '확인서 알림톡 보내기'로 보낼 수도 있습니다(알림톡으로 보낸 것은 여기서 '보냄'으로 표시되지 않습니다 — 결과 창과 기록 탭에서 봅니다)." : ""}</p>
    <div class="confirm-grid">${list.map((c, i) => `
    <article class="confirm ${status(c) === "sent" ? "sent" : ""}" id="confirm-card-${i}" data-client="${esc(c.client)}">
      <header><strong>${esc(c.client)}</strong>${c.pending ? `<span class="badge warn">확인 중 ${c.pending}</span>` : ""}${status(c) === "changed" ? `<span class="badge add">바뀜 — 다시 보내기</span>` : ""}
        <label><input type="checkbox" data-sent="${esc(c.client)}" ${status(c) === "sent" ? "checked" : ""} ${state.readOnly ? "disabled" : ""}> 보냄</label>
        <button type="button" class="ghost small" data-copy="${i}">복사</button></header>
      <pre id="confirm-${i}">${esc(c.text)}</pre>
    </article>`).join("")}</div>`;
  panel.querySelectorAll("[data-sent]").forEach((cb) => cb.addEventListener("change", () => {
    const c = list.find((x) => x.client === cb.dataset.sent);
    if (state.readOnly) return;
    if (cb.checked) sent[c.client] = confirmHash(c.text); else delete sent[c.client];
    touch(true); render(res);
  }));
  panel.querySelectorAll("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
    const i = +b.dataset.copy;
    let ok = true;
    try { await navigator.clipboard.writeText(list[i].text); b.textContent = "복사했어요"; }
    catch {
      ok = false;
      const range = document.createRange(); range.selectNodeContents($(`#confirm-${i}`));
      const sel = window.getSelection(); sel.removeAllRanges(); sel.addRange(range);
      b.textContent = "글을 선택했어요 · Ctrl+C";
    }
    if (ok && state.readOnly) setTimeout(() => (b.textContent = "복사"), 2000);   // 읽기 전용: 복사는 되지만 '보냄' 표시는 편집 중인 사람만
    else if (ok) {
      sent[list[i].client] = confirmHash(list[i].text); touch(true);
      setTimeout(() => { render(res); const next = list.findIndex((c, j) => j > i && status(c) !== "sent"); if (next >= 0) $(`#confirm-card-${next}`)?.scrollIntoView({ block: "center" }); }, 600);
    } else setTimeout(() => (b.textContent = "복사"), 2000);
  }));
}

function renderPicking(res) {
  const rows = ON.pickingList(res.resolved);
  const pending = res.summary.pendingLines;
  $('[data-panel="picking"]').innerHTML = `<h3 class="print-title">${esc(state.ws.settings.유통사명)} 피킹리스트 — ${labelDate(res.mainDate)} 납품</h3>` +
    table(["품목코드", "품목명", "규격", "단위", "합계", "거래처수", "거래처별"], rows.map((r) => [
      esc(r.item.품목코드), esc(r.item.품목명), esc(r.item.규격), esc(r.item.단위), `<strong>${ON.fmtNum(r.total)}</strong>`, r.perClient.size,
      esc([...r.perClient].map(([k, v]) => `${k} ${ON.fmtNum(v)}`).join(", ")),
    ])) + (pending ? `<p class="hint">※ 확인할 줄 ${pending}개는 아직 피킹에 없습니다.</p>` : "");
}

function statusCell(r) {
  if (r.status === "정상") return r.resolved ? `<span class="ok-text">넣음</span> <span class="muted small">직접 고름</span>` : `<span class="ok-text">넣음</span>`;
  if (r.status === "제외") return `<span class="excluded">제외</span>`;
  return `<span class="warn-text">확인 필요</span>`;
}

function renderDetail(res) {
  const groups = ON.groupBy(res.resolved, (r) => r.order.거래처);
  const panel = $('[data-panel="detail"]');
  panel.innerHTML = `<h3 class="print-title">${esc(state.ws.settings.유통사명)} 배송표 — ${labelDate(res.mainDate)} 납품</h3>` + [...groups].map(([client, rs]) => {
    const pend = rs.filter((r) => r.status === "확인필요").length;
    const okey = ON.orderKey(rs[0].order);
    const cue = rs.map((r) => ON.messageCue(r.order.본문)).find(Boolean);
    return `<details open><summary><strong>${esc(client)}</strong> <span class="muted">${rs.length}줄${pend ? ` · 확인 필요 ${pend}` : ""}</span>${cue ? ` <span class="badge warn">${esc(cue)}</span>` : ""}
        <button type="button" class="ghost small" data-add="${esc(okey)}">품목 추가</button></summary>` +
      table(["품목코드", "품목명", "규격", "수량", "단위", "상태", "이유", "원문", "주문", ""], rs.map((r) => [
        esc(r.item?.품목코드 ?? ""), esc(r.item?.품목명 ?? ""), esc(r.item?.규격 ?? ""),
        r.수량 == null ? "" : ON.fmtNum(r.수량), esc(r.단위 ?? ""), statusCell(r) + (isAdded(r) ? ' <span class="badge add">추가분</span>' : ""),
        esc(r.사유), esc(ON.rawText(r)), `#${r.order.순번} ${esc(r.order.수신시각.text.slice(11))}`,
        r.resolved ? `<button type="button" class="ghost small" data-undo="${esc(r.key)}">되돌리기</button>`
          : `<button type="button" class="ghost small" data-resolve="${esc(r.key)}">${r.status === "확인필요" ? "확인" : "고치기"}</button>`,
      ]), (i) => (rs[i].status === "확인필요" ? "pending" : rs[i].status === "제외" ? "excluded" : "")) + `</details>`;
  }).join("");
  panel.querySelectorAll("[data-resolve]").forEach((b) => b.addEventListener("click", () => openResolve(b.dataset.resolve)));
  panel.querySelectorAll("[data-undo]").forEach((b) => b.addEventListener("click", () => undoResolution(b.dataset.undo)));
  panel.querySelectorAll("[data-add]").forEach((b) => b.addEventListener("click", (ev) => { ev.preventDefault(); openAdd(b.dataset.add); }));
}

function undoResolution(key) {
  if (state.readOnly) return;
  const ws = state.ws;
  const res = hasOwn(ws.session.resolutions, key) ? ws.session.resolutions[key] : null;
  if (res?.learnedAlias) Store.forgetAlias(ws, res.learnedAlias.code, res.learnedAlias.alias, res.learnedAlias.scope); // 그때 배운 별칭도 같이 취소
  delete ws.session.resolutions[key];
  touch(true);
  renderChrome();
  process();
}

// ============================================================ 확인할 줄 해결 창
const rd = { key: null, r: null, code: null, add: false, newItem: null, userPicked: false };
const dlg = () => $("#resolve-dialog");
const itemLabel = (i) => `${esc(i.품목명)} <span class="muted small">${esc(i.규격)}·${esc(i.단위)} · ${esc(i.품목코드)}</span>`;

function sameExpressionLines(r) {
  if (!state.result || !r.line.품목명_원문 || r.line.품목명_원문.startsWith("(")) return [];
  const k = sameKey(r);
  return queueRows(state.result).filter((x) => x.key !== r.key && sameKey(x) === k);
}

function resetDialog() {
  rd.newItem = null; rd.userPicked = false; rd.code = null;
  $("#rd-search").value = ""; renderSearch("");
  $("#rd-qty").value = "";
  $("#rd-error").hidden = true;
  $("#rd-scope").checked = false; $("#rd-learn").checked = false; $("#rd-conv").checked = false;
  $("#rd-new-pick").hidden = true;
}

function openResolve(key) {
  const r = state.result?.resolved.find((x) => x.key === key);
  if (!r || state.readOnly) return;
  Object.assign(rd, { key, r, add: false });
  resetDialog();
  const q = queueRows(state.result);
  const pos = q.findIndex((x) => x.key === key);
  $("#rd-title").textContent = r.status === "확인필요" ? "확인할 줄" : "줄 고치기";
  $("#rd-pos").textContent = pos >= 0 ? `${pos + 1} / ${q.length}` : "";
  $("#rd-raw").textContent = ON.rawText(r);
  $("#rd-reason").textContent = r.사유 ? `— ${r.사유}` : "";
  $("#rd-ctx").textContent = `${r.order.거래처} · ${r.order.수신시각.text}\n${r.order.본문}`;
  $("#rd-dismiss").hidden = false;
  const cands = r.후보.map((c) => c.split(" ")[0]).filter((c) => state.ws.items.some((i) => i.품목코드 === c));
  if (r.item && !cands.includes(r.item.품목코드)) cands.unshift(r.item.품목코드);
  renderCands(cands);
  const same = sameExpressionLines(r);
  $("#rd-same-wrap").hidden = !same.length;
  if (same.length) { $("#rd-same").checked = true; $("#rd-same-label").textContent = `같은 표현 '${r.line.품목명_원문}' ${same.length}건에 함께 적용 (${[...new Set(same.map((x) => x.order.거래처))].slice(0, 4).join(", ")}${same.length > 4 ? " 등" : ""})`; }
  $("#rd-ok").textContent = pos >= 0 && pos < q.length - 1 ? "확정 → 다음" : "확정";
  // 이미 맞는 품목이 있는 줄(수량 확인·수정·취소 확인)만 미리 고른다. 비슷한 이름 후보는 사람이 눌러야 한다.
  selectCode(r.item ? r.item.품목코드 : null, false);
  if (!dlg().open) dlg().showModal();
  if (rd.code) $("#rd-qty").focus(); else if (cands.length) $("#rd-cands [data-code]")?.focus(); else $("#rd-search").focus();
}

function openAdd(orderKey) {
  const order = state.result?.orders.find((o) => ON.orderKey(o) === orderKey);
  if (!order || state.readOnly) return;
  const n = Object.keys(state.ws.session.resolutions).filter((k) => k.startsWith(`${orderKey}#add-`)).length + 1;
  Object.assign(rd, { key: `${orderKey}#add-${n}`, r: { order, line: { 품목명_원문: "", 수량: null, 단위: null }, 후보: [] }, add: true });
  resetDialog();
  $("#rd-title").textContent = "품목 추가";
  $("#rd-pos").textContent = "";
  $("#rd-raw").textContent = `${order.거래처} 주문에 품목을 더합니다`;
  $("#rd-reason").textContent = "";
  $("#rd-ctx").textContent = order.본문;
  $("#rd-dismiss").hidden = true;
  $("#rd-same-wrap").hidden = true;
  renderCands([]);
  $("#rd-ok").textContent = "추가";
  selectCode(null, false);
  if (!dlg().open) dlg().showModal();
  $("#rd-search").focus();
}

function renderCands(codes) {
  const box = $("#rd-cands");
  if (!codes.length) { box.innerHTML = `<span class="muted small">없음 — 아래에서 찾거나 새 품목으로 등록하세요</span>`; return; }
  box.innerHTML = codes.map((c, i) => {
    const it = state.ws.items.find((x) => x.품목코드 === c);
    return `<button type="button" class="chip" data-code="${esc(c)}" aria-pressed="false"><span class="muted">${i + 1}</span> ${esc(it.품목명)} <span class="muted">${esc(it.규격)}·${esc(it.단위)}</span></button>`;
  }).join("");
  box.querySelectorAll("[data-code]").forEach((b) => b.addEventListener("click", () => { selectCode(b.dataset.code, true); $("#rd-qty").focus(); }));
}

function renderSearch(q) {
  const box = $("#rd-list");
  const n = norm(q);
  const items = n ? state.ws.items.filter((i) => norm(i.품목명).includes(n) || norm(i.품목코드).includes(n) || i.별칭.some((a) => norm(a).includes(n))) : [];
  box.innerHTML = items.slice(0, 8).map((i) => `<button type="button" data-code="${esc(i.품목코드)}" aria-pressed="false">${itemLabel(i)}</button>`).join("");
  if (n && !items.length) box.innerHTML = `<span class="muted small">'${esc(q)}' 에 맞는 품목이 없습니다. "새 품목으로 등록"을 누르면 확정할 때 만듭니다.</span>`;
  box.querySelectorAll("[data-code]").forEach((b) => b.addEventListener("click", () => { selectCode(b.dataset.code, true); $("#rd-qty").focus(); }));
}

function currentItem() {
  if (rd.newItem) return rd.newItem;
  return rd.code ? state.ws.items.find((i) => i.품목코드 === rd.code) : null;
}

function selectCode(code, byUser) {
  rd.code = code;
  rd.newItem = null;
  $("#rd-new-pick").hidden = true;
  if (byUser) rd.userPicked = true;
  $$("#rd-cands [data-code], #rd-list [data-code]").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.code === code)));
  afterPick();
}

function afterPick() {
  const item = currentItem();
  const line = rd.r.line;
  $("#rd-unit").textContent = item ? `(${item.단위}${item.규격 && item.규격 !== `1${item.단위}` ? ` · ${item.규격}` : ""})` : "";
  const qtyEl = $("#rd-qty");
  const hint = $("#rd-qty-hint");
  if (item) {
    if (!qtyEl.value) {
      if (line.수량 != null) { const conv = ON.convert(line.수량, line.단위, item); qtyEl.value = conv != null ? conv : ""; }
      else if (!rd.add) { const prev = state.ws.clients[rd.r.order.거래처]?.직전주문; const p = prev && hasOwn(prev, item.품목코드) ? prev[item.품목코드] : null; if (p) qtyEl.value = p; }
    }
    hint.textContent = line.수량 != null && line.단위 ? `주문 표현: ${ON.fmtNum(line.수량)}${line.단위}` : (qtyEl.value && line.수량 == null ? "직전 주문 수량을 채워 두었어요" : "");
  } else hint.textContent = "";
  const raw = String(line.품목명_원문 || "").trim();
  const canLearn = item && raw && !raw.startsWith("(") && !rd.add && ![item.품목명, ...(item.별칭 || [])].some((n) => norm(n) === norm(raw));
  $("#rd-learn-wrap").hidden = !canLearn;
  $("#rd-scope-wrap").hidden = !canLearn;
  if (canLearn) {
    $("#rd-learn").checked = rd.userPicked || !!rd.newItem; // 사람이 직접 고른 뒤에만 기본으로 배운다
    $("#rd-learn-label").textContent = `다음부터 "${raw}"${particle(raw, "은", "는")} ${item.품목명}(으)로 자동`;
  }
  updateConvLabel();
}

function updateConvLabel() {
  const item = currentItem();
  const line = rd.r.line;
  const qty = parseFloat($("#rd-qty").value);
  const unit = ON.canonicalUnit(line.단위);
  const show = item && unit && unit !== item.단위 && line.수량 > 0 && qty > 0 && !rd.add && !rd.newItem;
  $("#rd-conv-wrap").hidden = !show;
  if (show) $("#rd-conv-label").textContent = `다음부터 ${item.품목명} 1${unit} = ${Math.round((qty / line.수량) * 1000) / 1000}${item.단위}로 환산`;
}

function closeResolve() { if (dlg().open) dlg().close(); }

/** '새 품목으로 등록': 바로 만들지 않고 골라 두었다가 확정할 때 만든다. 같은 이름이 이미 있으면 그 품목을 고른다. */
function pickNewItem() {
  const line = rd.r.line;
  const name = ($("#rd-search").value.trim() || String(line.품목명_원문 || "").trim()).replace(/^\(|\)$/g, "").slice(0, 60);
  if (!name) { $("#rd-error").textContent = "품목명을 검색란에 적은 뒤 누르세요."; $("#rd-error").hidden = false; return; }
  const existing = Store.findItemByName(state.ws, name);
  if (existing) { renderCands([existing.품목코드]); selectCode(existing.품목코드, true); $("#rd-error").textContent = `'${existing.품목명}' 품목이 이미 있어 그걸 골랐어요.`; $("#rd-error").hidden = false; $("#rd-qty").focus(); return; }
  const unit = ON.canonicalUnit(line.단위) || "개";
  rd.code = null;
  rd.newItem = { 품목코드: "", 품목명: name, 규격: `1${unit}`, 단위: unit, 별칭: [], 환산: {} };
  rd.userPicked = true;
  $$("#rd-cands [data-code], #rd-list [data-code]").forEach((b) => b.setAttribute("aria-pressed", "false"));
  $("#rd-new-pick").hidden = false;
  $("#rd-new-pick").textContent = `새 품목: ${name} (${unit}) — 확정하면 사전에 추가됩니다`;
  $("#rd-error").hidden = true;
  afterPick();
  $("#rd-qty").focus();
}

async function commitResolve() {
  if (state.readOnly) return closeResolve();
  const ws = state.ws;
  let item = currentItem();
  const qty = parseFloat($("#rd-qty").value);
  const err = $("#rd-error");
  if (!item) { err.textContent = "품목을 고르세요."; err.hidden = false; return; }
  if (!(qty > 0 && qty <= 100000)) { err.textContent = "수량을 0보다 크게 입력하세요."; err.hidden = false; return; }
  if (rd.newItem) {
    try { item = Store.addItem(ws, rd.newItem); } catch (e) { err.textContent = e.message; err.hidden = false; return; }
  }
  const line = rd.r.line;
  const res = { code: item.품목코드, qty, learned: false };
  if (rd.add) res.원문 = $("#rd-search").value.trim().slice(0, 40) || "(담당자 추가)";
  const clientOnly = !$("#rd-scope-wrap").hidden && $("#rd-scope").checked;
  if (!$("#rd-learn-wrap").hidden && $("#rd-learn").checked) {
    const l = Store.learnAlias(ws, item.품목코드, line.품목명_원문, { client: rd.r.order.거래처, clientOnly });
    if (l.ok && !l.already) { res.learned = true; res.learnedAlias = { code: item.품목코드, alias: l.alias, scope: l.scope || "" }; }
    if (!l.ok) showError(`"${line.품목명_원문}"${particle(line.품목명_원문, "을", "를")} 기억하지 못했어요: ${l.reason}`);
  }
  if (!$("#rd-conv-wrap").hidden && $("#rd-conv").checked) Store.learnConversion(ws, item.품목코드, ON.canonicalUnit(line.단위), qty / line.수량);
  ws.session.resolutions[rd.key] = res;
  // 같은 표현의 다른 줄도 함께: 수량은 각 줄의 주문 표현을 같은 품목 단위로 환산(안 되면 그 줄은 남긴다)
  if (!$("#rd-same-wrap").hidden && $("#rd-same").checked && !clientOnly) {
    for (const x of sameExpressionLines(rd.r)) {
      const q2 = x.line.수량 != null ? ON.convert(x.line.수량, x.line.단위, item) : (line.수량 == null ? qty : null);
      if (q2 > 0) ws.session.resolutions[x.key] = { code: item.품목코드, qty: q2, learned: false };
    }
  }
  touch(true);
  renderChrome();
  const wasQueue = rd.r.status === "확인필요";
  await process();
  const next = wasQueue && state.result ? queueRows(state.result)[0] : null;
  if (next) openResolve(next.key); else closeResolve();
}

async function dismissResolve() {
  if (state.readOnly) return closeResolve();
  state.ws.session.resolutions[rd.key] = { dismissed: true };
  touch(true);
  await process();
  const next = state.result ? queueRows(state.result)[0] : null;
  if (next) openResolve(next.key); else closeResolve();
}

// ============================================================ 확정 / 새 날
async function confirmDay() {
  const ws = state.ws;
  const res = state.result;
  if (!res || state.readOnly) return;
  for (const o of res.orders) Store.ensureClient(ws, o.거래처, o.발신자);
  const rec = Store.confirmDay(ws, res);
  touch(true);
  renderChrome();
  render(res);
  let msg = `${labelDate(rec.납품일)} 납품분을 확정했어요. 거래처별 '직전 주문'을 갱신했습니다${rec.소요분 ? ` · 붙여넣기부터 확정까지 ${rec.소요분}분` : ""}`;
  try { navigator.storage?.persist?.(); } catch { /* ignore */ }
  if (ws.settings.autoBackup && !ws.settings.sample && !IN_CLAUDE) { const name = await exportBackup(); if (name) msg += ` · 백업 파일도 저장했어요 (${name})`; }
  $("#progress").textContent = msg;
}

let newDayArmed = null;
function newDay() {
  if (state.readOnly) return;
  const btn = $("#new-day");
  if (!newDayArmed) {
    newDayArmed = setTimeout(() => { newDayArmed = null; btn.textContent = "새 날 시작"; }, 5000);
    btn.textContent = state.ws.session.confirmedAt || !state.result ? "정말요? 한 번 더" : "확정 안 했어요 — 그래도 지우려면 한 번 더";
    return;
  }
  clearTimeout(newDayArmed); newDayArmed = null; btn.textContent = "새 날 시작";
  // 서버 모드: 지울 글에 들어 있는 카카오톡 채널 주문은 "가져갔다" 표시가 밀려 있어도 이미 처리한 것으로 남긴다(web/inbound-ui.js)
  state.server?.inbound?.beforeNewDay();
  Store.newDay(state.ws);
  state.ws.session.deliveryDate = defaultDeliveryDate();
  state.result = null;
  $("#orders").value = "";
  $("#delivery-date").value = state.ws.session.deliveryDate;
  $("#results").hidden = true;
  $("#progress").textContent = "";
  touch(true);
  parseInput();
}

// ============================================================ 다운로드 / 백업
async function saveFile(blob, filename) {
  if (IN_CLAUDE) {
    const dl = await window.claude.use("downloads");
    if (!dl) return showError("이 화면에서는 파일 저장을 쓸 수 없습니다.");
    try { await dl.save({ filename, data: blob }); return true; }
    catch (e) { if (e?.code !== "declined") showError(`파일 저장 실패 (${e?.code || "unknown"}). 잠시 후 다시 눌러 주세요.`); return false; }
  }
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
  return true;
}

async function exportBackup() {
  const name = `오더노트_백업_${Store.today()}.json`;
  const ok = await saveFile(new Blob([Store.exportJson(state.ws)], { type: "application/json" }), name);
  if (ok) { state.ws.lastBackupAt = new Date().toISOString(); touch(true); renderBanners(); renderBackupStatus(); return name; }
  return null;
}

function renderBackupStatus() {
  const el = $("#backup-status");
  if (!el || !state.ws) return;
  el.textContent = state.ws.lastBackupAt ? `마지막 백업 ${new Date(state.ws.lastBackupAt).toLocaleString("ko-KR")}.` : "아직 백업 파일을 받은 적이 없습니다.";
}

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (window.ExcelJS) return resolve();
    const s = document.createElement("script");
    s.src = src; s.onload = resolve; s.onerror = () => reject(new Error(`${src} 불러오기 실패`));
    document.head.appendChild(s);
  });
}

const YELLOW = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFFF59D" } };
function sheetName(wb, raw) {
  const base = String(raw ?? "").replace(/[[\]:*?/\\]/g, "").replace(/^'+|'+$/g, "").slice(0, 27).trim() || "시트";
  const used = new Set(wb.worksheets.map((w) => w.name.toLowerCase()));
  let name = base, n = 1;
  while (used.has(name.toLowerCase())) name = `${base} (${++n})`;
  return name;
}
function addSheet(wb, name, header, rows, highlight = []) {
  const ws = wb.addWorksheet(sheetName(wb, name), { views: [{ state: "frozen", ySplit: 1 }] });
  ws.addRow(header).font = { bold: true };
  rows.forEach((r, i) => {
    const row = ws.addRow(r.map((c) => (typeof c === "string" ? c.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") : c)));
    if (highlight[i]) for (let c = 1; c <= header.length; c++) row.getCell(c).fill = YELLOW;
  });
  ws.columns.forEach((col, i) => {
    const width = Math.max(String(header[i]).length, ...rows.map((r) => String(r[i] ?? "").length));
    col.width = Math.min(Math.max(8, width * 1.6 + 2), 60);
  });
  return ws;
}

const DETAIL_HEAD = ["품목코드", "품목명", "규격", "수량", "단위", "상태", "이유", "원문", "메모", "주문"];
const detailRow = (r) => [r.item?.품목코드 ?? "", r.item?.품목명 ?? "", r.item?.규격 ?? "", r.수량, r.단위, r.status, r.사유, ON.rawText(r), r.line.메모 ?? "", `#${r.order.순번} ${r.order.수신시각.text.slice(11)}`];

async function withExcel(btn, fn) {
  btn.disabled = true;
  try { await loadScript(CONFIG.exceljs || "web/vendor/exceljs.min.js"); await fn(new window.ExcelJS.Workbook()); }
  catch (e) { showError(`엑셀 생성 실패: ${e.message}`); }
  finally { btn.disabled = false; }
}

function downloadXlsx() {
  const res = state.result;
  return withExcel($("#dl-xlsx"), async (wb) => {
    const pick = ON.pickingList(res.resolved);
    const ws = addSheet(wb, "피킹리스트", ["품목코드", "품목명", "규격", "단위", "합계수량", "거래처수", "거래처별"],
      pick.map((r) => [r.item.품목코드, r.item.품목명, r.item.규격, r.item.단위, r.total, r.perClient.size, [...r.perClient].map(([k, v]) => `${k} ${ON.fmtNum(v)}`).join(", ")]));
    if (res.summary.pendingLines) { ws.addRow([]); ws.addRow([`※ 확인할 줄 ${res.summary.pendingLines}개는 피킹 제외 — 확인큐.csv 참고`]).getCell(1).fill = YELLOW; }
    const added = res.resolved.filter((r) => r.status !== "제외" && isAdded(r));
    if (added.length) addSheet(wb, "추가분(확정 후)", ["거래처", ...DETAIL_HEAD], added.map((r) => [r.order.거래처, ...detailRow(r)]), added.map((r) => r.status === "확인필요"));
    for (const [client, rs] of ON.groupBy(res.resolved.filter((r) => r.status !== "제외"), (r) => r.order.거래처)) {
      addSheet(wb, client, DETAIL_HEAD, rs.map(detailRow), rs.map((r) => r.status === "확인필요"));
    }
    const buf = await wb.xlsx.writeBuffer();
    await saveFile(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `배송표_${res.mainDate.replace(/-/g, "")}.xlsx`);
  });
}

// 이카운트 "판매입력 → 웹자료올리기" 서식의 줄. 규칙(같은 거래처 = 같은 순번, 거래유형 11, 단가·금액은 비움)은 web/ecount.js 에 있고
// 서버 함수(이카운트로 보내기)와 같이 쓴다. 결과는 tests/fixtures/ecount-golden.json 으로 고정해 두었다.
const ecountRows = (res) => Ecount.rows(ON, state.ws, res);

/** 이카운트 업로드 엑셀. onlyClients(거래처 이름 집합)를 주면 그 거래처의 줄만 — "이카운트로 보내기"에서 실패한 거래처를 엑셀로 넘길 때 쓴다. */
function downloadErp(onlyClients = null, btn = $("#dl-erp")) {
  const res = state.result;
  return withExcel(btn, async (wb) => {
    const all = ecountRows(res);
    const rows = onlyClients ? all.filter((r) => onlyClients.has(r[3])) : all;
    const sheet = addSheet(wb, "판매입력", Ecount.HEAD, rows);
    sheet.getColumn(1).numFmt = "@"; sheet.getColumn(3).numFmt = "@"; sheet.getColumn(10).numFmt = "@";
    const buf = await wb.xlsx.writeBuffer();
    await saveFile(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `이카운트_판매입력_${res.mainDate.replace(/-/g, "")}${onlyClients ? "_실패분" : ""}.xlsx`);
  });
}

async function copyErp() {
  const rows = ecountRows(state.result);
  const tsv = rows.map((r) => r.map(ON.tsvCell).join("\t")).join("\n");
  const btn = $("#copy-erp");
  try { await navigator.clipboard.writeText(tsv); btn.textContent = `복사했어요 · ${rows.length}줄 (이카운트 표 첫 줄 아래에 붙여넣으세요)`; }
  catch { showError("이 화면에서는 복사를 쓸 수 없습니다. '이카운트 업로드 엑셀'을 내려받아 쓰세요."); }
  setTimeout(() => (btn.textContent = "이카운트 붙여넣기용 복사"), 3000);
}

const downloadCsv = () => saveFile(new Blob([ON.queueCsv(state.result.resolved)], { type: "text/csv;charset=utf-8" }), "확인큐.csv");

function printPanel(which) {
  document.body.classList.add(`print-${which}`);
  const after = () => document.body.classList.remove(`print-${which}`);
  window.addEventListener("afterprint", after, { once: true });
  window.print();
  setTimeout(after, 2000);
}

// ============================================================ 품목 사전 화면
function renderItems() {
  const ws = state.ws;
  const q = norm($("#items-search").value);
  const items = ws.items.filter((i) => !q || norm(i.품목명).includes(q) || norm(i.품목코드).includes(q) || i.별칭.some((a) => norm(a).includes(q)));
  const aliases = ws.items.reduce((n, i) => n + i.별칭.length, 0);
  const learned = ws.items.reduce((n, i) => n + i.학습.length, 0);
  $("#items-status").textContent = `품목 ${ws.items.length}개 · 별칭 ${aliases}개 (확인할 줄에서 배운 것 ${learned}개)${q ? ` · 검색 ${items.length}개` : ""}`;
  const box = $("#items-table");
  if (!ws.items.length) { box.innerHTML = `<p class="empty">품목이 없습니다. CSV를 올리거나 품목 추가를 누르세요.</p>`; return; }
  box.innerHTML = `<div class="table-wrap"><table><thead><tr><th>코드</th><th>품목명</th><th>규격</th><th>단위</th><th>별칭 (; 구분)</th><th>환산</th><th>이카운트 코드<br><span class="muted small">(다를 때만)</span></th><th class="num">배움</th><th></th></tr></thead><tbody>` +
    items.map((i) => `<tr data-code="${esc(i.품목코드)}">
      <td><code>${esc(i.품목코드)}</code></td>
      <td><input type="text" data-f="품목명" value="${esc(i.품목명)}" aria-label="품목명" maxlength="60"></td>
      <td><input type="text" class="short" data-f="규격" value="${esc(i.규격)}" aria-label="규격" maxlength="20"></td>
      <td><input type="text" class="short" data-f="단위" value="${esc(i.단위)}" aria-label="단위" maxlength="10"></td>
      <td><input type="text" data-f="별칭" value="${esc(i.별칭.join("; "))}" aria-label="별칭" maxlength="500"></td>
      <td><input type="text" class="short" data-f="환산" value="${esc(Object.entries(i.환산).map(([u, f]) => `${u}=${f}`).join("; "))}" placeholder="박스=10" aria-label="환산"></td>
      <td><input type="text" class="short" data-f="ERP코드" value="${esc(i.ERP코드 || "")}" aria-label="이카운트 코드" maxlength="30"></td>
      <td class="num">${i.학습.length || ""}</td>
      <td><button type="button" class="ghost small danger" data-del="${esc(i.품목코드)}">삭제</button></td>
    </tr>`).join("") + `</tbody></table></div>`;
  box.querySelectorAll("input[data-f]").forEach((inp) => inp.addEventListener("change", () => {
    const item = ws.items.find((x) => x.품목코드 === inp.closest("tr").dataset.code);
    const f = inp.dataset.f, v = inp.value.trim();
    if (f === "별칭") item.별칭 = v.split(";").map((a) => a.trim().slice(0, 30)).filter(Boolean);
    else if (f === "환산") {
      item.환산 = {};
      for (const part of v.split(";")) { const m = part.trim().match(/^(.+?)\s*=\s*([\d.]+)$/); if (m && parseFloat(m[2]) > 0) item.환산[ON.canonicalUnit(m[1])] = parseFloat(m[2]); }
      inp.value = Object.entries(item.환산).map(([u, f2]) => `${u}=${f2}`).join("; ");
    } else if (f === "품목명" && !v) { inp.value = item.품목명; return; }
    else item[f] = v;
    touch(); renderChrome();
  }));
  box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.armed) { Store.removeItem(ws, b.dataset.del); touch(true); renderChrome(); renderItems(); return; }
    b.dataset.armed = "1"; b.textContent = "정말 삭제";
    setTimeout(() => { delete b.dataset.armed; b.textContent = "삭제"; }, 3000);
  }));
}

function addItemRow() {
  const item = Store.addItem(state.ws, { 품목명: "새 품목", 규격: "", 단위: "개" });
  touch(); renderChrome();
  $("#items-search").value = "";
  renderItems();
  const inp = $(`#items-table tr[data-code="${CSS.escape(item.품목코드)}"] input[data-f="품목명"]`);
  if (inp) { inp.scrollIntoView({ block: "center" }); inp.focus(); inp.select(); }
}

async function importItems(input) {
  try {
    const r = Store.importItemsCsv(state.ws, await readFile(input));
    touch(true); renderChrome(); renderItems();
    $("#items-status").textContent = `CSV 가져오기: 추가 ${r.added}개 · 갱신 ${r.updated}개 · 총 ${r.total}개`;
  } catch (e) { showError(`CSV 가져오기 실패: ${e.message}. 첫 줄에 품목명(또는 품명) 열이 있어야 합니다.`); }
  finally { input.value = ""; }
}

// ============================================================ 거래처 화면
function summarizeOrder(ws, order) {
  const byCode = new Map(ws.items.map((i) => [i.품목코드, i]));
  return Object.entries(order || {}).map(([c, q]) => byCode.has(c) ? `${byCode.get(c).품목명} ${ON.fmtNum(q)}${byCode.get(c).단위}` : `${c} ${q}`).join(", ");
}

/** "대파 2단, 양파 1망" → {코드: 수량}. 규칙 엔진으로 읽고 사전에 있는 것만 받는다. */
async function parseLastOrder(ws, text) {
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const ext = await new ON.RuleExtractor(catalog, {}).extract({ 거래처: "", 수신시각: { y: 2026, mo: 1, d: 1, h: 0, mi: 0, text: "" }, 본문: text });
  const out = {}, miss = [];
  for (const l of ext.lines) {
    const m = catalog.match(l.품목명_원문);
    const q = m.item && l.수량 != null ? ON.convert(l.수량, l.단위, m.item) : null;
    if (m.item && q > 0) out[m.item.품목코드] = (out[m.item.품목코드] || 0) + q; else miss.push(l.품목명_원문);
  }
  return { out, miss };
}

function renderClients() {
  const ws = state.ws;
  const names = Object.keys(ws.clients).sort((a, b) => a.localeCompare(b, "ko"));
  const box = $("#clients-table");
  if (!names.length) { box.innerHTML = `<p class="empty">거래처가 없습니다. 납품분을 확정하면 자동으로 생기고, 직접 추가할 수도 있습니다.</p>`; return; }
  // 휴대폰 번호 칸은 서버 모드에서만 보인다(확인서 알림톡은 서버가 보낸다 — web/notify-ui.js). 서버 없는 모드의 표는 그대로다
  box.innerHTML = `<div class="table-wrap"><table><thead><tr><th>거래처명</th><th>카톡 이름</th><th>이카운트 거래처코드</th>${SERVER ? "<th>휴대폰 번호(알림톡)</th>" : ""}<th>직전 주문</th><th>직전 주문일</th><th class="num">주문 횟수</th><th></th></tr></thead><tbody>` +
    names.map((n) => { const c = ws.clients[n]; return `<tr data-name="${esc(n)}">
      <td><input type="text" data-f="name" value="${esc(n)}" aria-label="거래처명" maxlength="60"></td>
      <td><input type="text" data-f="kakao" value="${esc((c.표시이름 || []).join(", "))}" placeholder="카톡에 보이는 이름" aria-label="카톡 이름"></td>
      <td><input type="text" class="short" data-f="erp" value="${esc(c.ERP코드 || "")}" aria-label="이카운트 거래처코드" maxlength="30"></td>
      ${SERVER ? `<td><input type="tel" class="phone" data-f="phone" value="${esc(Store.formatPhone(c.휴대폰))}" placeholder="010-0000-0000" aria-label="휴대폰 번호" maxlength="20" autocomplete="off" inputmode="tel"></td>` : ""}
      <td class="small">${esc(summarizeOrder(ws, c.직전주문)) || `<span class="muted">없음</span>`}
        <div class="inline-edit"><input type="text" data-f="last" placeholder="직접 입력: 대파 2단, 양파 1망" aria-label="직전 주문 입력"></div></td>
      <td>${esc(c.직전주문일 || "")}</td>
      <td class="num">${esc(c.주문횟수 || 0)}</td>
      <td><button type="button" class="ghost small danger" data-del="${esc(n)}">삭제</button></td>
    </tr>`; }).join("") + `</tbody></table></div>`;
  box.querySelectorAll("input[data-f]").forEach((inp) => inp.addEventListener("change", async () => {
    const name = inp.closest("tr").dataset.name;
    let renamed = null;
    try {
      if (inp.dataset.f === "name") {
        if (state.readOnly) throw new Error("거래처 이름은 오늘 작업을 편집 중인 사람만 바꿀 수 있습니다(오늘 주문에 붙은 결정도 함께 옮겨야 해서요).");
        const before = new Set(Object.keys(ws.clients));
        Store.renameClient(ws, name, inp.value);
        const to = Object.keys(ws.clients).find((k) => !before.has(k));
        if (to) renamed = { from: name, to };
      }
      else if (inp.dataset.f === "kakao") ws.clients[name].표시이름 = inp.value.split(",").map((s) => s.trim().slice(0, 60)).filter((s) => s && s !== name);
      else if (inp.dataset.f === "erp") ws.clients[name].ERP코드 = inp.value.trim().slice(0, 30);
      else if (inp.dataset.f === "phone") {
        // 숫자만 남겨 저장한다. 휴대폰 번호 모양이 아니면 저장하지 않는다(틀린 번호로 알림톡이 나가지 않게). 비우면 번호를 지운다
        const digits = Store.normalizePhone(inp.value);
        if (inp.value.trim() && !digits) throw new Error("휴대폰 번호를 확인해 주세요. 010-1234-5678처럼 휴대폰 번호만 넣을 수 있습니다(일반 전화번호는 알림톡을 받을 수 없습니다).");
        if (digits) ws.clients[name].휴대폰 = digits; else delete ws.clients[name].휴대폰;
      }
      else if (inp.dataset.f === "last") {
        if (!inp.value.trim()) return;
        const { out, miss } = await parseLastOrder(ws, inp.value);
        if (!Object.keys(out).length) throw new Error(`알아들은 품목이 없습니다 (${miss.join(", ")}). 품목 사전의 이름과 수량·단위를 써 주세요.`);
        ws.clients[name].직전주문 = out; ws.clients[name].직전주문일 = Store.today();
        if (miss.length) showError(`사전에 없는 표현은 뺐습니다: ${miss.join(", ")}`);
      }
      touch(true);
      rerenderClientsKeepFocus(renamed);
    } catch (e) { showError(e.message); if (inp.dataset.f === "name") inp.value = name; if (inp.dataset.f === "phone") inp.value = Store.formatPhone(ws.clients[name]?.휴대폰); }
  }));
  box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", () => {
    if (b.dataset.armed) { delete ws.clients[b.dataset.del]; delete ws.clientAliases[b.dataset.del]; touch(true); renderChrome(); renderClients(); return; }
    b.dataset.armed = "1"; b.textContent = "정말 삭제";
    setTimeout(() => { delete b.dataset.armed; b.textContent = "삭제"; }, 3000);
  }));
}

/**
 * 칸을 고친 뒤 표를 다시 그리되, 사람이 Tab·클릭으로 옮겨 간 칸에 커서를 돌려놓는다.
 * 칸의 change 는 커서가 다음 칸으로 옮겨 가기 직전에 오므로, 바로 다시 그리면 옮겨 갈 칸이 사라져 커서가 없어진다.
 * 그래서 한 박자 뒤(옮겨 간 다음)에 다시 그리고, 옮겨 간 칸(거래처 이름 + 칸 종류)을 새 표에서 찾아 커서와 선택 범위를 돌려놓는다.
 * renamed = { from, to }: 거래처 이름을 바꾼 경우 그 줄은 새 이름으로 찾는다.
 */
function rerenderClientsKeepFocus(renamed) {
  setTimeout(() => {
    const a = document.activeElement;
    let target = null;
    if (a && a.matches && a.matches("#clients-table input[data-f]")) {
      let row = a.closest("tr")?.dataset.name;
      if (renamed && row === renamed.from) row = renamed.to;
      let start = null, end = null;
      try { start = a.selectionStart; end = a.selectionEnd; } catch { /* 선택 범위가 없는 칸 */ }
      target = { row, f: a.dataset.f, start, end };
    }
    if (state.view !== "clients") return;
    renderClients();
    if (!target || !target.row) return;
    const el = $(`#clients-table tr[data-name="${CSS.escape(target.row)}"] input[data-f="${target.f}"]`);
    if (!el) return;
    el.focus();
    try { if (target.start != null) el.setSelectionRange(target.start, target.end); } catch { /* type=tel 등 */ }
  }, 0);
}

function addClientRow() {
  const ws = state.ws;
  let name = "새 거래처", n = 1;
  while (hasOwn(ws.clients, name)) name = `새 거래처 ${++n}`;
  Store.ensureClient(ws, name);
  touch(); renderChrome(); renderClients();
  const inp = $(`#clients-table tr[data-name="${CSS.escape(name)}"] input[data-f="name"]`);
  if (inp) { inp.scrollIntoView({ block: "center" }); inp.focus(); inp.select(); }
}

// ============================================================ 기록 화면
function renderHistory() {
  const ws = state.ws;
  const st = Store.stats(ws);
  const k = $("#history-kpis");
  const days = ws.days.filter((d) => !d.sample || ws.settings.sample).slice().reverse();
  if (!days.length) {
    k.innerHTML = `<p class="empty">아직 확정한 날이 없습니다. 주문 처리 화면에서 "납품분 확정"을 누르면 여기에 쌓입니다.${ws.days.length ? " (샘플 모드에서 확정한 기록은 빠집니다)" : ""}</p>`;
    $("#history-table").innerHTML = "";
    return;
  }
  const before = ws.settings.beforeMinutes || 0;
  const avgMin = st.minuteDays ? Math.round(st.minutes / st.minuteDays) : null;
  const cut = before && avgMin ? Math.round((1 - avgMin / before) * 100) : null;
  k.innerHTML = `
    <div class="row" style="align-items:flex-end; gap:24px; margin-bottom:14px; flex-wrap:wrap">
      <div><div class="muted small">바로 들어간 줄 비율 (누적 · 사업 목표 85%)</div><div class="hero">${esc(Math.round(st.autoRate * 100))}%</div></div>
      <div class="kpis" style="flex:1; margin:0; grid-template-columns: repeat(4, 1fr)">
        <div class="kpi"><span class="label">확정한 날</span><span class="value">${esc(st.days)}일</span><span class="note">주문 ${esc(st.orders)}건 · ${esc(st.lines)}줄</span></div>
        <div class="kpi ${st.pendingRate <= 0.15 ? "good" : "warn"}"><span class="label">확인하고 넣은 줄 비율</span><span class="value">${esc(Math.round(st.pendingRate * 100))}%</span><span class="note">확정 때 남은 줄 / 전체 · 목표 15% 이하</span></div>
        <div class="kpi"><span class="label">하루 처리 시간</span><span class="value">${avgMin == null ? "–" : `${esc(avgMin)}분`}</span><span class="note">${cut == null ? (before ? "첫 붙여넣기 ~ 확정" : "설정에 도입 전 시간을 넣으면 단축률 표시") : `도입 전 ${esc(before)}분 → ${esc(cut)}% 단축`}</span></div>
        <div class="kpi"><span class="label">배운 표현</span><span class="value">${esc(st.aliasesLearned)}개</span><span class="note">확인할 줄에서 고른 것이 쌓입니다</span></div>
      </div>
    </div>`;
  $("#history-table").innerHTML = `<div class="table-wrap"><table><thead><tr><th>납품일</th><th class="num">주문</th><th class="num">줄</th><th>바로 들어간 줄</th><th class="num">직접 고른 줄</th><th class="num">남긴 줄</th><th class="num">제외</th><th class="num">소요(분)</th><th class="num">배움</th><th>읽기</th></tr></thead><tbody>` +
    days.map((d) => { const rate = d.라인 ? Math.round((d.자동 / d.라인) * 100) : 0; return `<tr>
      <td>${esc(d.납품일)}${d.sample ? ' <span class="badge">샘플</span>' : ""}</td><td class="num">${esc(d.주문)}</td><td class="num">${esc(d.라인)}</td>
      <td><span class="meter" aria-hidden="true"><i style="width:${Math.max(0, Math.min(100, rate))}%"></i></span>${esc(rate)}%</td>
      <td class="num">${esc(d.담당자확인 || 0)}</td><td class="num">${esc(d.확인)}</td><td class="num">${esc(d.제외 || 0)}</td><td class="num">${esc(d.소요분 ?? "")}</td><td class="num">${esc(d.학습 || 0)}</td><td class="small">${esc(d.engine)}</td>
    </tr>`; }).join("") + `</tbody></table></div>`;
}

// ============================================================ 설정 화면
function renderSettings() {
  const s = state.ws.settings;
  $("#s-name").value = s.유통사명;
  $("#s-me").value = s.담당자이름.join(", ");
  $("#s-footer").value = s.confirmFooter ?? "";
  $("#s-merge").value = s.mergeGapMin;
  $("#s-lead").value = s.leadDays;
  $("#s-before").value = s.beforeMinutes || "";
  $("#s-warehouse").value = s.warehouse || "";
  $("#s-key").value = s.apiKey || "";
  $("#s-model").value = s.model || "claude-opus-5-5";
  renderTemplateSettings();
  $("#s-remember").checked = !!s.rememberKey;
  $("#s-autobackup").checked = !!s.autoBackup;
  $("#s-nodays").innerHTML = DAY_NAMES.map((n, i) => `<label class="chip"><input type="checkbox" data-day="${i}" ${(s.noDeliveryDays || []).includes(i) ? "checked" : ""}> ${n}</label>`).join("");
  $$("#s-nodays input").forEach((cb) => cb.addEventListener("change", () => { s.noDeliveryDays = $$("#s-nodays input:checked").map((x) => +x.dataset.day); touch(); }));
  const avail = availableEngines().map((e) => e.id);
  $("#engine-llm-btn").hidden = !avail.includes("llm");
  $("#engine-claude-btn").hidden = !avail.includes("claude");
  $$("#engine-choice button").forEach((b) => b.setAttribute("aria-pressed", String(b.dataset.engine === s.engine)));
  $("#llm-opts").hidden = SERVER || s.engine !== "llm" || !avail.includes("llm");   // 서버 모드: API 키 입력란은 없다
  if (SERVER) {
    $("#engine-llm-title").textContent = "AI 해석";
    $("#engine-llm-desc").textContent = "키를 넣지 않아도 됩니다(서버에서 호출). 처음 보는 표현·사투리·\"어제 거 그대로\"에 강합니다. 주문 1건당 호출 1회이고 유통사마다 하루 호출 상한이 있습니다. 실패하거나 상한을 넘은 주문은 자동으로 기본 방식으로 처리합니다. 주문 메시지 원문이 AI 처리를 위해 Anthropic API로 전송됩니다.";
    $("#s-reset").hidden = true;      // 서버 데이터 삭제는 '계정 · 직원 → 탈퇴'에서(대표만)
    $("#backup-hint").textContent = "데이터는 서버에 유통사 단위로 저장되고, 같은 유통사 사람끼리 함께 씁니다. 백업 파일은 따로 보관하거나 다른 곳으로 옮길 때 받으세요.";
  }
  renderBackupStatus();
  state.server?.renderAccount();
  state.server?.inbound?.renderSettings();     // 서버 모드: 카카오톡 채널 수신 설정(web/inbound-ui.js)
  state.server?.ecount?.renderSettings();      // 서버 모드: 이카운트 연결 설정(web/ecount-ui.js)
  state.server?.notify?.renderSettings();      // 서버 모드: 확인서 알림톡 연결 설정(web/notify-ui.js)
}

function renderTemplateSettings() {
  const t = state.ws.settings.template;
  const box = $("#s-tpl-map");
  $("#s-tpl-clear").hidden = !t;
  if (!t) { $("#s-tpl-status").textContent = "아직 서식이 없습니다. 지금 쓰는 배송표 엑셀을 올리면 그 열 순서대로 내보냅니다."; box.innerHTML = ""; return; }
  $("#s-tpl-status").textContent = `${t.name || "서식"} · 시트 '${t.sheet}' · ${t.headerRow}번째 줄이 머리글 (${t.headers.filter(Boolean).length}열)${t.file ? " · 원본 서식(글꼴·테두리) 유지" : " · 머리글만 기억 (원본 파일 없음)"}`;
  box.innerHTML = Store.TEMPLATE_FIELDS.map((f) => `<label class="field"><span>${esc(f.label)}</span><select data-field="${esc(f.id)}">
      <option value="">(안 씀)</option>${t.headers.map((h, i) => h ? `<option value="${i + 1}" ${t.map[f.id] === i + 1 ? "selected" : ""}>${esc(h)}</option>` : "").join("")}
    </select></label>`).join("");
  box.querySelectorAll("select").forEach((sel) => sel.addEventListener("change", () => {
    const v = +sel.value;
    if (v) t.map[sel.dataset.field] = v; else delete t.map[sel.dataset.field];
    touch(); renderTemplateButton();
  }));
}

function bufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(bin);
}
function base64ToBuffer(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}
function sheetRows(sheet, max = 40) {
  const rows = [];
  sheet.eachRow({ includeEmpty: true }, (row, n) => { if (n <= max) rows[n - 1] = row.values.slice(1).map((v) => (v && typeof v === "object" ? (v.richText ? v.richText.map((x) => x.text).join("") : v.text ?? v.result ?? "") : v)); });
  return rows;
}
/** 유통사가 쓰던 배송표 엑셀을 서식으로 등록: 머리글 줄을 찾고 열을 짝짓고, 작으면 원본 파일도 기억해 글꼴·테두리를 그대로 쓴다. */
async function importTemplate(input) {
  const f = input.files && input.files[0];
  if (!f) return;
  if (f.size > 5_000_000) return showError("서식 파일이 너무 큽니다(5MB 초과). 빈 서식만 올려 주세요.");
  try {
    await loadScript(CONFIG.exceljs || "web/vendor/exceljs.min.js");
    const buf = await f.arrayBuffer();
    const wb = new window.ExcelJS.Workbook();
    await wb.xlsx.load(buf);
    let t = null;
    for (const sh of wb.worksheets) { t = Store.templateFromRows(sheetRows(sh), { name: f.name, sheet: sh.name }); if (t) break; }
    if (!t) return showError("머리글 줄을 찾지 못했습니다. 첫 30줄 안에 '거래처·품목·수량' 같은 제목이 있는 줄이 있어야 합니다.");
    if (f.size <= Store.TEMPLATE_FILE_MAX) t.file = bufferToBase64(buf);
    state.ws.settings.template = Store.normalizeTemplate(t);
    let note = f.size > Store.TEMPLATE_FILE_MAX ? ` · 파일이 ${Math.round(f.size / 1024)}KB라 머리글만 기억합니다(빈 서식은 보통 50KB 이하). 글꼴·테두리까지 쓰려면 데이터를 지운 빈 서식을 올리세요.` : "";
    if (!touch(true) && state.ws.settings.template.file) {            // 저장 공간이 모자라면 원본 파일은 포기하고 머리글만 남긴다
      state.ws.settings.template.file = "";
      note = " · 브라우저 저장 공간이 모자라 머리글만 기억합니다.";
      touch(true);
    }
    renderTemplateSettings(); renderTemplateButton();
    if (note) $("#s-tpl-status").textContent += note;
    $("#progress").textContent = "";
  } catch (e) { showError(`서식 읽기 실패: ${e.message}`); }
  finally { input.value = ""; }
}

function templateRows(res, t) {
  const rows = [];
  const withPending = !!t.map.상태;
  let n = 0;
  for (const [client, rs] of ON.groupBy(res.resolved.filter((r) => r.status === "정상" || (withPending && r.status === "확인필요")), (r) => r.order.거래처)) {
    const c = hasOwn(state.ws.clients, client) ? state.ws.clients[client] : null;
    for (const r of rs) {
      n++;
      const v = {
        순번: n, 납품일: r.line.납품일 || res.mainDate, 거래처명: client, 거래처코드: c?.ERP코드 || "",
        품목코드: r.item ? r.item.ERP코드 || r.item.품목코드 : "", 품목명: r.item?.품목명 ?? "", 규격: r.item?.규격 ?? "",
        수량: r.수량 ?? "", 단위: r.단위 ?? "", 원문: ON.rawText(r),
        비고: [r.status === "확인필요" ? r.사유 : "", r.line.메모 || "", r.resolved ? "직접 고름" : ""].filter(Boolean).join(" / "), 상태: r.status,
      };
      rows.push({ v, pending: r.status === "확인필요" });
    }
  }
  return rows;
}

/** 올려 둔 서식 파일의 수식·하이퍼링크를 값으로 바꾼다(백업 JSON으로 들어온 남의 파일일 수 있어서). */
function neutralizeWorkbook(wb) {
  for (const sh of wb.worksheets) {
    sh.eachRow({ includeEmpty: false }, (row) => row.eachCell({ includeEmpty: false }, (cell) => {
      const v = cell.value;
      if (v && typeof v === "object") {
        if ("formula" in v || "sharedFormula" in v) cell.value = v.result ?? "";
        else if ("hyperlink" in v) cell.value = v.text ?? "";
      }
    }));
    if (sh.dataValidations?.model) sh.dataValidations.model = {};
  }
}

/** 내 서식 배송표: 원본 파일이 있으면 그 시트의 머리글 아래에 줄을 채우고, 없으면 머리글만 같은 새 파일. */
function downloadTemplateXlsx() {
  const res = state.result;
  const t = state.ws.settings.template;
  if (!res || !t) return;
  if (!Object.keys(t.map).length) return showError("서식의 열 짝짓기가 비어 있습니다. 설정 → 내 배송표 서식에서 거래처·품목·수량 열을 골라 주세요.");
  return withExcel($("#dl-tpl"), async (wb) => {
    const rows = templateRows(res, t);
    const width = t.headers.length;
    let sheet = null, styles = null;
    if (t.file) {
      try {
        await wb.xlsx.load(base64ToBuffer(t.file));
        neutralizeWorkbook(wb);                                   // 백업 파일로 들어온 서식일 수 있으니 수식·링크는 값으로 바꾼다
        sheet = wb.getWorksheet(t.sheet) || wb.worksheets[0];
        const sample = sheet.getRow(t.headerRow + 1);
        styles = Array.from({ length: width }, (_, i) => (sample.getCell(i + 1).style ? JSON.parse(JSON.stringify(sample.getCell(i + 1).style)) : null));
        // 머리글 아래의 예시·합계 줄은 모두 지운다. 병합은 먼저 풀고, 줄은 아래에서부터 하나씩(ExcelJS의 spliceRows 는 끝 구간을 한꺼번에 지우지 못한다)
        for (const range of (sheet.model.merges || []).slice()) { const top = +(range.match(/\d+/) || [0])[0]; if (top > t.headerRow) sheet.unMergeCells(range); }
        for (let r = sheet.rowCount; r > t.headerRow; r--) sheet.spliceRows(r, 1);
      } catch (e) { sheet = null; styles = null; wb = new window.ExcelJS.Workbook(); showError(`원본 서식을 열지 못해 머리글만 같은 파일로 만듭니다 (${e.message})`); }
    }
    if (!sheet) { sheet = wb.addWorksheet(sheetName(wb, t.sheet || "배송표")); for (let r = 1; r < t.headerRow; r++) sheet.addRow([]); sheet.addRow(t.headers).font = { bold: true }; }
    rows.forEach((row, i) => {
      const cells = Array.from({ length: width }, () => null);
      for (const [field, col] of Object.entries(t.map)) { const val = row.v[field]; cells[col - 1] = typeof val === "string" ? val.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "") : val; }
      const r = sheet.insertRow(t.headerRow + 1 + i, cells);
      if (styles) styles.forEach((st, c) => { if (st) r.getCell(c + 1).style = JSON.parse(JSON.stringify(st)); });   // 줄마다 제 몫의 서식(공유하면 노란 칠이 번진다)
      if (row.pending) for (const col of Object.values(t.map)) r.getCell(col).fill = YELLOW;
    });
    const buf = await wb.xlsx.writeBuffer();
    await saveFile(new Blob([buf], { type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" }), `배송표_${res.mainDate.replace(/-/g, "")}_${(t.name || "내서식").replace(/\.xlsx$/i, "").replace(/[\\/:*?"<>|]/g, "").slice(0, 30)}.xlsx`);
  });
}

function bindSettings() {
  const s = () => state.ws.settings;
  $("#s-tpl-upload").addEventListener("click", () => $("#s-tpl-file").click());
  $("#s-tpl-file").addEventListener("change", (e) => importTemplate(e.target));
  $("#s-tpl-clear").addEventListener("click", () => { s().template = null; touch(true); renderTemplateSettings(); renderTemplateButton(); });
  $("#s-name").addEventListener("change", (e) => { s().유통사명 = e.target.value.trim().slice(0, 40) || s().유통사명; e.target.value = s().유통사명; ON.setDistributor(s().유통사명, s().confirmFooter); touch(); renderChrome(); });
  $("#s-me").addEventListener("change", (e) => { s().담당자이름 = e.target.value.split(",").map((x) => x.trim().slice(0, 60)).filter(Boolean); touch(); });
  $("#s-footer").addEventListener("change", (e) => { s().confirmFooter = e.target.value.trim().slice(0, 200); ON.setDistributor(s().유통사명, s().confirmFooter); touch(); });
  $("#s-merge").addEventListener("change", (e) => { s().mergeGapMin = Math.max(0, Math.min(180, +e.target.value || 0)); e.target.value = s().mergeGapMin; touch(); });
  $("#s-lead").addEventListener("change", (e) => { s().leadDays = Math.max(0, Math.min(7, +e.target.value || 0)); e.target.value = s().leadDays; touch(); });
  $("#s-before").addEventListener("change", (e) => { s().beforeMinutes = Math.max(0, +e.target.value || 0); touch(); });
  $("#s-warehouse").addEventListener("change", (e) => { s().warehouse = e.target.value.trim().slice(0, 20); touch(); });
  $("#s-key").addEventListener("change", (e) => { s().apiKey = e.target.value.trim(); touch(); });
  $("#s-model").addEventListener("change", (e) => { s().model = e.target.value.trim().slice(0, 60) || "claude-opus-5-5"; e.target.value = s().model; touch(); });
  $("#s-remember").addEventListener("change", (e) => { s().rememberKey = e.target.checked; touch(); });
  $("#s-autobackup").addEventListener("change", (e) => { s().autoBackup = e.target.checked; touch(); });
  $$("#engine-choice button").forEach((b) => b.addEventListener("click", () => { s().engine = b.dataset.engine; touch(); renderSettings(); renderEngineLine(); }));
  $("#s-export").addEventListener("click", exportBackup);
  $("#backup-now").addEventListener("click", exportBackup);
  $("#s-import").addEventListener("click", () => $("#s-import-file").click());
  let importArmed = null;
  $("#s-import-file").addEventListener("change", async (e) => {
    try {
      const ws = Store.importJson(await readFile(e.target));
      const cur = state.ws;
      if (cur && (cur.days.length || cur.session.ordersText) && !importArmed) {
        // 지금 작업공간을 덮어쓰기 전에 한 번 더 묻고, 현재 것은 .prev 로 남겨 둔다
        importArmed = ws;
        showError(`지금 작업공간(확정 ${cur.days.length}일, 오늘 작업 ${cur.session.ordersText ? "있음" : "없음"})을 가져온 파일로 덮어씁니다. 맞으면 '백업 가져오기'를 다시 눌러 같은 파일을 고르세요.`);
        setTimeout(() => { importArmed = null; }, 20000);
        return;
      }
      if (!SERVER) { try { localStorage.setItem(`${Store.KEY}.prev`, JSON.stringify(cur || {})); } catch { /* ignore */ } }
      importArmed = null;
      startWorkspace(ws);
    } catch (err) { showError(`백업 가져오기 실패: ${err.message}`); }
    finally { e.target.value = ""; }
  });
  let resetArmed = null;
  $("#s-reset").addEventListener("click", () => {
    const hint = $("#s-reset-hint");
    if (!resetArmed) { resetArmed = setTimeout(() => { resetArmed = null; hint.hidden = true; }, 5000); hint.hidden = false; return; }
    clearTimeout(resetArmed); resetArmed = null; hint.hidden = true;
    try { localStorage.setItem(`${Store.KEY}.prev`, JSON.stringify(state.ws || {})); localStorage.removeItem(Store.KEY); } catch { /* ignore */ }
    state.ws = null; state.result = null;
    $("#orders").value = "";
    $("#results").hidden = true;
    renderChrome();
    showView("onboard");
  });
  $("#leave-sample").addEventListener("click", () => {
    if (state.readOnly) return;
    Store.leaveSample(state.ws);
    state.ws.session.deliveryDate = defaultDeliveryDate();
    state.result = null;
    $("#orders").value = "";
    $("#delivery-date").value = state.ws.session.deliveryDate;
    $("#results").hidden = true;
    $("#progress").textContent = "샘플을 지웠습니다. 기본 식자재 사전은 남아 있습니다. 카톡 주문을 붙여넣으세요.";
    touch(true); renderChrome(); showView("inbox"); parseInput();
  });
}

// ============================================================ 이벤트 연결
function bind() {
  $$("#nav button").forEach((b) => b.addEventListener("click", () => showView(b.dataset.view)));
  // 온보딩
  $("#ob-default").addEventListener("click", async () => {
    try { const ws = Store.loadDefaultItems(Store.blank(), await loadSampleData()); startWorkspace(ws); $("#progress").textContent = `기본 식자재 사전 ${ws.items.length}개를 불러왔습니다. 카톡 주문을 붙여넣으세요.`; }
    catch (e) { showError(`기본 사전을 불러오지 못했습니다: ${e.message}`); }
  });
  $("#ob-sample").addEventListener("click", async () => {
    try { const ws = Store.loadSample(Store.blank(), await loadSampleData()); ws.settings.유통사명 = $("#ob-name").value.trim().slice(0, 40) || ws.settings.유통사명; ws.session.deliveryDate = "2026-10-18"; startWorkspace(ws); await process(); }
    catch (e) { showError(`샘플을 불러오지 못했습니다: ${e.message}`); }
  });
  $("#ob-csv").addEventListener("click", () => $("#ob-csv-file").click());
  $("#ob-csv-file").addEventListener("change", async (e) => {
    try {
      const ws = Store.blank();
      const r = Store.importItemsCsv(ws, await readFile(e.target));
      if (!r.total) throw new Error("품목을 읽지 못했습니다");
      startWorkspace(ws);
      $("#progress").textContent = `품목 ${r.total}개를 불러왔습니다. 이제 카톡 주문을 붙여넣으세요.`;
    } catch (err) { showError(`CSV 읽기 실패: ${err.message}. 첫 줄에 품목명(또는 품명) 열이 있어야 합니다.`); }
    finally { e.target.value = ""; }
  });
  $("#ob-import").addEventListener("click", () => $("#ob-import-file").click());
  $("#ob-import-file").addEventListener("change", async (e) => {
    try { startWorkspace(Store.importJson(await readFile(e.target))); }
    catch (err) { showError(`백업 가져오기 실패: ${err.message}`); }
    finally { e.target.value = ""; }
  });
  // 주문 입력: 타이핑은 인식만, 붙여넣기는 기본 방식일 때 바로 읽기
  let t = null;
  $("#orders").addEventListener("input", () => { if (state.readOnly) return; clearTimeout(t); t = setTimeout(parseInput, 250); });
  $("#orders").addEventListener("paste", () => { if (state.readOnly) return; setTimeout(() => { parseInput(); if (effectiveEngine() === "rule" && !(IN_CLAUDE && state.ws.settings.engine === "claude" && state.claudeSample === undefined) && state.orders.length) process(); }, 50); });
  $("#load-sample-orders").addEventListener("click", async () => {
    if (state.readOnly) return;
    try { const s = await loadSampleData(); $("#orders").value = s.orders; parseInput(); if (effectiveEngine() === "rule") process(); }
    catch (e) { showError(`샘플을 불러오지 못했습니다: ${e.message}`); }
  });
  $("#clear-orders").addEventListener("click", () => { if (state.readOnly) return; $("#orders").value = ""; parseInput(); });
  $("#delivery-date").addEventListener("change", (e) => { if (state.readOnly) return; state.ws.session.deliveryDate = Store.validDate(e.target.value) || defaultDeliveryDate(); e.target.value = state.ws.session.deliveryDate; touch(); parseInput(); if (state.result) process(); });
  $("#run").addEventListener("click", () => { if (!state.readOnly) process(); });
  // 결과
  $$('[role="tab"]').forEach((tab) => tab.addEventListener("click", () => {
    $$('[role="tab"]').forEach((x) => x.setAttribute("aria-selected", String(x === tab)));
    $$(".panel").forEach((p) => (p.hidden = p.dataset.panel !== tab.dataset.tab));
  }));
  $("#dl-xlsx").addEventListener("click", downloadXlsx);
  $("#dl-erp").addEventListener("click", () => downloadErp());
  $("#dl-tpl").addEventListener("click", downloadTemplateXlsx);
  $("#copy-erp").addEventListener("click", copyErp);
  $("#dl-csv").addEventListener("click", downloadCsv);
  $("#print-picking").addEventListener("click", () => printPanel("picking"));
  $("#print-detail").addEventListener("click", () => printPanel("detail"));
  $("#confirm-day").addEventListener("click", confirmDay);
  $("#new-day").addEventListener("click", newDay);
  // 해결 창
  $("#rd-search").addEventListener("input", (e) => renderSearch(e.target.value));
  $("#rd-qty").addEventListener("input", updateConvLabel);
  $("#rd-ok").addEventListener("click", commitResolve);
  $("#rd-cancel").addEventListener("click", closeResolve);
  $("#rd-dismiss").addEventListener("click", dismissResolve);
  $("#rd-new").addEventListener("click", pickNewItem);
  $("#rd-form").addEventListener("submit", (e) => { e.preventDefault(); commitResolve(); });
  dlg().addEventListener("keydown", (e) => {
    const inField = !!e.target.closest("input, textarea, select");
    if (e.key === "Enter") {
      if (e.shiftKey) { if (!rd.add) { e.preventDefault(); dismissResolve(); } return; }   // Shift+Enter = 주문 아님 (어디서든)
      if (e.target.closest("button")) return;                                             // 버튼은 그냥 눌림
      e.preventDefault();
      if (e.target.closest("#rd-search")) { const first = $("#rd-list [data-code]"); if (first) { selectCode(first.dataset.code, true); $("#rd-qty").focus(); } return; } // 검색란 Enter = 첫 결과 선택
      commitResolve(); return;
    }
    if (!inField && /^[1-9]$/.test(e.key)) { const b = $$("#rd-cands [data-code]")[+e.key - 1]; if (b) { e.preventDefault(); selectCode(b.dataset.code, true); $("#rd-qty").focus(); } }
  });
  // 품목·거래처
  $("#items-search").addEventListener("input", renderItems);
  $("#items-add").addEventListener("click", addItemRow);
  $("#items-import").addEventListener("click", () => $("#items-file").click());
  $("#items-file").addEventListener("change", (e) => importItems(e.target));
  $("#items-export").addEventListener("click", () => saveFile(new Blob([Store.itemsCsv(state.ws)], { type: "text/csv;charset=utf-8" }), "품목사전.csv"));
  $("#clients-add").addEventListener("click", addClientRow);
  bindSettings();
  window.addEventListener("hashchange", () => { const v = viewFromHash(); if (state.ws && VIEWS.includes(v) && !GATE_VIEWS.includes(v) && !GATE_VIEWS.includes(state.view)) showView(v); });
}

// ============================================================ 시작
async function boot() {
  bind();
  state.claudeReady = setupClaude(); // 준비되면 엔진 목록이 바뀐다
  loadSampleData().catch(() => { /* 샘플 없이도 동작 */ });
  if (window.__demoReady) await window.__demoReady;   // ?demo= 데모 작업공간 준비 (web/demo.js)
  if (SERVER) {
    // 서버 모드: 로그인·유통사 확인이 끝나면 account.js 가 작업공간을 연다
    try { const { initServer } = await import("./account.js"); state.server = await initServer(serverHooks); }
    catch (e) { showView("auth"); showError(`서버 연결 화면을 불러오지 못했습니다: ${e.message}`); }
    return;
  }
  await openLocal();
}

/** 이 브라우저(localStorage)에 저장된 작업공간을 연다. 없으면 시작 화면. */
async function openLocal() {
  const ws = Store.load();
  if (!ws) { showView("onboard"); return; }
  await openWorkspace(ws);
}

/** 작업공간을 화면에 올린다(시작할 때, 서버에서 불러왔을 때). */
async function openWorkspace(ws) {
  state.ws = ws;
  state.result = null;
  ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
  if (!ws.session.deliveryDate) ws.session.deliveryDate = defaultDeliveryDate();
  renderChrome();
  $("#orders").value = ws.session.ordersText || "";
  $("#delivery-date").value = ws.session.deliveryDate;
  $("#results").hidden = true;
  $("#progress").textContent = "";
  const v = viewFromHash();
  showView(VIEWS.includes(v) && !GATE_VIEWS.includes(v) ? v : "inbox");
  parseInput();
  if (IN_CLAUDE && ws.settings.engine === "claude") await state.claudeReady;
  // 이어서 작업할 수 있게, 비용이 없을 때(규칙 엔진이거나 AI 결과가 캐시돼 있을 때)만 자동으로 다시 읽는다
  if (state.orders.length && (effectiveEngine() === "rule" || Object.keys(ws.session.extracted).length)) await process();
}

/** 작업공간을 화면에서 내린다(로그아웃·탈퇴). 저장된 데이터는 건드리지 않는다. */
function closeWorkspace() {
  clearTimeout(saveTimer); saveTimer = null;
  if ($("#resolve-dialog").open) $("#resolve-dialog").close();
  state.ws = null; state.result = null; state.parsed = null; state.orders = [];
  $("#orders").value = "";
  $("#results").hidden = true;
  $("#progress").textContent = "";
  renderChrome();
  if (!IN_CLAUDE) { try { history.replaceState(null, "", location.pathname + location.search); } catch { /* ignore */ } }   // 다음 로그인은 주문 처리 화면부터
}

// web/account.js(서버 모드 화면)에 넘겨 주는 것들
const serverHooks = {
  $, $$, esc, state, CONFIG, Store, ON, showView, showError, renderChrome,
  openLocal, openWorkspace, closeWorkspace, flushSave, startWorkspace,
  applyRemote, saveFile, setReadOnly,
  // 이카운트로 보내기(web/ecount-ui.js)에서 실패한 거래처만 엑셀로 넘길 때 쓴다
  downloadErp: (clients, btn) => downloadErp(clients, btn),
  // 받은 주문 가져오기(web/inbound-ui.js)가 붙여넣기와 같은 경로를 타기 위해 쓴다
  parseInput: () => parseInput(), process: (opts) => process(opts), effectiveEngine: () => effectiveEngine(),
  // 서버가 이미 읽어 둔 결과를 AI 캐시(session.extracted)에 넣을 때 쓰는 이름 — 캐시 키에 들어간다
  aiEngineName: () => aiEngineName(),
  // 알림톡이 안 된 거래처(web/notify-ui.js): 그 거래처의 확인서(복사해서 카톡에 붙여넣는 글)로 바로 간다
  showConfirmCard: (client) => showConfirmCard(client),
};

/** 주문 처리 화면의 "거래처 확인서" 탭을 열고 그 거래처의 확인서로 간다(복사 버튼에 초점). */
function showConfirmCard(client) {
  if (state.view !== "inbox") showView("inbox");
  $("#tab-confirm").click();
  const card = $$('[data-panel="confirm"] article.confirm').find((a) => a.dataset.client === client);
  if (!card) return;
  card.scrollIntoView({ block: "center" });
  card.querySelector("[data-copy]")?.focus();
}

/** 오늘 작업을 다른 창이 편집 중이면 주문 처리 화면을 읽기 전용으로 바꾼다(보기·내려받기는 그대로). */
function setReadOnly(flag) {
  const changed = state.readOnly !== !!flag;
  state.readOnly = !!flag;
  document.body.classList.toggle("readonly", state.readOnly);
  $("#orders").readOnly = state.readOnly;
  $("#delivery-date").disabled = state.readOnly;
  if (state.readOnly && $("#resolve-dialog").open) $("#resolve-dialog").close();
  state.server?.inbound?.render();             // 읽기 전용이면 받은 주문 가져오기를 막는다
  state.server?.ecount?.render();              // 읽기 전용이면 이카운트로 보내기도 막는다
  state.server?.notify?.render();              // 읽기 전용이면 알림톡 보내기도 막는다
  if (changed && state.ws && !GATE_VIEWS.includes(state.view)) { parseInput(); if (state.result) render(state.result); }
}

/** 서버에서 최신본을 받았을 때(다른 사람이 저장했거나, 충돌로 다시 불러왔을 때) 화면을 그 내용으로 바꾼다. */
async function applyRemote(ws, info = {}) {
  if ($("#resolve-dialog").open) $("#resolve-dialog").close();
  const prev = state.view;
  state.ws = ws;
  ON.setDistributor(ws.settings.유통사명, ws.settings.confirmFooter);
  if (!ws.settings.onboarded) { state.result = null; $("#results").hidden = true; renderChrome(); showView("onboard"); return; }
  if (!ws.session.deliveryDate) ws.session.deliveryDate = defaultDeliveryDate();
  renderChrome();
  if (info.session !== false || GATE_VIEWS.includes(prev)) {      // 오늘 작업이 바뀌었을 때만 입력란을 바꾼다(치던 글을 건드리지 않게)
    $("#orders").value = ws.session.ordersText || "";
    $("#delivery-date").value = ws.session.deliveryDate;
  }
  showView(GATE_VIEWS.includes(prev) || !prev ? "inbox" : prev);  // 지금 보던 화면을 새 내용으로 다시 그린다
  parseInput();
  if (state.orders.length) await process({ cachedOnly: true });     // 남의 저장분 때문에 다시 그리는 것이므로 AI 를 새로 부르지 않는다(비용)
  else { state.result = null; $("#results").hidden = true; }
}

// 키를 저장하지 않는 설정이면 저장 직전에 키를 뺀다
const _save = Store.save;
Store.save = (ws, st) => _save(ws.settings.rememberKey ? ws : { ...ws, settings: { ...ws.settings, apiKey: "" } }, st);

boot();
