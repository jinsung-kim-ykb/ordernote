// 이카운트 서버 함수의 알맹이(ecount-core.mjs) 중 DB 없이 볼 수 있는 것: node --test tests/ecount-core.test.mjs
//  - 인증키 암호화: 다른 유통사·다른 쓰임새·다른 비밀값으로는 풀리지 않는다
//  - 요청 검증: 모양·길이·건수. 이카운트 코드·단가 같은 다른 키는 받지 않는다
//  - 계획: 이미 보낸 줄은 빼고 늘어난 줄만, 보낸 뒤 바뀐 전표는 보내지 않음, "다시 보내기"를 고른 것만 전부 다시
//  - 이카운트의 답을 전표별 결과로: 확실할 때만 '보냄'·'실패', 분명하지 않으면 '알 수 없음'
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { EcountError, config, decrypt, encrypt, handleEcount, parseConnect, parseSlips, plan, settle } from "../supabase/functions/_shared/ecount-core.mjs";

const require = createRequire(import.meta.url);
const Store = require("../web/store.js");
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");
const SECRET = "test-secret-not-real-0123456789abcdef";
const invalid = (fn, why) => assert.throws(fn, (e) => e instanceof EcountError && e.status === 400 && e.code === "invalid_input" && (!why || e.extra.why === why), why);

test("설정: 비밀값은 32자 이상이어야 쓴다. 호출 간격의 기본값은 알려진 제한 그대로", () => {
  assert.deepEqual(config({}), { secret: "", saveGapS: 10, loginGapS: 600, timeoutMs: 25000, testBase: null });
  assert.equal(config({ ORDERNOTE_ECOUNT_SECRET: "short" }).secret, "");
  assert.equal(config({ ORDERNOTE_ECOUNT_SECRET: SECRET }).secret, SECRET);
  assert.deepEqual([config({ ORDERNOTE_ECOUNT_SAVE_GAP_S: "0" }).saveGapS, config({ ORDERNOTE_ECOUNT_SAVE_GAP_S: "abc" }).saveGapS, config({ ORDERNOTE_ECOUNT_LOGIN_GAP_S: "30" }).loginGapS], [0, 10, 30]);
});

