// 확인서 알림톡 보내기(5단계) 테스트: node --test tests/notify-send-db.test.mjs
// 서버 함수의 알맹이(notify-core.mjs) → 진짜 DB 함수(PostgreSQL + 진짜 마이그레이션) → 가짜 발송 서버(tests/lib/fake-solapi.mjs).
// 실제 Supabase·솔라피에는 접속하지 않고, 어디로도 메시지를 보내지 않는다. 번호는 전부 한눈에 가짜인 값(010-0000-000N)이다.
// 가짜 발송 서버의 응답 모양은 가정이다(그 파일 머리말).
//  - 연결(대표만): 키는 암호문으로만 DB 에 가고 어떤 응답에도 다시 나오지 않는다
//  - 시험 발송(대표만, 하루 5번): 대표가 넣은 번호 한 곳으로, 서버가 정한 문구만
//  - 미리보기와 보내기: 확정한 뒤에만. 글과 번호는 DB 에 저장된 데이터에서 서버가 가져온다. 번호가 없는 거래처는 빠진다
//  - 브라우저가 보낸 임의 번호·임의 글로는 발송되지 않는다
//  - 같은 확인서를 두 번 보내면 두 번째는 보내지 않는다(동시에 눌러도). 확정 뒤 늘어난 줄은 추가분으로. 보낸 뒤 바뀐 것은 사람이 고를 때만
//  - 일부 실패 · 잔액 부족 · 인증 실패가 구분된다. 접수는 '접수됨'일 뿐 도착이 아니다
//  - 응답을 못 받으면 '보냈는지 알 수 없음' — 자동으로 다시 보내지 않는다
//  - 하루 상한, 긴 확인서 나눠 보내기, 오류가 이어지면 멈춤
//  - Secret·API Key 가 응답·로그·DB(암호문 말고)에 없고, 전화번호는 로그에 끝 4자리만. 유통사 A 계정으로 유통사 B 의 설정을 쓸 수 없다
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createTestDb, ROOT } from "./lib/pg.mjs";
import { decrypt, encrypt, handleNotify, notifyDb } from "../supabase/functions/_shared/notify-core.mjs";
import { FAKE_SOLAPI, startFakeSolapi } from "./lib/fake-solapi.mjs";

const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const Kakao = require("../web/kakao.js");
const Confirm = require("../web/confirm.js");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const db = createTestDb();
const fake = await startFakeSolapi();
test.after(async () => { await fake.stop(); db.drop(); });

const SECRET = "test-notify-secret-not-real-0123456789";
const ENV = { ORDERNOTE_NOTIFY_SECRET: SECRET, ORDERNOTE_NOTIFY_TEST_BASE_URL: fake.url, ORDERNOTE_NOTIFY_TIMEOUT_MS: "700" };
const logs = [], seen = [];          // seen: 화면으로 나간 모든 응답(나중에 키·번호가 섞였는지 훑는다)
const ndb = notifyDb(async (fn, args) => db.rpcService(fn, args));
async function call(userId, body, env = {}) {
  const out = await handleNotify({ body, userId, db: ndb, fetchImpl: fetch, env: { ...ENV, ...env }, log: (c) => logs.push(c) });
  seen.push(JSON.stringify(out));
  return out;
}
const count = (sql, vars) => Number(db.admin(`select count(*) from ${sql}`, vars));
const F = FAKE_SOLAPI;
const TPL = "#{거래처명}님, 주문 내용을 안내드립니다.\n\n#{주문내용}";
const P = { 가람식당: "01000000001", 모퉁이국밥: "01000000002", 솔밭분식: "01000000003", 해오름횟집: "01000000005", 달빛포차: "01000000006" };   // 온달고깃집은 번호 없음

// 유통사 1: 대표 A + 직원 A2 / 유통사 2: 대표 B
const A = db.addUser("a@one.test"), A2 = db.addUser("a2@one.test"), B = db.addUser("b@two.test");
const org1 = db.rpc(A, "create_org", { p_name: "새벽들유통", p_display_name: "김대표" }).org.id;
const org2 = db.rpc(B, "create_org", { p_name: "한빛식자재", p_display_name: "박대표" }).org.id;
db.rpc(A2, "join_org", { p_code: db.rpc(A, "create_invite").code, p_display_name: "이담당" });
db.rpc(A, "touch_state", { p_client: "tab-a", p_claim: true });
db.rpc(B, "touch_state", { p_client: "tab-b", p_claim: true });

