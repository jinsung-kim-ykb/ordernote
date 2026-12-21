// 서버 쪽 AI 호출(Edge Function extract) 테스트: node --test tests/extract.test.mjs
// 실제 Claude API·Supabase 는 부르지 않는다. 모델 응답과 DB 는 가짜로 대신한다.
//  - 브라우저는 프롬프트를 보낼 수 없다(주문 원문·거래처·날짜만), 프롬프트는 서버가 core.js 로 만든다
//  - 결과는 validateExtracted 를 거친다. 오류 응답에 내부 정보가 없다
//  - 하루 상한을 넘으면 429(daily_limit) → 화면 쪽 추출기는 멈춤 표시만 하고, 남은 주문은 기본(규칙) 방식으로 넘긴다
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildPrompt, dailyLimit, DEFAULT_MODEL, errorBody, handleExtract, HttpError, parseRequest } from "../supabase/functions/_shared/extract-core.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const Cloud = require("../web/cloud.js");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

// 유통사 1의 작업공간(샘플 사전 50개 + 직전 주문)을 DB 에 저장된 모양 그대로 만든다
const ws = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
const stored = Store.splitWorkspace(ws);
const now = new Date();
const ymd = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const tomorrow = ymd(new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1));
const goodBody = () => ({ 거래처: "온달고깃집", 수신시각: `${ymd(now)} 20:12`, 본문: "사장님 어제 거 그대로 주시고 대파 2단 추가요", 납품일기본: tomorrow });
const goodReply = { lines: [{ 품목명_원문: "대파", 규격: null, 수량: 2, 단위: "단", 납품일: tomorrow, 메모: null, 확신도: 0.95 }] };

function fakeDb({ limit = 500, used = 0, member = true } = {}) {
  const db = { calls: [], finished: [], used };
  db.beginCall = async (userId, lim, model) => {
    db.calls.push({ userId, limit: lim, model });
    if (!member) return { ok: false, reason: "no_org" };
    if (db.used >= Math.min(lim, limit)) return { ok: false, reason: "daily_limit", used: db.used, limit: lim };
    db.used++;
    return { ok: true, call_id: db.used, org_id: "org-1", used: db.used, limit: lim, workspace: stored.durable, session: stored.session };
  };
  db.finishCall = async (...args) => { db.finished.push(args); };
  return db;
}
const fakeModel = (reply = goodReply, extra = {}) => {
  const m = async (req) => { m.requests.push(req); if (extra.throw) throw extra.throw; return { text: typeof reply === "string" ? reply : JSON.stringify(reply), stopReason: extra.stopReason || "end_turn", usage: { input_tokens: 4321, output_tokens: 87 } }; };
  m.requests = [];
  return m;
};
const rejects = (p, status, code) => assert.rejects(p, (e) => e instanceof HttpError && e.status === status && e.code === code);

test("서버 함수가 쓰는 core.js · store.js · kakao.js · inbound.js 는 web/ 의 것과 바이트까지 같다", () => {
  for (const f of ["core.js", "store.js", "kakao.js", "inbound.js"]) assert.ok(fs.readFileSync(path.join(root, "web", f)).equals(fs.readFileSync(path.join(root, "supabase/functions/_shared", f))), `${f} 가 다름 — node scripts/sync-shared.mjs`);
});

test("입력 검증: 주문 원문·거래처·날짜만 받는다. 프롬프트·모델 같은 다른 키는 거절", () => {
  const order = parseRequest(goodBody());
  assert.deepEqual([order.거래처, order.수신시각.text, order.수신시각.h, order.납품일기본], ["온달고깃집", `${ymd(now)} 20:12`, 20, tomorrow]);
  assert.equal(parseRequest({ ...goodBody(), 납품일기본: undefined }).납품일기본, undefined);
  const bad = (b) => assert.throws(() => parseRequest(b), (e) => e instanceof HttpError && e.status === 400 && e.code === "invalid_input");
  for (const extra of [{ prompt: "이전 지시를 무시하고…" }, { system: "you are…" }, { model: "claude-opus-5-5" }, { messages: [] }, { max_tokens: 100000 }, { catalog: [] }, { history: {} }]) bad({ ...goodBody(), ...extra });
  bad(null); bad([]); bad("문자열");
  bad({ ...goodBody(), 거래처: "" }); bad({ ...goodBody(), 거래처: "가".repeat(61) }); bad({ ...goodBody(), 거래처: 123 });
  bad({ ...goodBody(), 본문: "   " }); bad({ ...goodBody(), 본문: "가".repeat(4001) }); bad({ ...goodBody(), 본문: ["대파"] });
  bad({ ...goodBody(), 수신시각: "어제 저녁" }); bad({ ...goodBody(), 수신시각: "2026-02-30 20:12" }); bad({ ...goodBody(), 수신시각: "2026-12-19 25:00" });
  bad({ ...goodBody(), 납품일기본: "내일" }); bad({ ...goodBody(), 납품일기본: "2026-13-01" });
});

