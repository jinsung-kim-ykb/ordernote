// 이카운트로 보내기(4단계) 테스트: node --test tests/ecount-send-db.test.mjs
// 서버 함수의 알맹이(ecount-core.mjs) → 진짜 DB 함수(PostgreSQL + 진짜 마이그레이션) → 가짜 이카운트 서버(tests/lib/fake-ecount.mjs).
// 실제 Supabase·이카운트에는 접속하지 않는다. 가짜 이카운트 서버의 응답 모양은 가정이다(그 파일 머리말).
//  - 연결(대표만) · 연결 시험(로그인까지만, 전표를 만들지 않는다) · 로그인 결과를 다시 쓴다
//  - 미리보기와 보내기: 이카운트 코드가 없는 것은 보내지 않는다, 전송 성공, 일부 실패 → 실패한 것만 다시, 세션 만료 → 다시 로그인
//  - 같은 내용을 두 번 보내면 두 번째는 보내지 않는다(동시에 눌러도). 늘어난 줄만 보낸다. 보낸 뒤 바뀐 전표는 사람이 고를 때만
//  - 응답을 못 받으면 '보냈는지 알 수 없음' — 자동으로 다시 보내지 않는다(전표가 만들어졌든 아니든)
//  - 오류가 이어지면 멈추고, 호출 간격을 지킨다
//  - 인증키·SESSION_ID 가 응답·로그·DB(암호문 말고)에 나오지 않는다. 유통사 A 계정으로 유통사 B 의 연결을 쓸 수 없다
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createTestDb, ROOT } from "./lib/pg.mjs";
import { decrypt, ecountDb, handleEcount } from "../supabase/functions/_shared/ecount-core.mjs";
import { FAKE_ACCOUNT, startFakeEcount } from "./lib/fake-ecount.mjs";

const require = createRequire(import.meta.url);
const Store = require("../web/store.js");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const db = createTestDb();
const fake = await startFakeEcount();
test.after(async () => { await fake.stop(); db.drop(); });

const SECRET = "test-secret-not-real-0123456789abcdef";
const ENV = { ORDERNOTE_ECOUNT_SECRET: SECRET, ORDERNOTE_ECOUNT_TEST_BASE_URL: fake.url, ORDERNOTE_ECOUNT_SAVE_GAP_S: "0", ORDERNOTE_ECOUNT_LOGIN_GAP_S: "0", ORDERNOTE_ECOUNT_TIMEOUT_MS: "700" };
const logs = [], seen = [];          // seen: 화면으로 나간 모든 응답(나중에 인증 정보가 섞였는지 훑는다)
const edb = ecountDb(async (fn, args) => db.rpcService(fn, args));
async function call(userId, body, env = {}) {
  const out = await handleEcount({ body, userId, db: edb, fetchImpl: fetch, env: { ...ENV, ...env }, log: (c) => logs.push(c), sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 1500))) });
  seen.push(JSON.stringify(out));
  return out;
}
const count = (sql, vars) => Number(db.admin(`select count(*) from ${sql}`, vars));
const D1 = db.admin("select to_char(now() at time zone 'Asia/Seoul' + interval '1 day', 'YYYY-MM-DD')");      // 내일(납품일)
const dayAfter = (n) => db.admin(`select to_char(now() at time zone 'Asia/Seoul' + interval '${Number(n)} day', 'YYYY-MM-DD')`);
// 테스트끼리 "이미 보낸 것"이 섞이지 않게 테스트마다 다른 납품일을 쓴다
const [D2, D3, D4, D5, D6, D7, D8] = [2, 3, 4, 5, 6, 7, 8].map(dayAfter);
const d8 = (d) => d.replace(/-/g, "");

// 유통사 1: 대표 A + 직원 A2 / 유통사 2: 대표 B
const A = db.addUser("a@one.test"), A2 = db.addUser("a2@one.test"), B = db.addUser("b@two.test");
const org1 = db.rpc(A, "create_org", { p_name: "새벽들유통", p_display_name: "김대표" }).org.id;
const org2 = db.rpc(B, "create_org", { p_name: "한빛식자재", p_display_name: "박대표" }).org.id;
db.rpc(A2, "join_org", { p_code: db.rpc(A, "create_invite").code, p_display_name: "이담당" });