/** 유통사 1의 작업공간과 오늘 작업을 화면이 하듯 만들어 DB 에 저장한다(확정까지). day 마다 납품일이 다르다 — 테스트끼리 "이미 보낸 것"이 섞이지 않게. */
const versions = { ws: 0, session: 0 };
let ws1 = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
ws1.settings.sample = false;
for (const [n, p] of Object.entries(P)) Store.ensureClient(ws1, n).휴대폰 = p;
const order = (client, date, hhmm, body) => `[${client}] [${date} ${hhmm}]\n${body}\n---\n`;
function save() {
  const parts = Store.splitWorkspace(ws1);
  versions.ws = db.rpc(A, "save_workspace", { p_expected: versions.ws, p_data: parts.durable }).version;
  const r = db.rpc(A, "save_session", { p_expected: versions.session, p_data: parts.session, p_client: "tab-a" });
  assert.equal(r.ok, true, JSON.stringify(r));
  versions.session = r.version;
}
/** 새 날: 받은 날 received 의 주문 글로 오늘 작업을 만들고(납품일 = 다음 날), confirm 이면 확정한다. 돌려주는 값: 납품일 */
async function day(received, text, { confirm = true } = {}) {
  const next = new Date(Date.parse(`${received}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);
  Store.newDay(ws1);
  Object.assign(ws1.session, { ordersText: text, deliveryDate: next, baseDate: received });
  if (confirm) await reconfirm();
  else save();
  return next;
}
async function reconfirm() {
  const res = await Confirm.resolveSession(ON, Kakao, Store, ws1);
  for (const o of res.orders) Store.ensureClient(ws1, o.거래처, o.발신자);
  Store.confirmDay(ws1, res);
  save();
  return res;
}
const copyText = async () => { const res = await Confirm.resolveSession(ON, Kakao, Store, ws1); ON.setDistributor(ws1.settings.유통사명, ws1.settings.confirmFooter); return Object.fromEntries(ON.confirmations(res.resolved).map((c) => [c.client, c.text])); };
const connect = (user, over = {}) => call(user, { action: "connect", api_key: F.apiKey, api_secret: F.apiSecret, pf_id: F.pfId, template_id: F.templateId, sender: "", template_text: TPL, variables: { 거래처명: "client", 주문내용: "body" }, ...over });
const preview = (user, date, extra = {}) => call(user, { action: "preview", date, ...extra });
/** 미리보기를 보고 → 보낼 수 있는 거래처를 그 표와 함께 보낸다(화면이 하는 일). */
async function sendAll(user, date, { clients = null, resend = [], env = {} } = {}) {
  const pv = await preview(user, date, { ...(clients ? { clients } : {}), resend });
  assert.equal(pv.status, 200, JSON.stringify(pv.body));
  const go = pv.body.clients.filter((c) => ["new", "added", "forced"].includes(c.status));
  if (!go.length) return { preview: pv, out: null };
  // 미리보기에 나온 거래처를 그대로 고르고, 보낼 수 있는 것의 표를 같이 보낸다(보낼 수 없는 것은 서버가 다시 가려낸다)
  const out = await call(user, { action: "send", date, clients: pv.body.clients.map((c) => c.client), resend, seen: Object.fromEntries(go.map((c) => [c.client, c.token])) }, env);
  return { preview: pv, out };
}
const brief = (out) => out.body.results.map((r) => [r.client, r.status, r.error ?? null]);
const rows = (org = org1) => JSON.parse(db.admin("select coalesce(json_agg(m order by m.id), '[]')::text from public.notify_messages m where org_id = :'o'::uuid", { o: org }));
const body = (client, rest) => `${client}님, 주문 내용을 안내드립니다.\n\n${rest}`;
const resume = () => db.rpc(A, "notify_resume");

test("연결: 대표만 저장한다. 키와 Secret 은 암호문으로만 DB 에 가고, 어떤 응답에도 다시 나오지 않는다", async () => {
  assert.deepEqual(await connect(A2), { status: 403, body: { error: "owner_only" } });
  assert.deepEqual(await connect(db.addUser("nobody@none.test")), { status: 403, body: { error: "no_org" } });
  assert.deepEqual(await connect(A, { api_key: "", api_secret: "" }), { status: 400, body: { error: "key_required" } });
  assert.deepEqual(await call(A, { action: "connect", api_key: F.apiKey, api_secret: F.apiSecret, pf_id: F.pfId, template_id: F.templateId, template_text: TPL, variables: { 거래처명: "client", 주문내용: "body" } }, { ORDERNOTE_NOTIFY_SECRET: "" }), { status: 503, body: { error: "not_configured" } });
  assert.deepEqual(await connect(A, { variables: { 거래처명: "client" } }), { status: 400, body: { error: "invalid_input", why: "variables" } });
  assert.equal(count("public.notify_connections"), 0);
  const out = await connect(A);
  assert.equal(out.status, 200);
  const s = out.body.settings;
  assert.deepEqual([s.connected, s.key_tail, s.pf_id, s.template_id, s.template_text, s.variables, s.daily_limit, s.sender_no], [true, F.apiKey.slice(-4), F.pfId, F.templateId, TPL, { 거래처명: "client", 주문내용: "body" }, 500, ""]);
  const secret = JSON.parse(db.admin("select row_to_json(s)::text from public.notify_secrets s where org_id = :'o'::uuid", { o: org1 }));
  assert.match(secret.secret_cipher, /^v1\./);
  assert.deepEqual([await decrypt(SECRET, org1, "key", secret.key_cipher), await decrypt(SECRET, org1, "secret", secret.secret_cipher)], [F.apiKey, F.apiSecret]);
  assert.equal(await decrypt(SECRET, org2, "secret", secret.secret_cipher), null, "다른 유통사의 것으로는 풀리지 않는다");
  assert.equal(fake.calls.length, 0, "저장만으로는 솔라피를 부르지 않는다");
  // 키를 다시 넣지 않고 하루 상한만 바꿀 수 있다
  assert.equal((await connect(A, { api_key: "", api_secret: "", daily_limit: 400 })).body.settings.daily_limit, 400);
  assert.equal(await decrypt(SECRET, org1, "secret", JSON.parse(db.admin("select row_to_json(s)::text from public.notify_secrets s where org_id = :'o'::uuid", { o: org1 })).secret_cipher), F.apiSecret);
  await connect(A, { api_key: "", api_secret: "" });
});

test("시험 발송: 대표만. 대표가 넣은 번호 한 곳으로, 서버가 정한 문구만 나간다. 접수는 '접수됨'이고, 틀린 Secret 은 인증 실패로 보인다", async () => {
  assert.deepEqual(await call(A2, { action: "test", to: "010-0000-0009" }), { status: 403, body: { error: "owner_only" } });
  assert.deepEqual(await call(B, { action: "test", to: "010-0000-0009" }), { status: 409, body: { error: "not_connected" } });
  for (const bad of [{ action: "test" }, { action: "test", to: "02-000-0000" }, { action: "test", to: "010-0000-0009", text: "아무 글" }, { action: "test", to: "010-0000-0009", variables: { 주문내용: "x" } }])
    assert.equal((await call(A, bad)).status, 400, JSON.stringify(bad));
  assert.equal(fake.sent.length, 0);
  const t = await call(A, { action: "test", to: "010-0000-0009" });
  assert.deepEqual([t.status, t.body.ok, t.body.status, t.body.to, t.body.settings.test_ok, t.body.settings.tests_today], [200, true, "accepted", "010-****-0009", true, 1]);
  assert.deepEqual(fake.sent, [{ to: "01000000009", from: null, pfId: F.pfId, templateId: F.templateId, disableSms: true,
    variables: { "#{거래처명}": "시험 발송", "#{주문내용}": "(시험 발송) 오더노트 알림톡 연결 시험입니다. 실제 주문 확인이 아닙니다." } }]);
  assert.equal(t.body.text, "시험 발송님, 주문 내용을 안내드립니다.\n\n(시험 발송) 오더노트 알림톡 연결 시험입니다. 실제 주문 확인이 아닙니다.");
  assert.deepEqual(rows().map((r) => [r.purpose, r.kind, r.status, r.phone_tail, r.client_name, r.sent_by_name]), [["test", "test", "accepted", "0009", "", "김대표"]]);
  // 발신번호를 넣어 두었으면 같이 보낸다
  await connect(A, { api_key: "", api_secret: "", sender: "02-0000-0000" });
  await call(A, { action: "test", to: "01000000009" });
  assert.equal(fake.sent[1].from, "0200000000");
  await connect(A, { api_key: "", api_secret: "" });
  // Secret 을 틀리게 넣었다: 인증 실패로 구분해 알려 준다(나가지 않는다)
  await connect(A, { api_secret: "wrong-secret-not-real-0000" });
  const bad = await call(A, { action: "test", to: "01000000009" });
  assert.deepEqual([bad.body.ok, bad.body.status, bad.body.error, /SignatureDoesNotMatch/.test(bad.body.detail), bad.body.settings.test_ok, bad.body.settings.test_error, fake.sent.length], [false, "failed", "auth", true, false, "auth", 2]);
  await connect(A);
  // 하루 5번까지(실패한 것도 센다): 3번 썼다 → 2번 더 되고 그 다음은 거절
  for (let i = 0; i < 2; i++) assert.equal((await call(A, { action: "test", to: "01000000009" })).body.ok, true);
  const over = await call(A, { action: "test", to: "01000000009" });
  assert.deepEqual([over.body.ok, over.body.reason, over.body.used, over.body.limit, fake.sent.length], [false, "test_limit", 5, 5, 4]);
  assert.equal(db.rpc(A, "notify_settings").used_today, 0, "시험 발송은 확인서의 하루 상한에 세지 않는다");
});

const D1_ORDERS = order("가람식당", "2026-12-21", "20:12", "대파 2단, 양파 1망") + order("모퉁이국밥", "2026-12-21", "20:25", "대파 3단\n그거 두 개") + order("솔밭분식", "2026-12-21", "20:30", "애호박 4개") + order("온달고깃집", "2026-12-21", "20:40", "대파 5단");
let D1;

test("확정하기 전에는 보낼 수 없다. 미리보기는 솔라피를 부르지 않고 거래처별 글·빠지는 거래처·예상 요금을 알려 준다", async () => {
  D1 = await day("2026-12-21", D1_ORDERS, { confirm: false });
  assert.deepEqual(await preview(A, D1), { status: 409, body: { error: "not_confirmed" } });
  assert.deepEqual(await call(A, { action: "send", date: D1, clients: ["가람식당"], seen: { 가람식당: "a".repeat(64) } }), { status: 409, body: { error: "not_confirmed" } });
  await reconfirm();
  assert.deepEqual(await preview(A, "2026-12-30"), { status: 409, body: { error: "date_mismatch" } }, "저장된 확정분의 납품일이 아니다");
  assert.deepEqual(await preview(B, D1), { status: 409, body: { error: "not_connected" } });
  const calls = fake.calls.length;
  const pv = await preview(A2, D1);
  assert.equal(pv.status, 200);
  assert.deepEqual(pv.body.clients.map((c) => [c.client, c.status, c.reason, c.phone, c.messages.length]), [
    ["가람식당", "new", null, "010-****-0001", 1], ["모퉁이국밥", "new", null, "010-****-0002", 1], ["솔밭분식", "new", null, "010-****-0003", 1], ["온달고깃집", "rejected", "no_phone", "", 0]]);
  const copy = await copyText();
  assert.equal(pv.body.clients[0].messages[0].text, body("가람식당", copy["가람식당"].split("\n").slice(1).join("\n")), "식당이 받을 글 = 템플릿 + 복사하는 확인서의 내용");
  assert.equal(pv.body.clients[0].messages[0].text, body("가람식당", "가람식당님, 12/22 납품 주문 확인드립니다. 대파 2단, 양파 1망\n변경은 이 채널로 회신 주세요."));
  for (const c of pv.body.clients) assert.equal(c.copy_hash, ON.hashText(copy[c.client]), c.client);
  assert.deepEqual(pv.body.totals, { send_clients: 3, send_messages: 3, cost_won: 39, sent: 0, changed: 0, no_phone: 1, rejected: 0, unconfirmed_lines: 0 });
  assert.deepEqual([pv.body.unit_price, pv.body.limit, pv.body.char_limit], [13, { used: 0, max: 500 }, 980]);
  assert.deepEqual([fake.calls.length, count("public.notify_messages where purpose = 'confirm'")], [calls, 0], "미리보기는 솔라피를 부르지 않고 아무것도 적지 않는다");
  assert.ok(!JSON.stringify(pv.body).includes("0100000000"), "미리보기에 번호 전체는 나가지 않는다");
});

test("보내기: 저장된 거래처의 번호로, 서버가 만든 글이 나간다. 솔라피가 접수하면 '접수됨'으로 적는다(도착이 아니다)", async () => {
  fake.reset();
  const { out } = await sendAll(A2, D1);
  assert.deepEqual([out.status, out.body.ok, out.body.accepted, out.body.failed, out.body.unknown, out.body.halted], [200, true, 3, 0, 0, false]);
  assert.deepEqual(brief(out), [["가람식당", "accepted", null], ["모퉁이국밥", "accepted", null], ["솔밭분식", "accepted", null], ["온달고깃집", "rejected", null]]);
  assert.ok(!/delivered|도착함|"sent"/.test(JSON.stringify(out.body.results)), "접수된 것을 도착이나 보냄으로 적지 않는다");
  const copy = await copyText();
  assert.deepEqual(fake.sent.map((m) => [m.to, m.pfId, m.templateId, m.disableSms, m.from, m.variables["#{거래처명}"], m.variables["#{주문내용}"]]), ["가람식당", "모퉁이국밥", "솔밭분식"].map((n) =>
    [P[n], F.pfId, F.templateId, true, null, n, copy[n].split("\n").slice(1).join("\n")]));
  assert.deepEqual(rows().filter((r) => r.purpose === "confirm").map((r) => [r.client_name, r.status, r.kind, r.phone_tail, r.delivery_date, r.sent_by_name, r.part_count]),
    [["가람식당", "accepted", "full", "0001", D1, "이담당", 1], ["모퉁이국밥", "accepted", "full", "0002", D1, "이담당", 1], ["솔밭분식", "accepted", "full", "0003", D1, "이담당", 1]]);
  const h = db.rpc(A, "notify_history")[0];
  assert.deepEqual([h.by, h.purpose, h.accepted, h.failed, h.messages.map((m) => m.client), h.messages[0].body], ["이담당", "confirm", 3, 0, ["가람식당", "모퉁이국밥", "솔밭분식"], body("가람식당", copy["가람식당"].split("\n").slice(1).join("\n"))]);
  assert.deepEqual([out.body.limit, db.rpc(A2, "notify_settings").used_today], [{ used: 3, max: 500 }, 3]);
});

test("같은 확인서를 두 번 보내면 두 번째는 보내지 않는다 — 동시에 눌러도 한 번만 나간다", async () => {
  const n = fake.sent.length;
  const pv = await preview(A, D1);
  assert.deepEqual(pv.body.clients.map((c) => [c.client, c.status]), [["가람식당", "sent"], ["모퉁이국밥", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "rejected"]]);
  assert.deepEqual([pv.body.clients[0].prior.by, pv.body.clients[0].prior.count, pv.body.totals.sent, pv.body.totals.send_messages], ["이담당", 1, 3, 0]);
  // 예전 미리보기의 표를 들고 다시 보내도 나가지 않는다(이미 보낸 것)
  const again = await call(A, { action: "send", date: D1, clients: ["가람식당", "모퉁이국밥"], seen: { 가람식당: "a".repeat(64), 모퉁이국밥: "b".repeat(64) } });
  assert.deepEqual([again.body.ok, again.body.nothing, brief(again).slice(0, 2), fake.sent.length], [true, true, [["가람식당", "already_sent", null], ["모퉁이국밥", "already_sent", null]], n]);
  // 번호를 넣은 새 거래처를 두 사람이 동시에 보낸다
  ws1.clients["온달고깃집"].휴대폰 = "01000000004"; save();
  const pv2 = await preview(A, D1, { clients: ["온달고깃집"] });
  const req = { action: "send", date: D1, clients: ["온달고깃집"], seen: { 온달고깃집: pv2.body.clients[0].token } };
  const both = await Promise.all([call(A, req), call(A2, req)]);
  assert.equal(fake.sent.filter((m) => m.to === "01000000004").length, 1, "알림톡은 한 번만");
  assert.deepEqual(both.map((o) => o.body.accepted).sort(), [0, 1]);
  const loser = both.find((o) => o.body.accepted === 0);
  assert.ok(loser.body.reason === "busy" || loser.body.nothing === true || loser.body.reason === "duplicate", `늦은 쪽은 '다른 발송 중'이거나 '이미 보냄': ${JSON.stringify(loser.body).slice(0, 200)}`);
  assert.equal(rows().filter((r) => r.client_name === "온달고깃집").length, 1);
  delete ws1.clients["온달고깃집"].휴대폰; save();
});

test("브라우저가 보낸 임의 번호·임의 글로는 발송되지 않는다", async () => {
  const D = await day("2026-12-22", order("가람식당", "2026-12-22", "20:00", "대파 7단") + order("모퉁이국밥", "2026-12-22", "20:05", "양파 2망"));
  fake.reset();
  const pv = await preview(A, D);
  const tok = Object.fromEntries(pv.body.clients.map((c) => [c.client, c.token]));
  const ok = { action: "send", date: D, clients: ["가람식당"], seen: { 가람식당: tok["가람식당"] } };
  // (1) 번호나 글을 실은 요청은 통째로 거절한다
  for (const extra of [{ to: "01099999999" }, { phones: { 가람식당: "01099999999" } }, { text: "공짜 쿠폰 받으세요" }, { messages: [{ to: "01099999999", text: "x" }] }, { variables: { "#{주문내용}": "공짜 쿠폰" } }, { template_id: "OTHER" }, { from: "01099999999" }]) {
    const out = await call(A, { ...ok, ...extra });
    assert.deepEqual([out.status, out.body.error], [400, "invalid_input"], JSON.stringify(extra));
  }
  // (2) 거래처 이름 자리에 번호나 글을 넣어도 그 날 확정분의 거래처가 아니면 보내지 않는다
  const odd = await call(A, { action: "send", date: D, clients: ["01099999999", "공짜 쿠폰 받으세요"], seen: { "01099999999": tok["가람식당"], "공짜 쿠폰 받으세요": tok["가람식당"] } });
  assert.deepEqual([odd.body.nothing, brief(odd)], [true, [["01099999999", "rejected", null], ["공짜 쿠폰 받으세요", "rejected", null]]]);
  // (3) 미리보기에서 본 것과 다른 표로는 나가지 않는다: 지어낸 표, 다른 거래처의 표
  const forged = await call(A, { action: "send", date: D, clients: ["가람식당", "모퉁이국밥"], seen: { 가람식당: "f".repeat(64), 모퉁이국밥: tok["가람식당"] } });
  assert.deepEqual([forged.body.nothing, brief(forged)], [true, [["가람식당", "preview_changed", null], ["모퉁이국밥", "preview_changed", null]]]);
  assert.deepEqual([fake.calls.length, fake.sent.length, count("public.notify_messages where delivery_date = :'d'", { d: D })], [0, 0, 0], "여기까지 솔라피를 한 번도 부르지 않았다");
  // (4) 미리보기 뒤에 거래처의 번호가 바뀌었다: 사람이 본 번호가 아니므로 나가지 않는다 → 다시 미리보기를 봐야 한다
  ws1.clients["가람식당"].휴대폰 = "01000000008"; save();
  assert.deepEqual(brief(await call(A, ok)), [["가람식당", "preview_changed", null]]);
  assert.equal(fake.sent.length, 0);
  ws1.clients["가람식당"].휴대폰 = P["가람식당"]; save();
  // (5) 미리보기 뒤에 주문 내용이 바뀌었다(다시 확정): 사람이 본 글이 아니므로 나가지 않는다
  ws1.session.ordersText += order("가람식당", "2026-12-22", "20:01", "두부 1판");
  await reconfirm();
  assert.deepEqual(brief(await call(A, ok))[0], ["가람식당", "preview_changed", null]);
  assert.equal(fake.sent.length, 0);
  // (6) 제대로 보내면: 번호는 DB 의 것, 글은 서버가 만든 것
  const { out } = await sendAll(A, D);
  assert.deepEqual(brief(out), [["가람식당", "accepted", null], ["모퉁이국밥", "accepted", null]]);
  assert.deepEqual(fake.sent.map((m) => [m.to, m.variables["#{주문내용}"]]), [[P["가람식당"], "가람식당님, 12/23 납품 주문 확인드립니다. 대파 7단, 두부 1판\n변경은 이 채널로 회신 주세요."], [P["모퉁이국밥"], "모퉁이국밥님, 12/23 납품 주문 확인드립니다. 양파 2망\n변경은 이 채널로 회신 주세요."]]);
});

test("확정 뒤 늘어난 줄은 '추가분' 확인서로 따로 보낸다. 보낸 뒤 바뀐 것은 보내지 않고, 사람이 '다시 보내기'를 고른 것만 전체를 다시 보낸다", async () => {
  const D = await day("2026-12-23", order("가람식당", "2026-12-23", "20:00", "대파 2단") + order("모퉁이국밥", "2026-12-23", "20:05", "대파 3단"));
  fake.reset();
  assert.deepEqual(brief((await sendAll(A, D)).out), [["가람식당", "accepted", null], ["모퉁이국밥", "accepted", null]]);
  // 가람식당이 더 시켰다. 확정하기 전에는 보내지 않는다(확정한 것만 보낸다)
  ws1.session.ordersText += order("가람식당", "2026-12-23", "22:10", "양파 2망");
  save();
  const waiting = await preview(A, D);
  assert.deepEqual([waiting.body.clients.map((c) => [c.client, c.status, c.unconfirmed]), waiting.body.totals.unconfirmed_lines], [[["가람식당", "sent", 1], ["모퉁이국밥", "sent", 0]], 1]);
  // 다시 확정 → 늘어난 줄만 추가분으로
  await reconfirm();
  const add = await sendAll(A, D);
  assert.deepEqual(add.preview.body.clients.map((c) => [c.client, c.status, c.kind]), [["가람식당", "added", "added"], ["모퉁이국밥", "sent", null]]);
  assert.deepEqual(brief(add.out), [["가람식당", "accepted", null], ["모퉁이국밥", "already_sent", null]]);
  assert.deepEqual(fake.sent.slice(2).map((m) => [m.to, m.variables["#{주문내용}"]]), [[P["가람식당"], `${Confirm.ADDED_NOTE}\n가람식당님, 12/24 납품 주문 확인드립니다. 양파 2망\n변경은 이 채널로 회신 주세요.`]]);
  assert.equal(rows().pop().kind, "added");
  assert.deepEqual((await preview(A, D)).body.clients.map((c) => c.status), ["sent", "sent"]);
  // 보낸 뒤 모퉁이국밥의 수량을 고쳤다: 보내지 않는다
  const res = await Confirm.resolveSession(ON, Kakao, Store, ws1);
  ws1.session.resolutions[res.resolved.find((r) => r.order.거래처 === "모퉁이국밥").key] = { code: "V001", qty: 4 };
  await reconfirm();
  const changed = await sendAll(A, D);
  assert.deepEqual([changed.preview.body.clients.map((c) => [c.client, c.status, c.missing ?? 0]), changed.out, fake.sent.length], [[["가람식당", "sent", 0], ["모퉁이국밥", "changed", 1]], null, 3]);
  // 사람이 "다시 보내기"를 골랐다: 그 거래처만 전체를 다시
  const forced = await sendAll(A, D, { resend: ["모퉁이국밥"] });
  assert.deepEqual(brief(forced.out), [["가람식당", "already_sent", null], ["모퉁이국밥", "accepted", null]]);
  assert.deepEqual([fake.sent.length, fake.sent[3].to, fake.sent[3].variables["#{주문내용}"], rows().pop().kind], [4, P["모퉁이국밥"], "모퉁이국밥님, 12/24 납품 주문 확인드립니다. 대파 4단\n변경은 이 채널로 회신 주세요.", "forced"]);
  assert.deepEqual((await preview(A, D)).body.clients.map((c) => c.status), ["sent", "sent"], "다시 보낸 뒤에는 그 내용이 기준이다");
  // 같은 글을 그대로 "다시 보내기": 사람이 고르면 나간다(한 번 더 나간다는 것을 화면이 알린다)
  const same = await sendAll(A, D, { clients: ["가람식당"], resend: ["가람식당"] });
  assert.deepEqual([brief(same.out), fake.sent.length], [[["가람식당", "accepted", null]], 5]);
});

let D4;
const D4_ORDERS = order("가람식당", "2026-12-24", "20:00", "대파 1단") + order("모퉁이국밥", "2026-12-24", "20:05", "대파 2단") + order("솔밭분식", "2026-12-24", "20:10", "대파 3단") + order("해오름횟집", "2026-12-24", "20:15", "대파 4단");

test("일부 실패: 거래처별로 접수/실패를 나눠 알려 주고, 다시 보내면 실패한 것만 나간다", async () => {
  D4 = await day("2026-12-24", D4_ORDERS);
  fake.reset();
  fake.mode.send = "partial";
  fake.badNumbers.add(P["모퉁이국밥"]);
  const { out } = await sendAll(A, D4);
  assert.deepEqual([out.body.ok, out.body.accepted, out.body.failed, out.body.unknown], [true, 3, 1, 0]);
  assert.deepEqual(brief(out), [["가람식당", "accepted", null], ["모퉁이국밥", "failed", "rejected"], ["솔밭분식", "accepted", null], ["해오름횟집", "accepted", null]]);
  const failed = out.body.results[1];
  assert.equal(failed.detail, "FAKE-3104 — 카카오톡으로 받을 수 없는 번호입니다(•••).", "솔라피가 준 사유 속의 번호도 가린다");
  assert.deepEqual(fake.sent.map((m) => m.to), [P["가람식당"], P["솔밭분식"], P["해오름횟집"]]);
  assert.equal(db.rpc(A, "notify_settings").errors, 0, "뒤의 것이 접수되면 이어진 오류는 0으로 돌아간다");
  // 다시 보내기: 실패한 것만 나간다
  fake.mode.send = "ok";
  const retry = await sendAll(A, D4);
  assert.deepEqual([retry.preview.body.clients.map((c) => c.status), brief(retry.out)], [["sent", "new", "sent", "sent"], [["가람식당", "already_sent", null], ["모퉁이국밥", "accepted", null], ["솔밭분식", "already_sent", null], ["해오름횟집", "already_sent", null]]]);
  assert.deepEqual(fake.sent.map((m) => m.to), [P["가람식당"], P["솔밭분식"], P["해오름횟집"], P["모퉁이국밥"]]);
});

test("잔액 부족 · 인증 실패 · 호출 제한: 사유가 구분되고, 첫 건에서 멈춘다(뒤의 것은 부르지 않는다). 고친 뒤 다시 보내면 나간다", async () => {
  const D = await day("2026-12-25", D4_ORDERS.replace(/2026-12-24/g, "2026-12-25"));
  fake.reset();
  fake.mode.send = "balance";
  const bal = await sendAll(A, D);
  assert.deepEqual([bal.out.body.ok, bal.out.body.reason, bal.out.body.accepted, bal.out.body.failed, bal.out.body.not_attempted, fake.calls.length, fake.sent.length], [false, "balance", 0, 1, 3, 1, 0]);
  assert.deepEqual(brief(bal.out), [["가람식당", "failed", "balance"], ["모퉁이국밥", "not_sent", "not_attempted"], ["솔밭분식", "not_sent", "not_attempted"], ["해오름횟집", "not_sent", "not_attempted"]]);
  assert.match(bal.out.body.results[0].detail, /NotEnoughBalance — 잔액이 부족합니다/);
  fake.mode.send = "auth";
  const auth = await sendAll(A, D);
  assert.deepEqual([auth.out.body.reason, brief(auth.out)[0], fake.calls.length, fake.sent.length], ["auth", ["가람식당", "failed", "auth"], 2, 0]);
  fake.mode.send = "rate_limit";
  const rate = await sendAll(A, D);
  assert.deepEqual([rate.out.body.reason, brief(rate.out)[0], rate.out.body.halted, fake.calls.length], ["rate_limited", ["가람식당", "failed", "rate_limited"], true, 3]);
  // 오류가 3번 이어졌다 → 멈춘다. 멈춘 동안에는 솔라피를 부르지 않는다
  fake.mode.send = "ok";
  const halted = await sendAll(A, D);
  assert.deepEqual([halted.out.body.ok, halted.out.body.reason, halted.out.body.halted, halted.out.body.settings.halt_reason, fake.calls.length, brief(halted.out)[0]], [false, "halted", true, "rate_limited", 3, ["가람식당", "not_sent", null]]);
  assert.deepEqual([(await call(A, { action: "test", to: "01000000009" })).body.reason, fake.calls.length], ["halted", 3]);
  assert.equal(db.rpc(A2, "notify_resume").halted, false);
  const good = await sendAll(A, D);
  assert.deepEqual([good.out.body.ok, good.out.body.accepted, fake.sent.length], [true, 4, 4]);
  assert.equal(rows().filter((r) => r.delivery_date === D && r.status === "sending").length, 0);
});

test("응답을 못 받으면 '보냈는지 알 수 없음' — 자동으로 다시 보내지 않는다. 사람이 확인한 뒤에만 정리된다", async () => {
  const D = await day("2026-12-26", D4_ORDERS.replace(/2026-12-24/g, "2026-12-26"));
  fake.reset(); resume();
  // (1) 응답이 없다(가짜 서버는 메시지를 받지 않았다)
  fake.mode.send = "hang";
  const lost = await sendAll(A, D);
  assert.deepEqual([lost.out.body.ok, lost.out.body.reason, lost.out.body.unknown, lost.out.body.not_attempted, fake.calls.length], [false, "no_response", 1, 3, 1], "한 번만 부르고, 뒤의 것은 부르지 않는다");
  assert.deepEqual(brief(lost.out), [["가람식당", "unknown", "no_response"], ["모퉁이국밥", "not_sent", "not_attempted"], ["솔밭분식", "not_sent", "not_attempted"], ["해오름횟집", "not_sent", "not_attempted"]]);
  fake.mode.send = "ok";
  const pv = await preview(A, D);
  assert.deepEqual([pv.body.clients.map((c) => c.status), pv.body.clients[0].prior.unknown, pv.body.settings.unknown], [["sent", "new", "new", "new"], 1, 1], "알 수 없는 것은 보낸 것으로 친다");
  const again = await sendAll(A, D);
  assert.deepEqual([brief(again.out), fake.sent.map((m) => m.to)], [[["가람식당", "already_sent", null], ["모퉁이국밥", "accepted", null], ["솔밭분식", "accepted", null], ["해오름횟집", "accepted", null]], [P["모퉁이국밥"], P["솔밭분식"], P["해오름횟집"]]], "다시 눌러도 알 수 없는 것은 나가지 않는다");
  // 사람이 "가지 않았다"를 확인 → 다시 보낼 수 있다
  db.rpc(A2, "notify_resolve_unknown", { p_id: lost.out.body.results[0].messages[0].id, p_went: false });
  assert.deepEqual([brief((await sendAll(A, D)).out)[0], fake.sent.filter((m) => m.to === P["가람식당"]).length], [["가람식당", "accepted", null], 1]);

  // (2) 메시지는 받았는데(실제라면 식당에 나갔다) 응답만 오지 않았다 — 다시 보냈다면 두 번 나갔을 것이다
  const E = await day("2026-12-27", order("가람식당", "2026-12-27", "20:00", "대파 6단") + order("모퉁이국밥", "2026-12-27", "20:05", "대파 6단"));
  fake.reset(); resume();
  fake.mode.send = "accept_then_drop";
  const dropped = await sendAll(A, E);
  assert.deepEqual([brief(dropped.out), dropped.out.body.reason, fake.sent.length], [[["가람식당", "unknown", "no_response"], ["모퉁이국밥", "not_sent", "not_attempted"]], "no_response", 1]);
  fake.mode.send = "ok";
  for (let i = 0; i < 2; i++) await sendAll(A2, E);
  assert.deepEqual(fake.sent.map((m) => m.to), [P["가람식당"], P["모퉁이국밥"]], "가람식당에는 한 번만 나갔다");
  db.rpc(A, "notify_resolve_unknown", { p_id: dropped.out.body.results[0].messages[0].id, p_went: true });
  assert.deepEqual(rows().filter((r) => r.delivery_date === E && r.client_name === "가람식당").map((r) => [r.status, r.resolved_by_name]), [["accepted", "김대표"]]);

  // (3) 읽을 수 없는 응답 · 가정과 모양이 다른 '성공' 응답 · 서버 오류도 '알 수 없음' — 접수로 단정하지 않고, 다시 보내지도 않는다
  for (const [i, mode] of ["garbage", "weird", "error"].entries()) {
    const G = await day(`2026-12-${28 + i}`, order("솔밭분식", `2026-12-${28 + i}`, "20:00", "대파 8단") + order("해오름횟집", `2026-12-${28 + i}`, "20:05", "대파 8단"));
    fake.reset(); resume();
    fake.mode.send = mode;
    const u = await sendAll(A, G);
    assert.deepEqual([brief(u.out), u.out.body.reason, fake.calls.length], [[["솔밭분식", "unknown", "unreadable"], ["해오름횟집", "not_sent", "not_attempted"]], "unreadable", 1], mode);
    fake.mode.send = "ok";
    assert.deepEqual((await preview(A, G)).body.clients.map((c) => c.status), ["sent", "new"], mode);
  }
  resume();
});

test("하루 상한을 넘으면 한 건도 보내지 않는다", async () => {
  const D = await day("2027-01-05", D4_ORDERS.replace(/2026-12-24/g, "2027-01-05"));
  fake.reset(); resume();
  const used = db.rpc(A, "notify_settings").used_today;
  await connect(A, { api_key: "", api_secret: "", daily_limit: used + 3 });
  const over = await sendAll(A, D);
  assert.deepEqual([over.preview.body.limit, over.out.body.ok, over.out.body.reason, over.out.body.used, over.out.body.limit, fake.calls.length], [{ used, max: used + 3 }, false, "daily_limit", used, used + 3, 0]);
  assert.deepEqual(brief(over.out).map((r) => r[1]), ["not_sent", "not_sent", "not_sent", "not_sent"]);
  assert.equal(count("public.notify_messages where delivery_date = :'d'", { d: D }), 0);
  // 상한 안에서는 나간다. 다 쓰면 다음 것은 거절된다
  const three = await sendAll(A, D, { clients: ["가람식당", "모퉁이국밥", "솔밭분식"] });
  assert.deepEqual([three.out.body.accepted, three.out.body.limit], [3, { used: used + 3, max: used + 3 }]);
  const last = await sendAll(A, D);
  assert.deepEqual([last.out.body.reason, fake.sent.length], ["daily_limit", 3]);
  await connect(A, { api_key: "", api_secret: "" });
});

test("길이 제한을 넘는 확인서는 나눠서 여러 건으로 보낸다(1/2, 2/2). 일부만 나갔으면 자동으로 다시 보내지 않는다", async () => {
  const items = ws1.items.slice(0, 50).map((i, n) => `${i.품목명} ${n + 2}${i.단위}`);
  const D = await day("2027-01-06", order("달빛포차", "2027-01-06", "20:00", items.join("\n")) + order("가람식당", "2027-01-06", "20:05", "대파 1단"));
  fake.reset(); resume();
  const copy = await copyText();
  const pv = await preview(A, D, { clients: ["달빛포차", "가람식당"] });
  assert.ok(copy["달빛포차"].length > 400, `확인서 길이 ${copy["달빛포차"].length}`);
  assert.equal(pv.body.clients[0].messages.length, 1, "품목 50개도 이름이 짧으면 한 건에 들어간다");
  // 템플릿의 고정 글이 길면 같은 확인서가 한 건에 들어가지 않는다 → 나눠 보낸다
  await connect(A, { api_key: "", api_secret: "", template_text: `${"안내 ".repeat(200)}\n#{거래처명}님\n#{주문내용}` });
  const pv2 = await preview(A, D, { clients: ["달빛포차", "가람식당"] });
  const parts = pv2.body.clients[0].messages;
  assert.ok(parts.length >= 2, `나눈 건수 ${parts.length}`);
  assert.ok(parts.every((m, i) => m.chars <= 980 && m.part === i + 1 && m.parts === parts.length && m.text.includes(`(${i + 1}/${parts.length})\n`)));
  assert.deepEqual([pv2.body.totals.send_clients, pv2.body.totals.send_messages, pv2.body.totals.cost_won], [2, parts.length + 1, (parts.length + 1) * 13], "예상 요금은 건수로 센다");
  // 둘째 건만 실패한다: 그 거래처는 '일부만 나감'
  fake.mode.send = "partial";
  let n = 0;
  const realFetch = fetch;
  const flaky = async (url, init) => { n++; if (n === 2) return new Response(JSON.stringify({ errorCode: "ValidationError", errorMessage: "가짜 거절" }), { status: 400 }); return realFetch(url, init); };
  const go = pv2.body.clients;
  const out = await handleNotify({ body: { action: "send", date: D, clients: go.map((c) => c.client), seen: Object.fromEntries(go.map((c) => [c.client, c.token])) }, userId: A, db: ndb, fetchImpl: flaky, env: ENV, log: (c) => logs.push(c) });
  seen.push(JSON.stringify(out));
  assert.deepEqual(brief(out), [["달빛포차", "partial", "rejected"], ["가람식당", "accepted", null]]);
  assert.deepEqual(out.body.results[0].messages.map((m) => m.status)[1], "failed");
  const after = await preview(A, D, { clients: ["달빛포차", "가람식당"] });
  assert.deepEqual(after.body.clients.map((c) => [c.client, c.status]), [["달빛포차", "partial"], ["가람식당", "sent"]], "자동으로는 다시 보내지 않는다");
  const sentBefore = fake.sent.length;
  assert.equal((await sendAll(A, D, { clients: ["달빛포차", "가람식당"] })).out, null);
  // 사람이 "전체 다시 보내기"를 고르면 전부 다시 나간다
  fake.mode.send = "ok";
  const forced = await sendAll(A, D, { clients: ["달빛포차"], resend: ["달빛포차"] });
  assert.deepEqual([brief(forced.out), fake.sent.length - sentBefore], [[["달빛포차", "accepted", null]], parts.length]);
  const joined = fake.sent.slice(sentBefore).map((m) => m.variables["#{주문내용}"]).join("\n");
  for (const it of ws1.items.slice(0, 50)) assert.ok(joined.includes(it.품목명), `${it.품목명} 이 빠지지 않았다`);
  assert.deepEqual((await preview(A, D, { clients: ["달빛포차"] })).body.clients.map((c) => c.status), ["sent"]);
  await connect(A, { api_key: "", api_secret: "" });
});

test("유통사 2 는 유통사 1 의 연결·거래처·발송 기록을 쓸 수 없다", async () => {
  fake.reset(); resume();
  // 유통사 2: 자기 연결(같은 가짜 계정이지만 따로 저장된다), 자기 거래처 하나
  assert.equal((await call(B, { action: "connect", api_key: F.apiKey, api_secret: F.apiSecret, pf_id: F.pfId, template_id: F.templateId, template_text: "#{확인서}", variables: { 확인서: "text" } })).status, 200);
  const ws2 = Store.blank();
  Store.addItem(ws2, { 품목코드: "Z001", 품목명: "한빛전용품목", 규격: "1단", 단위: "단" });
  ws2.settings.유통사명 = "한빛식자재"; ws2.settings.onboarded = true;
  Store.ensureClient(ws2, "한빛단골").휴대폰 = "01000000007";
  Object.assign(ws2.session, { ordersText: order("한빛단골", "2027-01-06", "20:00", "한빛전용품목 2단"), deliveryDate: "2027-01-07", baseDate: "2027-01-06" });
  Store.confirmDay(ws2, await Confirm.resolveSession(ON, Kakao, Store, ws2));
  const parts = Store.splitWorkspace(ws2);
  db.rpc(B, "save_workspace", { p_expected: 0, p_data: parts.durable });
  assert.equal(db.rpc(B, "save_session", { p_expected: 0, p_data: parts.session, p_client: "tab-b" }).ok, true);
  // 유통사 1 의 거래처 이름·납품일을 넣어도 유통사 2 의 확정분에 없으면 보내지 않는다
  const pv = await preview(B, "2027-01-07", { clients: ["가람식당", "한빛단골"] });
  assert.deepEqual(pv.body.clients.map((c) => [c.client, c.status, c.reason, c.phone]), [["가람식당", "rejected", "no_order", ""], ["한빛단골", "new", null, "010-****-0007"]]);
  assert.equal(pv.body.clients[1].messages[0].text, "[한빛식자재] 주문 확인\n한빛단골님, 1/7 납품 주문 확인드립니다. 한빛전용품목 2단\n변경은 이 채널로 회신 주세요.", "유통사 2 의 이름으로, 복사하는 글 그대로");
  const out = await call(B, { action: "send", date: "2027-01-07", clients: ["가람식당", "한빛단골"], seen: { 가람식당: pv.body.clients[1].token, 한빛단골: pv.body.clients[1].token } });
  assert.deepEqual(brief(out), [["가람식당", "rejected", null], ["한빛단골", "accepted", null]]);
  assert.deepEqual(fake.sent.map((m) => [m.to, m.variables["#{확인서}"].split("\n")[0]]), [["01000000007", "[한빛식자재] 주문 확인"]]);
  assert.deepEqual(await preview(B, D4), { status: 409, body: { error: "date_mismatch" } }, "유통사 1 의 납품일은 유통사 2 의 확정분이 아니다");
  // 발송 기록은 유통사별로 따로다
  assert.deepEqual(db.rpc(B, "notify_history").map((b) => b.messages.map((m) => m.client)), [["한빛단골"]]);
  assert.ok(db.rpc(A, "notify_history", { p_limit: 200 }).every((b) => b.messages.every((m) => m.client !== "한빛단골")));
  assert.ok(rows(org2).every((r) => r.org_id === org2) && rows(org1).every((r) => r.org_id === org1));
  // 유통사 1 의 암호문을 유통사 2 의 행에 옮겨 붙여도 풀리지 않는다 → 그 키로 솔라피를 부르지 못한다
  db.admin("update public.notify_secrets set (key_cipher, secret_cipher) = (select key_cipher, secret_cipher from public.notify_secrets where org_id = :'a'::uuid) where org_id = :'b'::uuid", { a: org1, b: org2 });
  ws2.session.ordersText += order("한빛단골", "2027-01-06", "21:00", "한빛전용품목 5단");
  Store.confirmDay(ws2, await Confirm.resolveSession(ON, Kakao, Store, ws2));
  assert.equal(db.rpc(B, "save_session", { p_expected: 1, p_data: Store.splitWorkspace(ws2).session, p_client: "tab-b" }).ok, true);
  const calls = fake.calls.length;
  const pv2 = await preview(B, "2027-01-07");
  const stolen = await call(B, { action: "send", date: "2027-01-07", clients: ["한빛단골"], seen: { 한빛단골: pv2.body.clients[0].token } });
  assert.deepEqual([pv2.body.clients[0].status, stolen.body.ok, stolen.body.reason, fake.calls.length], ["added", false, "key_unreadable", calls]);
  // 서버 비밀값이 이카운트의 것과 같아도 서로의 암호문을 풀 수 없다(이름표가 다르다) — 한쪽이 새어도 다른 쪽은 안전하다
  const { encrypt: ecEncrypt } = await import("../supabase/functions/_shared/ecount-core.mjs");
  assert.equal(await decrypt(SECRET, org1, "key", await ecEncrypt(SECRET, org1, "key", F.apiKey)), null);
  assert.equal(await decrypt(SECRET, org1, "key", await encrypt(SECRET, org1, "key", F.apiKey)), F.apiKey);
});

test("Secret 과 API Key 는 화면으로 나간 응답·로그·DB(암호문 말고) 어디에도 없다. 전화번호는 로그에 끝 4자리만 남고, 발송 기록에는 번호 전체가 없다", () => {
  const secrets = [F.apiSecret, F.apiKey, "wrong-secret-not-real-0000", SECRET];
  const tables = ["notify_connections", "notify_secrets", "notify_messages", "notify_calls", "workspaces", "sessions"];
  const dump = Object.fromEntries(tables.map((t) => [t, db.admin(`select coalesce(json_agg(x), '[]')::text from public.${t} x`)]));
  const haystacks = { 응답: seen.join("\n"), 로그: logs.join("\n"), DB: Object.values(dump).join("\n"),
    설정: JSON.stringify([db.rpc(A, "notify_settings"), db.rpc(A2, "notify_settings"), db.rpc(B, "notify_settings"), db.rpc(A, "notify_history", { p_limit: 200 })]) };
  assert.ok(seen.length > 60, `응답 ${seen.length}개`);
  for (const [where, text] of Object.entries(haystacks)) for (const s of secrets) assert.ok(!text.includes(s), `${where}에 키가 있다: ${s.slice(0, 10)}…`);
  assert.ok(!/key_cipher|secret_cipher|v1\.[A-Za-z0-9_-]{16}/.test(haystacks.응답 + haystacks.설정), "암호문도 화면으로 나가지 않는다");
  assert.ok(!/signature=|HMAC-SHA256/.test(haystacks.응답 + haystacks.로그 + haystacks.DB), "인증 헤더도 남지 않는다");
  // 전화번호: 응답·로그·설정·발송 기록·호출 기록에 번호 전체가 없다(거래처의 번호는 작업공간에만 있다)
  const phone = /01000000\d{3}/;
  assert.ok(phone.test(dump.workspaces), "거래처의 번호는 작업공간에 있다");
  for (const [where, text] of Object.entries({ 응답: haystacks.응답, 로그: haystacks.로그, 설정: haystacks.설정, 발송기록: dump.notify_messages, 호출기록: dump.notify_calls, 연결: dump.notify_connections }))
    assert.ok(!phone.test(text), `${where}에 전화번호 전체가 있다: ${(phone.exec(text) || [""])[0]}`);
  assert.ok(logs.length > 5 && logs.some((l) => /^message_failed rejected to=\*{4}0002$/.test(l)) && logs.some((l) => /^message_unknown no_response to=\*{4}0001$/.test(l)), logs.join(" | "));
  assert.ok(logs.every((l) => /^[a-z_]{1,40}$/.test(l) || /^message_(failed|unknown) [a-z_]+ to=\*{4}\d{4}$/.test(l)), `로그에는 오류 이름과 번호 끝 4자리만: ${logs.join(" | ")}`);
  // 접수만 된 것을 도착·성공으로 적은 곳이 없다: 발송 기록의 상태는 다섯 가지뿐이고, 응답 어디에도 '도착'·'성공'이라는 값이 없다
  assert.deepEqual([...new Set(JSON.parse(dump.notify_messages).map((m) => m.status))].sort(), ["accepted", "failed", "unknown", "void"].filter((s) => dump.notify_messages.includes(`"status":"${s}"`)));
  assert.ok(JSON.parse(dump.notify_messages).some((m) => m.status === "accepted") && JSON.parse(dump.notify_messages).some((m) => m.status === "unknown"));
  assert.ok(!/delivered|"success"|succeeded|도착함|발송 성공/.test(haystacks.응답 + dump.notify_messages + haystacks.설정));
});