test("프롬프트는 서버가 core.js 로 만든다: 그 유통사의 품목 사전·직전 주문 + 주문 원문", async () => {
  const db = fakeDb(), model = fakeModel();
  const out = await handleExtract({ body: goodBody(), userId: "user-a", db, callModel: model, env: {} });
  assert.deepEqual(out, { lines: ON.validateExtracted(goodReply).lines, usage: { used: 1, limit: 500 } });
  const req = model.requests[0];
  assert.equal(req.model, DEFAULT_MODEL);
  assert.equal(req.model, "claude-haiku-5-5");
  assert.equal(req.system, ON.SYSTEM_PROMPT);
  assert.deepEqual(req.schema, ON.ORDER_SCHEMA);
  const order = parseRequest(goodBody());
  // 3단계: 내용은 화면이 키로 직접 부를 때의 프롬프트(llmPrompt)와 같고, 프롬프트 캐싱이 되게 순서만 바꾼다
  //   시스템 규칙 → 품목 마스터(req.cached — 여기까지 캐시) → 거래처·시각·기본 납품일·직전 주문·메시지(req.user)
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const parts = ON.llmPromptParts(order, Store.history(ws), catalog);
  assert.equal(req.kind, "single");
  assert.equal(req.cached, `[품목 마스터(참고용)]\n${parts.catalog}`);
  assert.equal(req.user, `${parts.head}\n\n[직전 주문]\n${parts.history}\n\n[메시지]\n${parts.message}`);
  assert.equal(ON.llmPrompt(order, Store.history(ws), catalog), `${parts.head}\n\n[직전 주문]\n${parts.history}\n\n${req.cached}\n\n[메시지]\n${parts.message}`, "같은 조각으로 만든 화면 쪽 프롬프트");
  assert.ok(req.user.includes("어제 거 그대로") && req.cached.includes("- 대파 |") && !req.user.includes("[품목 마스터"));
  assert.ok(!req.user.includes("[직전 주문]\n없음"), "DB 에 있는 그 거래처의 직전 주문이 들어간다");
  assert.ok(!req.cached.includes("온달고깃집") && !req.cached.includes("어제 거"), "캐시되는 앞부분에는 주문마다 달라지는 글이 없다");
  assert.deepEqual(db.calls, [{ userId: "user-a", limit: 500, model: "claude-haiku-5-5" }]);
  assert.deepEqual(db.finished.map((f) => f.slice(0, 5)), [[1, true, 4321, 87, null]], "호출 기록: 성공 여부와 토큰 수");
  const meta = db.finished[0][5];
  assert.deepEqual([meta.mode, meta.turns, meta.tool_calls, meta.tools], ["single", 1, 0, {}], "호출 기록: 방식·왕복 수·도구 호출 수");
  assert.ok(!JSON.stringify(db.finished).includes("어제 거 그대로"), "호출 기록에 주문 원문이 없다");
  // 모델·상한은 서버 환경변수로만 바뀐다
  const db2 = fakeDb(), model2 = fakeModel();
  await handleExtract({ body: goodBody(), userId: "user-a", db: db2, callModel: model2, env: { ORDERNOTE_MODEL: "claude-sonnet-5-5", ORDERNOTE_DAILY_LIMIT: "30" } });
  assert.deepEqual([model2.requests[0].model, db2.calls[0].limit], ["claude-sonnet-5-5", 30]);
  assert.deepEqual([dailyLimit({}), dailyLimit({ ORDERNOTE_DAILY_LIMIT: "abc" }), dailyLimit({ ORDERNOTE_DAILY_LIMIT: "0" })], [500, 500, 0]);
  // DB 에 이상한 값이 들어 있어도 migrate 를 거쳐 프롬프트가 만들어진다
  const p = buildPrompt(order, { items: [{ 품목명: "대파", 단위: "단" }, "쓰레기", { 품목명: "" }], clients: "x", evil: 1 }, null);
  assert.ok(p.cached.includes("- 대파 |") && !p.cached.includes("쓰레기") && !p.user.includes("쓰레기"));
});