// 유통사 1의 작업공간: 샘플 사전. 거래처코드 셋(가짜 이카운트에 있는 코드), 온달고깃집은 코드 없음. 이카운트 품목코드는 대파·양파만.
let wsVersion = 0;
const ws1 = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
ws1.settings.sample = false;
ws1.settings.warehouse = "100";
Object.assign(ws1.clients["가람식당"], { ERP코드: "C-0001" });
Object.assign(ws1.clients["모퉁이국밥"], { ERP코드: "00123" });
Object.assign(ws1.clients["솔밭분식"], { ERP코드: "C-0003" });
ws1.items.find((i) => i.품목코드 === "V001").ERP코드 = "E-V001";
ws1.items.find((i) => i.품목코드 === "V003").ERP코드 = "E-V003";
const saveWs = () => { wsVersion = db.rpc(A, "save_workspace", { p_expected: wsVersion, p_data: Store.splitWorkspace(ws1).durable }).version; };
saveWs();
const ws2 = Store.blank();
Store.addItem(ws2, { 품목코드: "Z001", 품목명: "한빛전용품목", 규격: "1단", 단위: "단", ERP코드: "E-Z001" });
Store.ensureClient(ws2, "한빛단골"); ws2.clients["한빛단골"].ERP코드 = "C-0001"; ws2.settings.warehouse = "200"; ws2.settings.onboarded = true;
db.rpc(B, "save_workspace", { p_expected: 0, p_data: Store.splitWorkspace(ws2).durable });

const slip = (client, lines, date = D1) => ({ date, client, lines: lines.map(([code, qty, note = ""]) => ({ code, qty, note })) });
const brief = (out) => (out.body.results || out.body.slips).map((r) => [r.client, r.status, r.send_lines]);
const slipRows = () => JSON.parse(db.admin("select coalesce(json_agg(s order by s.id), '[]')::text from public.ecount_slips s where org_id = :'o'::uuid", { o: org1 }));
const connect = (user, over = {}) => call(user, { action: "connect", com_code: FAKE_ACCOUNT.comCode, user_id: FAKE_ACCOUNT.userId, api_key: FAKE_ACCOUNT.apiKey, ...over });

test("연결: 대표만 저장한다. 인증키는 암호문으로만 DB 에 가고, 어떤 응답에도 다시 나오지 않는다", async () => {
  assert.deepEqual(await connect(A2), { status: 403, body: { error: "owner_only" } });
  assert.deepEqual(await connect(db.addUser("nobody@none.test")), { status: 403, body: { error: "no_org" } });
  assert.deepEqual(await connect(A, {}).then(() => null).catch(() => null), null);
  db.rpc(A, "ecount_disconnect");
  assert.deepEqual(await call(A, { action: "connect", com_code: FAKE_ACCOUNT.comCode, user_id: FAKE_ACCOUNT.userId }), { status: 400, body: { error: "key_required" } });
  assert.deepEqual(await call(A, { action: "connect", com_code: FAKE_ACCOUNT.comCode, user_id: FAKE_ACCOUNT.userId, api_key: FAKE_ACCOUNT.apiKey }, { ORDERNOTE_ECOUNT_SECRET: "" }), { status: 503, body: { error: "not_configured" } });
  assert.equal(count("public.ecount_connections"), 0);
  const out = await connect(A);
  assert.equal(out.status, 200);
  assert.deepEqual([out.body.settings.connected, out.body.settings.env, out.body.settings.key_tail, out.body.settings.com_code], [true, "test", FAKE_ACCOUNT.apiKey.slice(-4), FAKE_ACCOUNT.comCode], "기본은 테스트 서버, 키는 끝 4자만");
  const secret = JSON.parse(db.admin("select row_to_json(s)::text from public.ecount_secrets s where org_id = :'o'::uuid", { o: org1 }));
  assert.match(secret.key_cipher, /^v1\./);
  assert.equal(await decrypt(SECRET, org1, "key", secret.key_cipher), FAKE_ACCOUNT.apiKey);
  assert.equal(await decrypt(SECRET, org2, "key", secret.key_cipher), null, "다른 유통사의 것으로는 풀리지 않는다");
  assert.deepEqual(fake.counts(), { zone: 0, login: 0, save: 0 }, "저장만으로는 이카운트를 부르지 않는다");
});