test("암호화: 같은 유통사·같은 쓰임새·같은 비밀값으로만 풀린다. 암호문에 원문이 보이지 않는다", async () => {
  const key = "fake-ecount-key-0000-not-real-ab12";
  const c1 = await encrypt(SECRET, "org-1", "key", key), c2 = await encrypt(SECRET, "org-1", "key", key);
  assert.match(c1, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  assert.notEqual(c1, c2, "같은 값도 매번 다른 암호문");
  assert.ok(!c1.includes(key) && !Buffer.from(c1.split(".")[2], "base64url").toString("latin1").includes(key));
  assert.equal(await decrypt(SECRET, "org-1", "key", c1), key);
  assert.equal(await decrypt(SECRET, "org-2", "key", c1), null, "다른 유통사의 행에 옮겨 붙여도 풀리지 않는다");
  assert.equal(await decrypt(SECRET, "org-1", "session", c1), null);
  assert.equal(await decrypt(`${SECRET}x`, "org-1", "key", c1), null);
  for (const badCipher of ["", null, "v1.abc", "v2.aaaa.bbbb", c1.slice(0, -3) + "AAA", "v1.!!!.???"]) assert.equal(await decrypt(SECRET, "org-1", "key", badCipher), null);
});

test("연결 저장 요청: 회사코드·사용자 ID·인증키·서버·품목코드 방식만 받는다. 고르지 않으면 테스트 서버", () => {
  assert.deepEqual(parseConnect({ action: "connect", com_code: " 600001 ", user_id: " USER ", api_key: " key-12345 " }), { comCode: "600001", userId: "USER", env: "test", mode: "erp", apiKey: "key-12345" });
  assert.deepEqual(parseConnect({ action: "connect", com_code: "600001", user_id: "U", env: "prod", item_code_mode: "item", api_key: "" }), { comCode: "600001", userId: "U", env: "prod", mode: "item", apiKey: null });
  const ok = { action: "connect", com_code: "600001", user_id: "U", api_key: "key-12345" };
  for (const extra of [{ org_id: "x" }, { zone: "CC" }, { session_id: "s" }, { url: "https://evil.example.com" }]) invalid(() => parseConnect({ ...ok, ...extra }), "keys");
  for (const [k, v] of [["com_code", ""], ["com_code", "60 01"], ["com_code", "x".repeat(21)], ["com_code", 600001], ["user_id", ""], ["user_id", "a\nb"], ["user_id", "x".repeat(61)],
    ["env", "live"], ["item_code_mode", "guess"], ["api_key", "short"], ["api_key", "has space 12345"], ["api_key", "x".repeat(201)], ["api_key", 12345678]]) invalid(() => parseConnect({ ...ok, [k]: v }), k);
  invalid(() => parseConnect(null)); invalid(() => parseConnect([]));
});

const goodSlip = () => ({ date: "2026-12-21", client: "가람식당", lines: [{ code: "V001", qty: 2, note: "대파 2단" }] });
test("미리보기·보내기 요청: 모양·길이·건수를 검증한다. 이카운트 코드·단가·창고 같은 키는 받지 않는다", () => {
  const p = parseSlips({ action: "send", slips: [goodSlip()], resend: ["2026-12-21|가람식당"] });
  assert.deepEqual(p.slips, [goodSlip()]);
  assert.deepEqual([...p.resend], ["2026-12-21|가람식당"]);
  assert.deepEqual(parseSlips({ slips: [{ ...goodSlip(), lines: [{ code: "V001", qty: 0.5 }] }] }).slips[0].lines, [{ code: "V001", qty: 0.5, note: "" }]);
  assert.equal(parseSlips({ slips: [{ ...goodSlip(), lines: [{ code: "V001", qty: 1, note: `a\u0000b${"가".repeat(300)}` }] }] }).slips[0].lines[0].note.length, 200, "적요는 제어 문자를 빼고 200자까지");
  const s = (over) => ({ slips: [{ ...goodSlip(), ...over }] });
  const l = (over) => s({ lines: [{ code: "V001", qty: 2, note: "", ...over }] });
  for (const b of [null, [], {}, { slips: [] }, { slips: "x" }, { slips: [goodSlip()], org_id: "x" }, { slips: [goodSlip()], session_id: "x" }, { slips: [goodSlip()], resend: "all" }, { slips: [goodSlip()], resend: [1] },
    s({ date: "2026-13-01" }), s({ date: "20261221" }), s({ date: null }), s({ client: "" }), s({ client: " 가람식당" }), s({ client: "가".repeat(61) }), s({ client: "가\n람" }), s({ lines: [] }), s({ lines: "x" }),
    s({ client_code: "C-0001" }), s({ warehouse: "100" }), l({ prod_cd: "E-V001" }), l({ price: 1000 }), l({ code: "" }), l({ code: "x".repeat(31) }), l({ code: 1 }),
    l({ qty: 0 }), l({ qty: -1 }), l({ qty: "2" }), l({ qty: NaN }), l({ qty: 1e7 }), l({ note: 5 }), l({ note: "x".repeat(1001) }),
    { slips: [goodSlip(), goodSlip()] }]) invalid(() => parseSlips(b));
  invalid(() => parseSlips({ slips: Array.from({ length: 1001 }, (_, i) => ({ ...goodSlip(), client: `거래처${i}` })) }), "slips");
  invalid(() => parseSlips({ slips: [{ ...goodSlip(), lines: Array.from({ length: 5001 }, () => ({ code: "V001", qty: 1 })) }] }));
});

// 유통사의 작업공간: 샘플 사전 + 거래처코드 둘 + 이카운트 품목코드 둘 + 출하창고
function workspace() {
  const ws = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
  ws.settings.warehouse = "100";
  ws.clients["가람식당"].ERP코드 = "C-0001";
  ws.clients["모퉁이국밥"].ERP코드 = "00123";
  ws.items.find((i) => i.품목코드 === "V001").ERP코드 = "E-V001";
  ws.items.find((i) => i.품목코드 === "V003").ERP코드 = "E-V003";
  return ws;
}
const line = (code, qty) => ({ code, qty, note: "" });
const prior = (client, lines, extra = {}) => ({ id: 1, date: "2026-12-21", client, status: "sent", lines: lines.map(([code, qty]) => ({ code, qty: String(qty) })), slip_no: "20261221-1", at: "2026-12-20T12:00:00Z", by: "김대표", ...extra });
const planOf = (slips, priors = [], resend = [], extra = {}) => plan({ ws: workspace(), mode: "erp", priors, slips, resend: new Set(resend), today: "2026-12-20", ...extra });
const brief = (p) => p.map((x) => [x.client, x.status, x.reason, x.send.map((l) => `${l.code} ${l.qty}`).join(",")]);

test("계획: 사전에 없는 거래처·품목, 이카운트 코드가 없는 것, 너무 먼 날짜는 받지 않는다(추측으로 채우지 않는다)", () => {
  const slip = (client, lines, date = "2026-12-21") => ({ date, client, lines });
  assert.deepEqual(brief(planOf([
    slip("가람식당", [line("V001", 2), line("V003", 1)]), slip("솔밭분식", [line("V001", 1)]), slip("없는거래처", [line("V001", 1)]), slip("__proto__", [line("V001", 1)]),
    slip("모퉁이국밥", [line("V001", 1), line("X999", 1)]), slip("모퉁이국밥", [line("V007", 1)], "2026-12-22"), slip("가람식당", [line("V001", 1)], "2027-06-01"),
    slip("가람식당", Array.from({ length: 301 }, () => line("V001", 1)), "2026-12-23"),
  ])), [
    ["가람식당", "new", "", "V001 2,V003 1"], ["솔밭분식", "rejected", "client_code", ""], ["없는거래처", "rejected", "unknown_client", ""], ["__proto__", "rejected", "unknown_client", ""],
    ["모퉁이국밥", "rejected", "unknown_item", ""], ["모퉁이국밥", "rejected", "item_code", ""], ["가람식당", "rejected", "date_range", ""], ["가람식당", "rejected", "too_many_lines", ""],
  ]);
  // 품목코드 방식이 item 이면 이카운트 코드 칸이 빈 품목은 품목코드로 보낸다
  assert.deepEqual(brief(planOf([slip("모퉁이국밥", [line("V007", 1)])], [], [], { mode: "item" })), [["모퉁이국밥", "new", "", "V007 1"]]);
  // 출하창고 코드가 없으면 아무것도 보내지 않는다
  const ws = workspace(); ws.settings.warehouse = "";
  assert.deepEqual(brief(planOf([slip("가람식당", [line("V001", 2)])], [], [], { ws })), [["가람식당", "rejected", "warehouse", ""]]);
  assert.equal(planOf([slip("가람식당", [line("V001", 2)])])[0].client_code, "C-0001", "거래처코드는 사전에서 찾는다");
});

test("계획: 이미 보낸 줄은 다시 보내지 않는다 — 같으면 건너뛰고, 늘어난 줄만 보내고, 보낸 뒤 바뀐 전표는 보내지 않는다", () => {
  const slip = (lines) => [{ date: "2026-12-21", client: "가람식당", lines }];
  // 같은 내용
  assert.deepEqual(brief(planOf(slip([line("V001", 2), line("V003", 1)]), [prior("가람식당", [["V003", 1], ["V001", 2]])])), [["가람식당", "sent", "", ""]]);
  // 줄이 늘었다(추가분, 이카운트 코드를 나중에 넣은 품목): 늘어난 줄만
  assert.deepEqual(brief(planOf(slip([line("V001", 2), line("V003", 1), line("V001", 2), line("V003", 5)]), [prior("가람식당", [["V001", 2]])])), [["가람식당", "added", "", "V003 1,V001 2,V003 5"]]);
  // 같은 줄이 두 번 있는 주문: 한 번만 보냈으면 한 번 더
  assert.deepEqual(brief(planOf(slip([line("V001", 2), line("V001", 2)]), [prior("가람식당", [["V001", 2]])])), [["가람식당", "added", "", "V001 2"]]);
  // 여러 번에 나눠 보낸 것은 합쳐서 본다. '보내는 중'·'알 수 없음'도 보낸 것으로 친다
  const p = planOf(slip([line("V001", 2), line("V003", 1), line("V001", 4)]), [prior("가람식당", [["V001", 2]]), prior("가람식당", [["V003", 1]], { id: 2, status: "unknown", slip_no: null }), prior("가람식당", [["V001", 4]], { id: 3, status: "sending", slip_no: null })]);
  assert.deepEqual(brief(p), [["가람식당", "sent", "", ""]]);
  assert.deepEqual([p[0].prior.count, p[0].prior.unknown, p[0].prior.sending, p[0].prior.slip_nos, p[0].prior.unknown_ids], [3, 1, 1, ["20261221-1"], [2]]);
  // 보낸 줄이 지금 내용에 없다(수량을 고쳤다 · 줄을 뺐다): 보내지 않는다
  const c = planOf(slip([line("V001", 3), line("V003", 1)]), [prior("가람식당", [["V001", 2], ["V003", 1]])]);
  assert.deepEqual([brief(c), c[0].missing], [[["가람식당", "changed", "changed_after_send", ""]], [{ code: "V001", qty: "2", count: 1 }]]);
  assert.equal(planOf(slip([line("V003", 1)]), [prior("가람식당", [["V001", 2], ["V003", 1]])])[0].status, "changed");
  // 수량의 표기가 달라도(2 와 2.0) 같은 줄이다
  assert.equal(planOf(slip([line("V001", 2.0)]), [prior("가람식당", [["V001", "2"]])])[0].status, "sent");
  // 다른 거래처·다른 날짜의 기록은 상관없다
  assert.equal(planOf(slip([line("V001", 2)]), [prior("모퉁이국밥", [["V001", 2]]), prior("가람식당", [["V001", 2]], { date: "2026-12-22" })])[0].status, "new");
  // "다시 보내기"를 고른 전표만 전부 다시
  assert.deepEqual(brief(planOf(slip([line("V001", 2)]), [prior("가람식당", [["V001", 2]])], ["2026-12-21|가람식당"])), [["가람식당", "forced", "", "V001 2"]]);
  assert.deepEqual(brief(planOf(slip([line("V001", 2)]), [prior("가람식당", [["V001", 2]])], ["2026-12-21|모퉁이국밥"])), [["가람식당", "sent", "", ""]]);
});

test("이카운트의 답 → 전표별 결과: 확실할 때만 '보냄'·'실패'. 분명하지 않으면 '알 수 없음'(다시 보내지 않는다)", () => {
  const slips = [{ rows: 2 }, { rows: 1 }, { rows: 1 }];
  const st = (r) => settle(slips, r).map((x) => `${x.status}${x.slip_no ? `:${x.slip_no}` : ""}${x.error ? `(${x.error})` : ""}`);
  const ok = (successCnt, failCnt, flags, slipNos) => ({ kind: "ok", successCnt, failCnt, details: flags.map((f) => ({ ok: f, message: f ? "" : "코드 없음" })), slipNos });
  assert.deepEqual(st({ kind: "no_response" }), ["unknown(no_response)", "unknown(no_response)", "unknown(no_response)"]);
  assert.deepEqual(st({ kind: "unreadable" }), ["unknown(unreadable)", "unknown(unreadable)", "unknown(unreadable)"]);
  assert.deepEqual(st({ kind: "rate_limited", message: "" }), ["failed(rate_limited)", "failed(rate_limited)", "failed(rate_limited)"]);
  assert.deepEqual(st({ kind: "error", message: "오류" }), ["failed(rejected)", "failed(rejected)", "failed(rejected)"]);
  assert.deepEqual(st({ kind: "session", message: "" }), ["failed(session_expired)", "failed(session_expired)", "failed(session_expired)"]);
  // 전부 성공
  assert.deepEqual(st(ok(4, 0, [true, true, true, true], ["A-1", "A-2", "A-3"])), ["sent:A-1", "sent:A-2", "sent:A-3"]);
  assert.deepEqual(st(ok(3, 0, [], [])), ["sent", "sent", "sent"], "줄별 결과·전표번호가 없어도 성공 건수만 있고 실패가 없으면 성공");
  assert.match(settle(slips, ok(4, 0, [true, true, true, true], ["A-1"]))[0].detail, /전표번호\(묶음\): A-1/);
  assert.equal(settle(slips, ok(4, 0, [true, true, true, true], ["A-1"]))[0].slip_no, null, "전표번호의 수가 전표 수와 다르면 거래처에 짝짓지 않는다");
  // 전부 실패
  assert.deepEqual(st(ok(0, 4, [false, false, false, false], [])), ["failed(rejected)", "failed(rejected)", "failed(rejected)"]);
  assert.equal(settle(slips, ok(0, 4, [false, false, false, false], []))[1].detail, "코드 없음");
  // 일부만 성공: 줄과 짝을 지을 수 있고 전표번호의 수가 맞을 때만 나눠서 믿는다
  assert.deepEqual(st(ok(3, 1, [true, true, false, true], ["A-1", "A-2"])), ["sent:A-1", "failed(rejected)", "sent:A-2"]);
  assert.deepEqual(st(ok(3, 1, [true, true, false, true], [])), ["unknown(no_slip_no)", "failed(rejected)", "unknown(no_slip_no)"], "성공이라는데 전표번호가 없다 → 믿지 않는다");
  assert.deepEqual(st(ok(3, 1, [true, true, false, true], ["A-1"])), ["unknown(no_slip_no)", "failed(rejected)", "unknown(no_slip_no)"]);
  assert.deepEqual(st(ok(3, 1, [true, false, true, true], ["A-1", "A-2"])), ["unknown(partial)", "sent:A-1", "sent:A-2"], "한 전표 안에서 줄이 갈렸다 → 그 전표는 모른다");
  assert.deepEqual(st(ok(2, 1, [true, false], ["A-1"])), ["unknown(partial_unclear)", "unknown(partial_unclear)", "unknown(partial_unclear)"], "줄별 결과의 수가 보낸 줄 수와 다르다");
  assert.deepEqual(st(ok(0, 2, [], ["A-1"])), ["unknown(partial_unclear)", "unknown(partial_unclear)", "unknown(partial_unclear)"], "성공 0건인데 전표번호가 왔다 → 모른다");
});

test("입구: 로그인하지 않았거나 모양이 틀리면 DB·이카운트를 부르지 않고 거절한다. 예외가 나도 내용은 내보내지 않는다", async () => {
  const calls = [];
  const db = new Proxy({}, { get: (_, k) => async (...args) => { calls.push(k); throw Object.assign(new Error("비밀이 든 오류 fake-ecount-key-0000"), { code: "db_error" }); } });
  const fetchImpl = async () => { calls.push("fetch"); throw new Error("부르면 안 된다"); };
  const run = (body, userId = "u1") => handleEcount({ body, userId, db, fetchImpl, env: { ORDERNOTE_ECOUNT_SECRET: SECRET } });
  assert.deepEqual(await run({ action: "send", slips: [goodSlip()] }, null), { status: 401, body: { error: "unauthorized" } });
  for (const b of [null, [], "x", {}, { action: "delete" }, { action: "send" }, { action: "preview", slips: [] }, { action: "test", zone: "CC" }, { action: "connect" }])
    assert.deepEqual(await run(b), { status: 400, body: { error: "invalid_input" } }, JSON.stringify(b));
  assert.deepEqual(calls, []);
  const logs = [];
  const out = await handleEcount({ body: { action: "test" }, userId: "u1", db, fetchImpl, env: {}, log: (c) => logs.push(c) });
  assert.deepEqual([out, logs], [{ status: 500, body: { error: "server_error" } }, ["db_error"]]);
});