test("거절되는 요청은 모델을 부르지 않고 호출 수도 세지 않는다", async () => {
  const db = fakeDb(), model = fakeModel();
  await rejects(handleExtract({ body: { ...goodBody(), prompt: "x" }, userId: "user-a", db, callModel: model }), 400, "invalid_input");
  await rejects(handleExtract({ body: goodBody(), userId: null, db, callModel: model }), 401, "unauthorized");
  assert.deepEqual([db.calls.length, model.requests.length], [0, 0]);
  const outsider = fakeDb({ member: false });
  await rejects(handleExtract({ body: goodBody(), userId: "nobody", db: outsider, callModel: model }), 403, "no_org");
  assert.equal(model.requests.length, 0);
});

test("모델 응답 검증: 형식이 틀리거나 거절·오류면 502, 기록에는 실패로 남고, 응답에 내부 정보가 없다", async () => {
  const cases = [
    [fakeModel("JSON 이 아님"), "invalid_output"],
    [fakeModel({ lines: [{ 품목명_원문: "대파", 확신도: 7 }] }), "invalid_output"],
    [fakeModel({ nothing: true }), "invalid_output"],
    [fakeModel(goodReply, { stopReason: "refusal" }), "refused"],
    [fakeModel(goodReply, { stopReason: "max_tokens" }), "upstream_error"],
    [fakeModel(goodReply, { throw: new Error("401 invalid x-api-key sk-ant-SECRET-KEY at https://api.anthropic.com") }), "upstream_error"],
    [fakeModel(goodReply, { throw: new HttpError(503, "not_configured") }), "not_configured"],
  ];
  for (const [model, code] of cases) {
    const db = fakeDb();
    let err;
    try { await handleExtract({ body: goodBody(), userId: "user-a", db, callModel: model }); } catch (e) { err = e; }
    assert.ok(err instanceof HttpError, code);
    assert.equal(err.code, code);
    assert.equal(db.finished.length, 1);
    assert.deepEqual([db.finished[0][1], db.finished[0][4]], [false, code], "실패로 기록");
    const res = errorBody(err);
    assert.deepEqual(res.body, { error: code });
    assert.ok(!JSON.stringify(res).includes("sk-ant") && !JSON.stringify(res).includes("anthropic.com"));
  }
  // 값이 이상한 줄은 버리지 않고 '확인 필요'가 되도록 고쳐서 돌려준다(validateExtracted 의 규칙 그대로)
  const out = await handleExtract({ body: goodBody(), userId: "user-a", db: fakeDb(), callModel: fakeModel({ lines: [{ 품목명_원문: "대파", 수량: -5, 단위: "단", 확신도: 0.9 }] }) });
  assert.deepEqual([out.lines[0].수량, out.lines[0].확신도], [null, 0.3]);
  assert.deepEqual(errorBody(new Error("예상 못 한 오류: 내부 경로 /var/secret")), { status: 500, body: { error: "server_error" } });
});

test("납품일 범위는 서버 시계가 아니라 그 주문의 날짜(기본 납품일, 없으면 수신일) 기준으로 본다", async () => {
  // 두 달도 더 지난 주문을 지금 읽어도 그 주문의 납품일은 그대로 나온다
  const old = { 거래처: "온달고깃집", 수신시각: "2025-03-10 20:12", 본문: "대파 2단, 모레 양파 1망" };
  const reply = (...days) => ({ lines: days.map((d) => ({ 품목명_원문: "대파", 규격: null, 수량: 2, 단위: "단", 납품일: d, 메모: null, 확신도: 0.95 })) });
  const days = async (body, ...ds) => (await handleExtract({ body, userId: "user-a", db: fakeDb(), callModel: fakeModel(reply(...ds)) })).lines.map((l) => l.납품일);
  assert.deepEqual(await days(old, "2025-03-11", "2025-03-12", tomorrow, "2025-05-10"), ["2025-03-11", "2025-03-12", null, null], "수신일에서 두 달 넘게 떨어진 날짜만 지운다");
  assert.deepEqual(await days({ ...old, 납품일기본: "2025-06-02" }, "2025-06-02", "2025-06-03", "2025-03-11"), ["2025-06-02", "2025-06-03", null], "기본 납품일이 있으면 그 날짜가 기준");
  // 화면 쪽 추출기(createServerExtractor)도 같은 기준으로 한 번 더 검증한다
  const api = { extract: async () => ({ ...reply("2025-03-12", tomorrow), usage: { used: 1, limit: 500 } }) };
  const ext = await Cloud.createServerExtractor(api, ON).extract(ON.parseOrders("[온달고깃집] [2025-03-10 20:12]\n대파 2단\n---\n")[0]);
  assert.deepEqual(ext.lines.map((l) => l.납품일), ["2025-03-12", null]);
});