test("연결 시험: 로그인까지만 한다(전표를 만들지 않는다). 로그인 결과를 저장해 두고 다시 쓴다. 인증키가 틀리면 실패를 알려 준다", async () => {
  assert.deepEqual(await call(A2, { action: "test" }), { status: 403, body: { error: "owner_only" } });
  assert.deepEqual(await call(B, { action: "test" }), { status: 409, body: { error: "not_connected" } });
  const t1 = await call(A, { action: "test" });
  assert.deepEqual([t1.status, t1.body.ok, t1.body.reused, t1.body.settings.test_ok, t1.body.settings.has_session], [200, true, false, true, true]);
  assert.deepEqual(fake.counts(), { zone: 1, login: 1, save: 0 });
  assert.equal(fake.slips.length, 0);
  assert.deepEqual(fake.calls.map((c) => Object.keys(c.body).sort().join(",")), ["COM_CODE", "API_CERT_KEY,COM_CODE,LAN_TYPE,USER_ID,ZONE"]);
  // 다시 시험: 저장해 둔 로그인 결과를 다시 쓴다(이카운트를 또 부르지 않는다)
  const t2 = await call(A, { action: "test" });
  assert.deepEqual([t2.body.ok, t2.body.reused, fake.counts().login, fake.counts().zone], [true, true, 1, 1]);
  // 인증키를 틀리게 바꾼다 → 저장된 세션은 버려지고, 로그인 간격(10분) 안에는 이카운트를 부르지 않고 기다리라고 한다
  assert.equal((await connect(A, { api_key: "wrong-key-not-real-0000" })).body.settings.has_session, false);
  const wait = await call(A, { action: "test" }, { ORDERNOTE_ECOUNT_LOGIN_GAP_S: "600" });
  assert.deepEqual([wait.body.ok, wait.body.reason, wait.body.what, wait.body.wait_s > 500, fake.counts().login], [false, "wait", "login", true, 1]);
  // 간격이 지난 뒤: 로그인 실패
  const bad = await call(A, { action: "test" });
  assert.deepEqual([bad.body.ok, bad.body.reason, /인증키/.test(bad.body.message), bad.body.settings.test_ok, bad.body.settings.test_error, bad.body.settings.errors, fake.counts().login, fake.counts().zone],
    [false, "login_failed", true, false, "login_failed", 1, 2, 1], "Zone 은 다시 묻지 않는다");
  // 고친 뒤: 성공(이어진 오류는 0으로)
  await connect(A);
  const good = await call(A, { action: "test" });
  assert.deepEqual([good.body.ok, good.body.reused, good.body.settings.errors, good.body.settings.test_ok], [true, false, 0, true]);
  assert.equal(fake.slips.length, 0, "연결 시험은 전표를 만들지 않는다");
});

const day = () => [slip("가람식당", [["V001", 2, "대파 2단"], ["V003", 1, "양파 1망"]]), slip("모퉁이국밥", [["V001", 3, "대파 3단 / 직접 고름"]])];

test("확정하기 전에는 보낼 수 없다. 미리보기는 이카운트를 부르지 않고 무엇이 나가고 무엇이 빠지는지 알려 준다", async () => {
  assert.deepEqual(await call(A, { action: "preview", slips: day() }), { status: 409, body: { error: "not_confirmed" } });
  assert.deepEqual(await call(A, { action: "send", slips: day() }), { status: 409, body: { error: "not_confirmed" } });
  db.rpc(A, "touch_state", { p_client: "tab-a", p_claim: true });
  assert.equal(db.rpc(A, "save_session", { p_expected: 0, p_data: { ...Store.blank().session, confirmedAt: new Date().toISOString(), confirmedDate: D1 }, p_client: "tab-a" }).ok, true);
  const before = fake.counts();
  const p = await call(A2, { action: "preview", slips: [...day(), slip("온달고깃집", [["V001", 1]]), slip("가람식당", [["V007", 4]], D2), slip("없는식당", [["V001", 1]]), slip("솔밭분식", [["X999", 1]])] });
  assert.equal(p.status, 200);
  assert.deepEqual(p.body.slips.map((s) => [s.client, s.status, s.reason, s.send_lines]), [
    ["가람식당", "new", null, 2], ["모퉁이국밥", "new", null, 1], ["온달고깃집", "rejected", "client_code", 0], ["가람식당", "rejected", "item_code", 0],
    ["없는식당", "rejected", "unknown_client", 0], ["솔밭분식", "rejected", "unknown_item", 0]]);
  assert.deepEqual([p.body.env, p.body.totals], ["test", { send_slips: 2, send_lines: 3, sent: 0, changed: 0, rejected: 4 }]);
  assert.deepEqual(fake.counts(), before, "미리보기는 이카운트를 부르지 않는다");
  assert.equal(count("public.ecount_slips"), 0);
  assert.deepEqual(await call(B, { action: "preview", slips: day() }), { status: 409, body: { error: "not_connected" } });
});

test("보내기: 전표가 만들어지고, 전표번호·누가·언제가 남는다. 이카운트 코드는 서버가 사전에서 찾은 값이다", async () => {
  const out = await call(A2, { action: "send", slips: day() });
  assert.deepEqual([out.status, out.body.ok, out.body.env, out.body.sent, out.body.failed, out.body.unknown, out.body.halted], [200, true, "test", 2, 0, 0, false]);
  assert.deepEqual(out.body.results.map((r) => [r.client, r.status, r.slip_no, r.send_lines]), [["가람식당", "sent", `${d8(D1)}-1`, 2], ["모퉁이국밥", "sent", `${d8(D1)}-2`, 1]]);
  assert.deepEqual(fake.slips, [
    { no: `${d8(D1)}-1`, date: d8(D1), cust: "C-0001", wh: "100", lines: [{ prod: "E-V001", qty: "2", remarks: "대파 2단" }, { prod: "E-V003", qty: "1", remarks: "양파 1망" }] },
    { no: `${d8(D1)}-2`, date: d8(D1), cust: "00123", wh: "100", lines: [{ prod: "E-V001", qty: "3", remarks: "대파 3단 / 직접 고름" }] }]);
  const save = fake.calls.filter((c) => c.kind === "save").pop();
  assert.deepEqual(save.body.SaleList[0].BulkDatas, { IO_DATE: d8(D1), UPLOAD_SER_NO: "1", CUST: "C-0001", CUST_DES: "가람식당", WH_CD: "100", IO_TYPE: "11", PROD_CD: "E-V001", PROD_DES: "대파", SIZE_DES: "1단", QTY: "2", REMARKS: "대파 2단" });
  assert.deepEqual(save.body.SaleList.map((x) => x.BulkDatas.UPLOAD_SER_NO), ["1", "1", "2"], "전표마다 순번 하나");
  assert.deepEqual(slipRows().map((r) => [r.client_name, r.client_code, r.status, r.slip_no, r.kind, r.line_count, r.sent_by, r.sent_by_name, r.env]),
    [["가람식당", "C-0001", "sent", `${d8(D1)}-1`, "new", 2, A2, "이담당", "test"], ["모퉁이국밥", "00123", "sent", `${d8(D1)}-2`, "new", 1, A2, "이담당", "test"]]);
  const h = db.rpc(A, "ecount_history");
  assert.deepEqual(h.map((b) => [b.by, b.sent, b.lines, b.slips.map((s) => s.slip_no)]), [["이담당", 2, 3, [`${d8(D1)}-1`, `${d8(D1)}-2`]]]);
  assert.equal(fake.counts().login, 3, "보내기는 연결 시험 때의 로그인 결과를 다시 썼다");
});

test("같은 내용을 두 번 보내면 두 번째는 보내지 않는다 — 동시에 눌러도 전표는 한 번만 만들어진다", async () => {
  const saves = fake.counts().save;
  const again = await call(A, { action: "send", slips: day() });
  assert.deepEqual([again.body.ok, again.body.nothing, brief(again), fake.counts().save, fake.slips.length], [true, true, [["가람식당", "already_sent", 0], ["모퉁이국밥", "already_sent", 0]], saves, 2]);
  const pv = await call(A, { action: "preview", slips: day() });
  assert.deepEqual([brief(pv), pv.body.slips[0].prior.slip_nos, pv.body.slips[0].prior.by, pv.body.totals.sent], [[["가람식당", "sent", 0], ["모퉁이국밥", "sent", 0]], [`${d8(D1)}-1`], "이담당", 2]);
  // 새 거래처를 두 사람이 동시에 보낸다
  const both = await Promise.all([call(A, { action: "send", slips: [slip("솔밭분식", [["V001", 5]])] }), call(A2, { action: "send", slips: [slip("솔밭분식", [["V001", 5]])] })]);
  assert.deepEqual(fake.slips.filter((s) => s.cust === "C-0003").length, 1, "전표는 한 번만");
  assert.deepEqual(both.map((o) => o.body.sent).sort(), [0, 1]);
  const loser = both.find((o) => o.body.sent === 0);
  assert.ok(loser.body.reason === "busy" || loser.body.nothing === true, `늦은 쪽은 '다른 전송 중'이거나 '이미 보냄': ${JSON.stringify(loser.body).slice(0, 200)}`);
  assert.equal(slipRows().filter((r) => r.client_name === "솔밭분식").length, 1);
});