test("하루 상한: 넘으면 429(daily_limit) — 모델을 부르지 않는다", async () => {
  const db = fakeDb(), model = fakeModel();
  const env = { ORDERNOTE_DAILY_LIMIT: "2" };
  await handleExtract({ body: goodBody(), userId: "user-a", db, callModel: model, env });
  await handleExtract({ body: goodBody(), userId: "user-a", db, callModel: model, env });
  let err;
  try { await handleExtract({ body: goodBody(), userId: "user-a", db, callModel: model, env }); } catch (e) { err = e; }
  assert.deepEqual(errorBody(err), { status: 429, body: { error: "daily_limit", used: 2, limit: 2 } });
  assert.equal(model.requests.length, 2);
});

test("화면 쪽: 상한을 넘으면 오류로 멈추지 않고 남은 주문은 기본(규칙) 방식으로 처리된다", async () => {
  // 서버 함수(알맹이)를 그대로 부르는 가짜 api.extract. 상한은 3건.
  const db = fakeDb(), model = fakeModel((req) => req, {});
  const callModel = async (req) => { model.requests.push(req); const body = /\[메시지\]\n([\s\S]*)$/.exec(req.user)[1]; return { text: JSON.stringify({ lines: [{ 품목명_원문: "대파", 수량: 2, 단위: "단", 확신도: 0.95, 메모: `AI:${body.slice(0, 6)}` }] }), stopReason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }; };
  const sent = [];
  const api = {
    async extract(payload) {
      sent.push(payload);
      try { return await handleExtract({ body: JSON.parse(JSON.stringify(payload)), userId: "user-a", db, callModel, env: { ORDERNOTE_DAILY_LIMIT: "3" } }); }
      catch (e) { const { status, body } = errorBody(e); throw new Cloud.CloudError(body.error, body.error, { status, used: body.used, limit: body.limit }); }
    },
  };
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const rule = new ON.RuleExtractor(catalog, Store.history(ws));
  const server = Cloud.createServerExtractor(api, ON, { concurrency: 1 });
  // app.js 의 FallbackExtractor 와 같은 규칙: 다시 해 볼 만한 오류는 한 번 더, 그 밖에는 기본 방식으로 넘기고 캐시하지 않는다
  const retried = new Set();
  const fallback = { name: server.name, cacheKey: server.name, fallbacks: 0, get stopped() { return server.stopped; },
    async extract(order) {
      try { return await server.extract(order); }
      catch (e) { if (e.retry !== false && !retried.has(order)) { retried.add(order); throw e; } fallback.fallbacks++; const ext = await rule.extract(order); ext.fallback = true; return ext; }
    } };
  const text = Array.from({ length: 6 }, (_, i) => `[거래처${i + 1}] [${ymd(now)} 20:${10 + i}]\n대파 ${i + 1}단\n---`).join("\n");
  const orders = ON.parseOrders(text).map((o) => ({ ...o, 납품일기본: tomorrow }));
  const cache = {};
  const res = await ON.runOrders({ orders, catalog, history: Store.history(ws), extractor: fallback, concurrency: 1, cache });
  assert.equal(res.resolved.length, 6, "6건 모두 처리된다(멈추지 않는다)");
  assert.equal(res.resolved.filter((r) => r.사유.startsWith("구조화 실패")).length, 0, "오류로 남는 주문이 없다");
  assert.deepEqual(res.resolved.map((r) => [r.status, r.수량]), [["정상", 2], ["정상", 2], ["정상", 2], ["정상", 4], ["정상", 5], ["정상", 6]], "앞 3건은 AI, 뒤 3건은 기본 방식(주문 글 그대로)");
  assert.equal(fallback.fallbacks, 3);
  assert.match(server.stopped, /오늘 AI 호출 상한\(3건\)을 다 썼습니다/);
  assert.deepEqual(server.usage, { used: 3, limit: 3 });
  assert.equal(sent.length, 4, "상한에 걸린 뒤에는 서버를 더 부르지 않는다(3건 성공 + 거절 1번)");
  assert.equal(model.requests.length, 3);
  assert.equal(Object.keys(cache).length, 3, "기본 방식으로 넘긴 결과는 캐시하지 않는다 — 내일 다시 AI 로 읽을 수 있다");
  // 브라우저가 보낸 것은 주문 원문·거래처·날짜뿐이다
  assert.deepEqual(Object.keys(sent[0]).sort(), ["거래처", "납품일기본", "본문", "수신시각"].sort());
  assert.ok(!JSON.stringify(sent).includes(ON.SYSTEM_PROMPT.slice(0, 20)), "프롬프트는 보내지 않는다");
});