test("보낸 뒤 줄이 늘면 늘어난 줄만 보낸다. 보낸 줄이 바뀌었으면 보내지 않고, 사람이 '다시 보내기'를 고른 전표만 전부 다시 보낸다", async () => {
  // 추가분: 가람식당에 대파 2단이 한 번 더 들어왔다
  const more = [slip("가람식당", [["V001", 2, "대파 2단"], ["V003", 1, "양파 1망"], ["V001", 2, "대파 2단 추가"]])];
  assert.deepEqual(brief(await call(A, { action: "preview", slips: more })), [["가람식당", "added", 1]]);
  const add = await call(A, { action: "send", slips: more });
  assert.deepEqual([brief(add), add.body.sent], [[["가람식당", "sent", 1]], 1]);
  assert.deepEqual(fake.slips[fake.slips.length - 1].lines, [{ prod: "E-V001", qty: "2", remarks: "대파 2단 추가" }], "늘어난 줄만 새 전표로");
  assert.equal(slipRows().pop().kind, "added");
  assert.deepEqual(brief(await call(A, { action: "send", slips: more })), [["가람식당", "already_sent", 0]]);
  // 보낸 뒤 수량을 고쳤다: 보내지 않는다
  const n = fake.slips.length;
  const changed = [slip("모퉁이국밥", [["V001", 4, "대파 4단"]])];
  const c = await call(A, { action: "send", slips: changed });
  assert.deepEqual([brief(c), c.body.results[0].reason, c.body.results[0].missing, fake.slips.length], [[["모퉁이국밥", "changed", 0]], "changed_after_send", [{ code: "V001", qty: "3", count: 1 }], n]);
  // 사람이 "다시 보내기"를 골랐다: 그 전표만 전부 다시(새 전표가 하나 더 생긴다)
  const forced = await call(A, { action: "send", slips: [...changed, ...more], resend: [`${D1}|모퉁이국밥`] });
  assert.deepEqual(brief(forced), [["모퉁이국밥", "sent", 1], ["가람식당", "already_sent", 0]]);
  assert.deepEqual([fake.slips.length, fake.slips[n].cust, fake.slips[n].lines, slipRows().pop().kind], [n + 1, "00123", [{ prod: "E-V001", qty: "4", remarks: "대파 4단" }], "forced"]);
});

test("일부 실패: 거래처별로 성공/실패를 나눠 알려 주고, 다시 보내면 실패한 것만 나간다", async () => {
  ws1.clients["온달고깃집"].ERP코드 = "NOPE-1";                      // 오더노트에는 적었지만 이카운트에는 없는 거래처코드
  saveWs();
  fake.mode.save = "partial";
  const n = fake.slips.length;
  const req = [slip("가람식당", [["V003", 7]], D2), slip("온달고깃집", [["V001", 1], ["V003", 2]], D2)];
  const out = await call(A, { action: "send", slips: req });
  assert.deepEqual([out.body.ok, out.body.sent, out.body.failed, out.body.unknown], [true, 1, 1, 0]);
  assert.deepEqual(out.body.results.map((r) => [r.client, r.status, !!r.slip_no, r.error, /거래처코드\(NOPE-1\)/.test(r.detail)]), [["가람식당", "sent", true, null, false], ["온달고깃집", "failed", false, "rejected", true]]);
  assert.equal(fake.slips.length, n + 1);
  assert.equal(db.rpc(A, "ecount_settings").errors, 1, "일부라도 실패한 호출은 오류로 센다");
  // 이카운트에 거래처를 등록한 뒤 같은 것을 다시 보낸다: 실패했던 것만 나간다
  fake.state.customers.add("NOPE-1");
  const retry = await call(A, { action: "send", slips: req });
  assert.deepEqual(brief(retry), [["가람식당", "already_sent", 0], ["온달고깃집", "sent", 2]]);
  assert.deepEqual([fake.slips.length, fake.slips.filter((s) => s.cust === "C-0001" && s.date === d8(D2)).length, db.rpc(A, "ecount_settings").errors], [n + 2, 1, 0]);
  // 한 줄이라도 틀리면 전부 취소하는 서버라면: 전부 실패로 적는다(만들어진 전표가 없다)
  fake.mode.save = "all_or_nothing";
  fake.state.customers.delete("C-0003");
  const none = await call(A, { action: "send", slips: [slip("가람식당", [["V001", 9]], D3), slip("솔밭분식", [["V001", 9]], D3)] });
  assert.deepEqual([brief(none).map((r) => r[1]), fake.slips.length], [["failed", "failed"], n + 2]);
  fake.state.customers.add("C-0003");
  // 성공이라는데 전표번호가 오지 않으면 믿지 않는다 → 알 수 없음
  fake.mode.save = "no_slip_nos";
  fake.state.customers.delete("NOPE-1");
  const unsure = await call(A, { action: "send", slips: [slip("가람식당", [["V001", 9]], D4), slip("온달고깃집", [["V001", 9]], D4)] });
  assert.deepEqual(unsure.body.results.map((r) => [r.client, r.status, r.error]), [["가람식당", "unknown", "no_slip_no"], ["온달고깃집", "failed", "rejected"]]);
  fake.mode.save = "ok";
  fake.state.customers.add("NOPE-1");
  db.rpc(A, "ecount_resume");
});

test("세션 만료: 이카운트가 만료라고 거절하면 다시 로그인해서 한 번만 다시 보낸다. 전표는 한 번만 만들어진다", async () => {
  const before = fake.counts(), n = fake.slips.length;
  fake.expireSessions();
  await new Promise((r) => setTimeout(r, 1100));          // 바로 앞 테스트의 저장 호출에서 1초(이 테스트의 저장 간격)가 지나게
  const out = await call(A, { action: "send", slips: [slip("모퉁이국밥", [["V003", 6]], D5)] }, { ORDERNOTE_ECOUNT_SAVE_GAP_S: "1" });
  assert.deepEqual([out.body.ok, brief(out), fake.slips.length], [true, [["모퉁이국밥", "sent", 1]], n + 1]);
  assert.deepEqual([fake.counts().login - before.login, fake.counts().save - before.save, fake.counts().zone - before.zone], [1, 2, 0], "로그인 1번 · 저장 2번(거절된 것 + 다시 보낸 것)");
  const saves = fake.calls.filter((c) => c.kind === "save").slice(-2);
  assert.ok(saves[1].at - saves[0].at >= 900, `다시 보낼 때도 저장 호출 간격을 지킨다: ${saves[1].at - saves[0].at}ms`);
  assert.notEqual(saves[0].query.SESSION_ID, saves[1].query.SESSION_ID);
  // 로그인 간격 때문에 다시 로그인할 수 없으면: 실패로 적고(전표 없음) 기다리라고 알려 준다. 나중에 다시 보낼 수 있다
  fake.expireSessions();
  const stuck = await call(A, { action: "send", slips: [slip("모퉁이국밥", [["V003", 6], ["V001", 8]], D5)] }, { ORDERNOTE_ECOUNT_LOGIN_GAP_S: "600" });
  assert.deepEqual([stuck.body.ok, stuck.body.reason, stuck.body.what, stuck.body.results[0].status, stuck.body.results[0].error, fake.slips.length], [false, "wait", "login", "failed", "session_expired", n + 1]);
  const later = await call(A, { action: "send", slips: [slip("모퉁이국밥", [["V003", 6], ["V001", 8]], D5)] });
  assert.deepEqual([brief(later), fake.slips.length], [[["모퉁이국밥", "sent", 1]], n + 2]);
});

test("응답을 못 받으면 '보냈는지 알 수 없음' — 자동으로 다시 보내지 않는다. 사람이 확인한 뒤에만 정리된다", async () => {
  const n = fake.slips.length;
  // (1) 응답이 없고 전표도 만들어지지 않은 경우
  fake.mode.save = "hang";
  const s0 = fake.counts().save;
  const lost = await call(A, { action: "send", slips: [slip("솔밭분식", [["V003", 3]], D6)] });
  assert.deepEqual([lost.body.ok, lost.body.unknown, lost.body.results[0].status, lost.body.results[0].error, fake.counts().save - s0], [true, 1, "unknown", "no_response", 1], "한 번만 부르고 다시 부르지 않는다");
  fake.mode.save = "ok";
  const again = await call(A, { action: "send", slips: [slip("솔밭분식", [["V003", 3]], D6)] });
  assert.deepEqual([again.body.nothing, brief(again), fake.counts().save - s0, fake.slips.length], [true, [["솔밭분식", "already_sent", 0]], 1, n], "다시 눌러도 보내지 않는다");
  const pv = await call(A, { action: "preview", slips: [slip("솔밭분식", [["V003", 3]], D6)] });
  assert.deepEqual([pv.body.slips[0].status, pv.body.slips[0].prior.unknown, pv.body.settings.unknown], ["sent", 1, 2]);
  // 사람이 이카운트 화면에서 "전표 없음"을 확인 → 다시 보낼 수 있다
  db.rpc(A2, "ecount_resolve_unknown", { p_id: lost.body.results[0].id, p_exists: false });
  const resent = await call(A, { action: "send", slips: [slip("솔밭분식", [["V003", 3]], D6)] });
  assert.deepEqual([brief(resent), fake.slips.length], [[["솔밭분식", "sent", 1]], n + 1]);
  // (2) 전표는 만들어졌는데 응답만 오지 않은 경우 — 다시 보냈다면 전표가 두 개가 됐을 것이다
  fake.mode.save = "commit_then_drop";
  const dropped = await call(A, { action: "send", slips: [slip("솔밭분식", [["V003", 3], ["V001", 1]], D6)] });
  assert.deepEqual([dropped.body.results[0].status, dropped.body.results[0].error, fake.slips.length], ["unknown", "no_response", n + 2]);
  fake.mode.save = "ok";
  for (let i = 0; i < 2; i++) assert.equal((await call(A2, { action: "send", slips: [slip("솔밭분식", [["V003", 3], ["V001", 1]], D6)] })).body.nothing, true);
  assert.equal(fake.slips.length, n + 2, "전표는 그대로 하나");
  db.rpc(A, "ecount_resolve_unknown", { p_id: dropped.body.results[0].id, p_exists: true, p_slip_no: fake.slips[fake.slips.length - 1].no });
  assert.deepEqual(db.rpc(A, "ecount_history")[0].slips.map((s) => [s.status, s.slip_no, s.resolved_by]), [["sent", fake.slips[fake.slips.length - 1].no, "김대표"]]);
  // (3) 읽을 수 없는 응답도 '알 수 없음'
  fake.mode.save = "garbage";
  assert.deepEqual((await call(A, { action: "send", slips: [slip("솔밭분식", [["V001", 6]], D7)] })).body.results.map((r) => [r.status, r.error]), [["unknown", "unreadable"]]);
  fake.mode.save = "ok";
  db.rpc(A, "ecount_resume");
});

test("오류가 이어지면 멈추고 사람에게 알린다. 멈춘 동안에는 이카운트를 부르지 않는다. 호출 간격을 지킨다", async () => {
  db.rpc(A, "ecount_resume");
  fake.mode.save = "error";
  const s0 = fake.counts().save;
  const one = (i) => call(A, { action: "send", slips: [slip("가람식당", [["V001", 20 + i]], D8)] });
  const r1 = await one(1), r2 = await one(1), r3 = await one(1);
  assert.deepEqual([r1, r2, r3].map((r) => [r.body.results[0].status, r.body.results[0].error, r.body.halted]), [["failed", "rejected", false], ["failed", "rejected", false], ["failed", "rejected", true]]);
  assert.equal(r1.body.results[0].detail, "처리 중 오류가 발생했습니다.");
  fake.mode.save = "ok";
  const stopped = await one(1);
  assert.deepEqual([stopped.body.ok, stopped.body.reason, stopped.body.results[0].status, fake.counts().save - s0, stopped.body.settings.halted, stopped.body.settings.halt_reason], [false, "halted", "not_sent", 3, true, "rejected"]);
  assert.deepEqual([(await call(A, { action: "test" })).body.reason, fake.counts().save - s0], ["halted", 3]);
  assert.equal(db.rpc(A2, "ecount_resume").halted, false);     // 사람이 확인하고 다시 켠다
  assert.deepEqual(brief(await one(1)), [["가람식당", "sent", 1]]);
  // 저장 호출 간격: 방금 보냈으면 기다리라고 하고 이카운트를 부르지 않는다
  const soon = await call(A, { action: "send", slips: [slip("모퉁이국밥", [["V001", 31]], D8)] }, { ORDERNOTE_ECOUNT_SAVE_GAP_S: "10" });
  assert.deepEqual([soon.body.ok, soon.body.reason, soon.body.what, soon.body.wait_s >= 1 && soon.body.wait_s <= 10, soon.body.results[0].status, fake.counts().save - s0], [false, "wait", "save", true, "not_sent", 4]);
  assert.equal(slipRows().filter((r) => r.status === "sending").length, 0, "기다리라고 한 요청은 '보내는 중' 행을 남기지 않는다");
  // 한 시간 안의 오류가 너무 많으면 다시 켜도 부르지 않는다
  db.admin("insert into public.ecount_calls (org_id, env, kind, ok, error) select :'o'::uuid, 'test', 'save', false, 'rejected' from generate_series(1, 15)", { o: org1 });
  const capped = await call(A, { action: "send", slips: [slip("모퉁이국밥", [["V001", 31]], D8)] });
  assert.deepEqual([capped.body.ok, capped.body.reason, fake.counts().save - s0], [false, "too_many_errors", 4]);
  db.admin("delete from public.ecount_calls where org_id = :'o'::uuid and not ok", { o: org1 });
});

test("유통사 2 는 유통사 1 의 연결·사전·전송 기록을 쓸 수 없다", async () => {
  assert.equal((await call(B, { action: "connect", com_code: FAKE_ACCOUNT.comCode, user_id: FAKE_ACCOUNT.userId, api_key: FAKE_ACCOUNT.apiKey })).status, 200);
  db.rpc(B, "touch_state", { p_client: "tab-b", p_claim: true });
  db.rpc(B, "save_session", { p_expected: 0, p_data: { ...Store.blank().session, confirmedAt: new Date().toISOString(), confirmedDate: D1 }, p_client: "tab-b" });
  // 유통사 1 의 거래처·품목 이름을 넣어 보내도 유통사 2 의 사전에 없으면 받지 않는다
  const n = fake.slips.length;
  const out = await call(B, { action: "send", slips: [slip("가람식당", [["V001", 2]]), slip("한빛단골", [["V001", 2]]), slip("한빛단골", [["Z001", 2]], D2)] });
  assert.deepEqual(out.body.results.map((r) => [r.client, r.date, r.status, r.reason]), [["가람식당", D1, "rejected", "unknown_client"], ["한빛단골", D1, "rejected", "unknown_item"], ["한빛단골", D2, "sent", null]]);
  assert.deepEqual(fake.slips.slice(n), [{ no: fake.slips[n].no, date: d8(D2), cust: "C-0001", wh: "200", lines: [{ prod: "E-Z001", qty: "2", remarks: "" }] }], "유통사 2 의 창고·품목코드로 나갔다");
  // 유통사 1 이 이미 보낸 것과 같은 날짜·같은 거래처코드여도 유통사 2 의 기록과는 무관하다(유통사마다 따로 센다)
  assert.deepEqual(db.rpc(B, "ecount_history").map((b) => b.slips.map((s) => s.client)), [["한빛단골"]]);
  assert.ok(db.rpc(A, "ecount_history").every((b) => b.slips.every((s) => s.client !== "한빛단골")));
  // 유통사 1 의 암호문을 유통사 2 의 행에 옮겨 붙여도 풀리지 않는다 → 그 키로 이카운트를 부르지 못한다
  db.admin("update public.ecount_secrets set key_cipher = (select key_cipher from public.ecount_secrets where org_id = :'a'::uuid), session_cipher = null where org_id = :'b'::uuid", { a: org1, b: org2 });
  db.admin("update public.ecount_connections set session_at = null where org_id = :'b'::uuid", { b: org2 });
  const logins = fake.counts().login;
  const stolen = await call(B, { action: "send", slips: [slip("한빛단골", [["Z001", 5]], D3)] });
  assert.deepEqual([stolen.body.ok, stolen.body.reason, fake.counts().login, fake.slips.length], [false, "key_unreadable", logins, n + 1]);
});

test("인증키와 SESSION_ID 는 화면으로 나간 응답·로그·DB(암호문 말고) 어디에도 없다", () => {
  const sessions = [...new Set(fake.calls.filter((c) => c.kind === "save").map((c) => c.query.SESSION_ID))];
  assert.ok(sessions.length >= 3 && sessions.every((s) => /^FAKE-SESSION-/.test(s)));
  const secrets = [FAKE_ACCOUNT.apiKey, "wrong-key-not-real-0000", SECRET, ...sessions];
  const tables = ["ecount_connections", "ecount_secrets", "ecount_slips", "ecount_calls", "workspaces", "sessions"];
  const dump = tables.map((t) => db.admin(`select coalesce(json_agg(x), '[]')::text from public.${t} x`)).join("\n");
  const haystacks = { 응답: seen.join("\n"), 로그: logs.join("\n"), DB: dump, 설정: JSON.stringify([db.rpc(A, "ecount_settings"), db.rpc(A2, "ecount_settings"), db.rpc(A, "ecount_history")]) };
  assert.ok(seen.length > 40);
  for (const [where, text] of Object.entries(haystacks)) for (const s of secrets) assert.ok(!text.includes(s), `${where}에 인증 정보가 있다: ${s.slice(0, 12)}…`);
  assert.ok(!/FAKE-SESSION|SESSION_ID/.test(haystacks.응답 + haystacks.로그 + haystacks.DB), "응답·로그·DB 에 세션이나 그 필드 이름도 없다");
  assert.ok(!/key_cipher|session_cipher|v1\.[A-Za-z0-9_-]{16}/.test(haystacks.응답 + haystacks.설정), "암호문도 화면으로 나가지 않는다");
  assert.ok(logs.every((l) => /^[a-z_]{1,40}$/.test(l)), `로그에는 오류 이름만: ${logs.join(",")}`);
});
