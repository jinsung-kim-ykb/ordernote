// 서버 자동 처리(3단계) 테스트 — 기본(규칙) 방식: node --test tests/auto-db.test.mjs
// 일반 PostgreSQL 에 마이그레이션을 적용하고, 카카오가 보내는 모양의 가짜 요청 → 수신 함수의 알맹이 → 진짜 DB 함수 → 자동 처리의 알맹이를 그대로 돌린다.
// 실제 Supabase·카카오·Claude API 에는 접속하지 않는다. (AI 해석기는 tests/ai-auto.test.mjs)
//  - 받은 메시지가 사람 손 없이 처리되어 결과가 저장된다. 서버는 오늘 작업·작업공간을 고치지 않는다
//  - 거래처를 지정하지 않은 발신자의 글은 처리하지 않고 기다린다
//  - 화면과 똑같이 묶는다(주문 키·본문 해시가 화면이 계산한 것과 같다). 이미 가져간 글과도 묶인다
//  - 같은 주문을 두 번 처리해도 한 번만 반영된다(자리표 · 조건부 저장)
//  - 처리 도중 오류가 나면 다시 시도하고, 계속 실패하면 '처리 실패'. 다시 처리 / 기본 방식으로 넘기기
//  - 다른 유통사의 결과를 읽을 수 없고, 서버 전용 함수는 브라우저가 부를 수 없다
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { createTestDb, expectPgError, ROOT } from "./lib/pg.mjs";
import { handleKakaoIn } from "../supabase/functions/_shared/kakao-in-core.mjs";
import { baseDateFor, buildOrders, defaultDelivery, runAuto } from "../supabase/functions/_shared/auto-core.mjs";
import { kakaoBody } from "./lib/kakao.mjs";

const require = createRequire(import.meta.url);
const ON = require("../web/core.js");
const Store = require("../web/store.js");
const Kakao = require("../web/kakao.js");
const Inbound = require("../web/inbound.js");
const read = (p) => fs.readFileSync(path.join(ROOT, p), "utf8");

const db = createTestDb();
test.after(() => db.drop());

const sha = (s) => crypto.createHash("sha256").update(s).digest("hex");
const count = (sql, vars) => Number(db.admin(`select count(*) from ${sql}`, vars));
const rowsOf = (org) => JSON.parse(db.admin("select coalesce(json_agg(a order by a.at_text, a.id), '[]')::text from public.auto_orders a where org_id = :'o'::uuid", { o: org }));

// 유통사 1: 대표 A + 직원 A2 / 유통사 2: 대표 B / 소속 없는 C
const A = db.addUser("a@one.test"), A2 = db.addUser("a2@one.test"), B = db.addUser("b@two.test"), C = db.addUser("c@none.test");
const org1 = db.rpc(A, "create_org", { p_name: "새벽들유통", p_display_name: "김대표" }).org.id;
const org2 = db.rpc(B, "create_org", { p_name: "한빛식자재", p_display_name: "박대표" }).org.id;
db.rpc(A2, "join_org", { p_code: db.rpc(A, "create_invite").code, p_display_name: "이담당" });
const token1 = db.rpc(A, "kakao_rotate_token").token;
const token2 = db.rpc(B, "kakao_rotate_token").token;

// 유통사 1의 작업공간: 샘플 사전 50개 + 거래처 5곳의 직전 주문. 유통사 2: 품목 하나뿐인 다른 사전.
const ws1 = Store.loadSample(Store.blank(), { items: read("data/items.csv"), history: read("data/history.json"), orders: "" });
ws1.settings.sample = false;
db.rpc(A, "save_workspace", { p_expected: 0, p_data: Store.splitWorkspace(ws1).durable });
const ws2 = Store.blank();
Store.addItem(ws2, { 품목코드: "Z001", 품목명: "한빛전용품목", 규격: "1단", 단위: "단", 별칭: "대파" });
ws2.settings.onboarded = true;
db.rpc(B, "save_workspace", { p_expected: 0, p_data: Store.splitWorkspace(ws2).durable });

const autoDb = {
  begin: async (a) => db.rpcService("auto_begin", { p_token_hash: a.tokenHash, p_user: a.userId, p_lease_seconds: a.leaseSeconds }),
  context: async (org, lease) => db.rpcService("auto_context", { p_org: org, p_lease: lease }),
  plan: async (org, lease, rows, limit) => db.rpcService("auto_plan", { p_org: org, p_lease: lease, p_orders: rows, p_limit: limit }),
  hold: async (org, lease) => db.rpcService("auto_hold", { p_org: org, p_lease: lease }),
  saveOrder: async (org, lease, row) => db.rpcService("auto_save_order", { p_org: org, p_lease: lease, p_row: row }),
  finish: async (org, lease, cont) => db.rpcService("auto_finish", { p_org: org, p_lease: lease, p_continue: cont }),
};
const logs = [];
const auto = (by, extra = {}) => runAuto({ db: autoDb, by, log: (c) => logs.push(c), ...extra });

/** 식당이 채널에 글을 보낸다: 가짜 카카오 요청 → 수신 함수의 알맹이 → kakao_receive. at 을 주면 받은 시각을 그 시각(한국 시간)으로 바꿔 둔다. */
async function send(token, user, text, at) {
  const out = await handleKakaoIn({
    method: "POST", pathname: `/functions/v1/kakao-in/${token}`, rawBody: JSON.stringify(kakaoBody({ user, text })),
    db: { receive: async (a) => db.rpcService("kakao_receive", { p_token_hash: a.tokenHash, p_sender_key: a.senderKey, p_text: a.text, p_kind: a.kind, p_plusfriend_key: a.plusfriendKey, p_is_friend: a.isFriend, p_rate_per_min: a.ratePerMin }) },
  });
  assert.equal(out.stored, true, "저장됨");
  const id = Number(db.admin("select max(id) from public.kakao_messages"));
  if (at) db.admin("update public.kakao_messages set received_at = :'t'::timestamptz where id = :'i'::bigint", { t: `${at}:00+09`, i: id });
  return id;
}
const senderId = (user) => Number(db.admin("select id from public.kakao_senders where sender_key = :'k'", { k: user }));
const assign = (who, user, client) => db.rpc(who, "kakao_assign_sender", { p_sender: senderId(user), p_client: client });
const versions = () => db.admin("select (select version from public.workspaces where org_id = :'o'::uuid) || '/' || (select version from public.sessions where org_id = :'o'::uuid)", { o: org1 });

/** 화면이 "받은 주문 가져오기"로 하는 일을 그대로: 받은 글을 붙여넣기와 같은 글로 바꾸고 kakao.js 로 주문으로 묶는다. */
function browserOrders(user, sessionText = "") {
  const data = db.rpc(user, "kakao_pending", { p_limit: 200 });
  const senders = new Map(data.senders.map((s) => [s.id, s]));
  const conv = Inbound.toOursText(data.messages.filter((m) => senders.get(m.sender_id)?.client_name), (m) => senders.get(m.sender_id).client_name);
  const ws = Store.joinWorkspace(db.rpc(user, "load_state").workspace.data, {});
  for (const [label, client] of conv.labels) Store.ensureClient(ws, Store.clientNameFor(ws, client), label);
  const text = Inbound.appendOrders(sessionText, conv.text);
  const parsed = Kakao.parseMessages(text, { baseDate: "2026-12-20" });
  const orders = Kakao.toOrders(parsed.messages, { roles: {}, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: "2026-12-21" });
  return { orders, conv, text, ws };
}

test("기본 납품일: 오늘 작업의 날짜가 받은 날보다 이르지 않으면 그 날짜, 아니면 받은 날 + leadDays(배송 없는 요일은 건너뜀)", () => {
  assert.equal(defaultDelivery("2026-12-20", 1, []), "2026-12-21");
  assert.equal(defaultDelivery("2026-12-31", 1, []), "2027-01-01");
  assert.equal(defaultDelivery("2026-12-19", 1, [0]), "2026-12-21", "토요일에 받음 → 일요일은 배송 없음 → 월요일");
  assert.equal(defaultDelivery("2026-12-20", 0, []), "2026-12-20");
  const order = { 수신시각: { text: "2026-12-20 20:05" } };
  const ws = (deliveryDate) => ({ session: { deliveryDate }, settings: { leadDays: 1, noDeliveryDays: [] } });
  assert.equal(baseDateFor(order, ws("2026-12-22")), "2026-12-22", "담당자가 정한 날짜");
  assert.equal(baseDateFor(order, ws("2026-12-20")), "2026-12-20");
  assert.equal(baseDateFor(order, ws("2026-12-19")), "2026-12-21", "어제 작업이 그대로 남아 있으면 받은 날 기준");
  assert.equal(baseDateFor(order, ws(null)), "2026-12-21");
});

test("거래처를 지정하지 않은 발신자의 글은 처리하지 않고 기다린다 — 지정하면 사람 손 없이 처리되어 결과가 저장된다", async () => {
  const before = versions();
  await send(token1, "user-garam", "대파 2단, 양파 1망, 고수 좀", "2026-12-20 20:05");
  const r0 = await auto({ tokenHash: sha(token1) });
  assert.deepEqual([r0.ok, r0.orders, r0.processed, r0.unassigned], [true, 0, 0, 1]);
  assert.equal(count("public.auto_orders"), 0, "거래처를 모르는 글에는 결과를 만들지 않는다(추측으로 거래처를 붙이지 않는다)");
  const s0 = db.rpc(A2, "auto_status");
  assert.deepEqual([s0.done, s0.waiting, s0.unassigned, s0.running], [0, 0, 1, false]);

  assign(A2, "user-garam", "가람식당");
  assert.equal(db.rpc(A2, "auto_status").waiting, 1, "지정하면 처리 대기");
  const r1 = await auto({ userId: A2 });
  assert.deepEqual([r1.ok, r1.orders, r1.processed, r1.failed, r1.ai, r1.unassigned], [true, 1, 1, 0, 0, 0]);
  const [row] = rowsOf(org1);
  assert.deepEqual([row.order_key, row.client_name, row.at_text, row.base_date, row.status, row.engine, row.cacheable, row.attempts, row.ai_error],
    ["가람식당|2026-12-20 20:05", "가람식당", "2026-12-20 20:05", "2026-12-21", "done", "rule", false, 1, null]);
  assert.deepEqual(row.result.lines.map((l) => [l.품목명_원문, l.수량, l.단위, l.납품일]), [["대파", 2, "단", "2026-12-21"], ["양파", 1, "망", "2026-12-21"], ["고수", null, null, "2026-12-21"]]);
  assert.deepEqual([row.lines, row.auto_lines, row.pending_lines], [3, 2, 1], "수량이 불명확한 줄은 확인 필요");
  const s1 = db.rpc(A, "auto_status");
  assert.deepEqual([s1.done, s1.lines, s1.pending_lines, s1.ai, s1.ai_fallback, s1.failed, s1.waiting, s1.unassigned, s1.running], [1, 3, 1, 0, 0, 0, 0, 0, false]);
  assert.equal(versions(), before, "서버는 오늘 작업·작업공간을 고치지 않는다(버전 그대로)");
  assert.equal(count("public.kakao_messages where taken_at is not null"), 0, "가져감 표시도 하지 않는다 — 가져오는 것은 담당자");
  // 화면이 받는 결과
  const [res] = db.rpc(A2, "auto_results");
  assert.deepEqual([res.order_key, res.status, res.engine, res.cacheable, res.lines, res.pending_lines, res.result.lines.length], ["가람식당|2026-12-20 20:05", "done", "rule", false, 3, 1, 3]);
});

test("화면과 똑같이 묶는다: 서버가 저장한 주문 키·본문 해시가 화면이 계산한 것과 같다 · 글이 더 오면 그 주문만 다시 처리해 앞 결과를 대신한다", async () => {
  await send(token1, "user-garam", "아 그리고 깻잎 2키로요", "2026-12-20 20:09");       // 10분 안: 앞 글과 한 주문으로 묶인다
  await send(token1, "user-garam", "어제 거 그대로 주세요", "2026-12-20 21:30");         // 10분 넘음: 다른 주문
  await send(token1, "user-ondal", "삼겹 10키로", "2026-12-20 20:09");
  assign(A, "user-ondal", "온달고깃집");
  const r = await auto({ tokenHash: sha(token1) });
  assert.deepEqual([r.orders, r.processed], [3, 3], "묶음이 바뀐 주문 1건 + 새 주문 2건");
  const rows = rowsOf(org1);
  assert.deepEqual(rows.map((x) => [x.order_key, x.message_ids.length, x.status, x.attempts]),
    [["가람식당|2026-12-20 20:05", 2, "done", 1], ["온달고깃집|2026-12-20 20:09", 1, "done", 1], ["가람식당|2026-12-20 21:30", 1, "done", 1]]);
  assert.deepEqual(rows[0].result.lines.map((l) => l.품목명_원문), ["대파", "양파", "고수", "깻잎"], "두 글이 한 주문으로 읽혔다");
  assert.equal(rows[2].result.lines.length, 5, "'어제 거 그대로' — 그 거래처의 직전 주문 5줄");
  assert.equal(rows[2].result.lines[0].메모, "직전 주문 참조");
  // 화면이 가져오기로 묶은 주문과 비교
  const { orders } = browserOrders(A);
  assert.deepEqual(Inbound.orderKeys(orders), ["가람식당|2026-12-20 20:05", "온달고깃집|2026-12-20 20:09", "가람식당|2026-12-20 21:30"]);
  const byKey = new Map(rows.map((x) => [x.order_key, x]));
  Inbound.orderKeys(orders).forEach((key, i) => {
    assert.equal(byKey.get(key).body_hash, ON.hashText(orders[i].본문), `${key}: 본문 해시가 같다`);
    assert.equal(byKey.get(key).client_name, orders[i].거래처);
  });
  // 서버가 센 줄 수 = 화면이 같은 글을 기본 방식으로 읽은 결과
  const { ws } = browserOrders(A);
  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const res = await ON.runOrders({ orders, catalog, history: Store.history(ws), extractor: new ON.RuleExtractor(catalog, Store.history(ws)) });
  const st = db.rpc(A, "auto_status");
  assert.deepEqual([st.done, st.lines, st.pending_lines], [3, res.summary.lines, res.summary.pendingLines]);
});

test("같은 주문을 두 번 처리해도 결과는 한 번만 반영된다", async () => {
  const before = db.admin("select string_agg(id || ':' || attempts || ':' || updated_at, ',' order by id) from public.auto_orders");
  const again = await auto({ tokenHash: sha(token1) });
  assert.deepEqual([again.ok, again.orders, again.processed, again.duplicate], [true, 3, 0, 0], "이미 처리한 주문은 다시 읽지 않는다");
  await auto({ userId: A });
  assert.equal(db.admin("select string_agg(id || ':' || attempts || ':' || updated_at, ',' order by id) from public.auto_orders"), before, "행이 늘지도 바뀌지도 않는다");

  // 한 실행이 도는 동안 다른 실행이 오면 물러난다(busy). 돌던 실행이 끝낼 때 한 번 더 돌도록 표시만 남긴다.
  const held = db.rpcService("auto_begin", { p_token_hash: sha(token1) });
  assert.equal(held.ok, true);
  assert.equal(db.rpc(A, "auto_status").running, true);
  const busy = await auto({ userId: A });
  assert.deepEqual([busy.ok, busy.reason, busy.processed], [false, "busy", 0]);
  assert.deepEqual(db.rpcService("auto_begin", { p_user: A2 }), { ok: false, reason: "busy" });
  assert.deepEqual(db.rpcService("auto_finish", { p_org: org1, p_lease: held.lease, p_continue: true }), { ok: true, again: true }, "그 사이 요청이 있었다 → 한 번 더");
  assert.deepEqual(db.rpcService("auto_finish", { p_org: org1, p_lease: held.lease, p_continue: true }), { ok: true, again: false });
  assert.equal(db.rpc(A, "auto_status").running, false);

  // 저장은 조건부: 자리표가 내 것이 아니면, 또는 이미 끝난 주문이면 쓰지 않는다
  const id = await send(token1, "user-ondal", "목살 5키로", "2026-12-20 22:40");
  const run1 = db.rpcService("auto_begin", { p_user: A });
  const row = { order_key: "온달고깃집|2026-12-20 22:40", input_hash: "a".repeat(64), client_name: "온달고깃집", at_text: "2026-12-20 22:40", base_date: "2026-12-21", body_hash: "x", message_ids: [id] };
  const keep = rowsOf(org1).map((x) => ({ order_key: x.order_key, input_hash: x.input_hash, message_ids: x.message_ids }));
  assert.deepEqual(db.rpcService("auto_plan", { p_org: org1, p_lease: run1.lease, p_orders: [...keep, row] }).todo, [row.order_key]);
  const done = { order_key: row.order_key, input_hash: row.input_hash, status: "done", engine: "rule", cacheable: false, result: { lines: [{ 품목명_원문: "목살", 수량: 5, 단위: "kg", 확신도: 0.9 }] }, lines: 1, pending_lines: 0, auto_lines: 1 };
  assert.deepEqual(db.rpcService("auto_save_order", { p_org: org1, p_lease: crypto.randomUUID(), p_row: done }), { ok: false, reason: "lost_lease", applied: false }, "남의 자리표로는 못 쓴다");
  assert.deepEqual(db.rpcService("auto_save_order", { p_org: org1, p_lease: run1.lease, p_row: { ...done, input_hash: "b".repeat(64) } }), { ok: true, applied: false }, "입력이 다른 결과는 버린다");
  assert.deepEqual(db.rpcService("auto_save_order", { p_org: org1, p_lease: run1.lease, p_row: done }), { ok: true, applied: true });
  assert.deepEqual(db.rpcService("auto_save_order", { p_org: org1, p_lease: run1.lease, p_row: { ...done, lines: 99 } }), { ok: true, applied: false }, "두 번째 저장은 반영되지 않는다");
  assert.equal(rowsOf(org1).find((x) => x.order_key === row.order_key).lines, 1);
  for (const bad of [{ ...done, engine: "magic" }, { ...done, result: "x" }, { ...done, result: { lines: "x" } }, { ...done, status: "confirmed" }, { order_key: row.order_key }]) {
    assert.equal(db.rpcService("auto_save_order", { p_org: org1, p_lease: run1.lease, p_row: bad }).reason, "invalid_input");
  }
  db.rpcService("auto_finish", { p_org: org1, p_lease: run1.lease, p_continue: false });
  // 가짜 해시로 넣어 둔 행은 진짜 실행이 입력이 달라졌다고 보고 다시 처리한다(결과는 여전히 한 행)
  const fix = await auto({ userId: A });
  assert.equal(fix.processed, 1);
  assert.equal(count("public.auto_orders where org_id = :'o'::uuid and order_key = '온달고깃집|2026-12-20 22:40'", { o: org1 }), 1);
});

test("주문이 아닌 글(이모티콘)은 건너뛰고, 사진은 해석하지 않고 확인 필요로 간다", async () => {
  await send(token1, "user-ondal", "이모티콘", "2026-12-20 23:10");
  const photo = await send(token1, "user-ondal", "https://talk.example/photo/1.jpg", "2026-12-20 23:30");
  assert.equal(db.admin("select kind from public.kakao_messages where id = :'i'::bigint", { i: photo }), "photo");
  const r = await auto({ tokenHash: sha(token1) });
  assert.deepEqual([r.processed, r.ignored], [1, 1]);
  const rows = rowsOf(org1);
  const ignored = rows.find((x) => x.status === "ignored");
  assert.match(ignored.order_key, /^!msg:\d+$/);
  const p = rows.find((x) => x.message_ids.includes(photo));
  assert.deepEqual([p.order_key, p.status, p.result.lines.length, p.lines, p.pending_lines], ["온달고깃집|2026-12-20 23:30", "done", 0, 1, 1], "사진 주문 — 내용을 보고 직접 입력");
  const st = db.rpc(A, "auto_status");
  assert.deepEqual([st.waiting, st.failed], [0, 0], "건너뛴 글이 '처리 대기'로 남지 않는다");
});

test("이미 가져간 글과도 화면처럼 묶인다 · 서버가 쓴 납품일은 오늘 작업의 날짜", async () => {
  // 담당자 A 가 지금까지 받은 글을 가져간다(오늘 작업에 넣고 저장 → 가져감 표시). 납품일은 12/22 로 정해 두었다.
  const { conv, text } = browserOrders(A);
  const session = { ...Store.blankSession(), ordersText: text, deliveryDate: "2026-12-22" };
  for (const label of conv.labels.keys()) session.senders[label] = "order";
  db.rpc(A, "touch_state", { p_client: "tab-a", p_claim: true });
  const saved = db.rpc(A, "save_session", { p_expected: 0, p_data: session, p_client: "tab-a" });
  assert.equal(saved.ok, true);
  db.rpc(A, "kakao_take", { p_client: "tab-a", p_ids: conv.ids });
  const st0 = db.rpc(A, "auto_status");
  assert.deepEqual([st0.done, st0.waiting], [0, 0], "가져간 주문은 '이미 처리됨'에서 빠진다");
  const kept = count("public.auto_orders where org_id = :'o'::uuid and status = 'done'", { o: org1 });
  assert.ok(kept >= 5, "결과 행은 남아 있다(받은 글이 지워질 때 같이 지워진다)");

  // 23:36 에 같은 발신자의 글이 또 온다. 23:30 사진은 다른 머리줄(· 사진)이라 묶이지 않고, 22:40 글과는 10분이 넘는다 → 새 주문
  await send(token1, "user-ondal", "상추 2박스", "2026-12-20 23:36");
  // 21:36 에 가람식당의 글이 온다: 이미 가져간 21:30 글과 10분 안 → 화면에서는 21:30 주문에 묶인다
  await send(token1, "user-garam", "대파는 3단으로", "2026-12-20 21:36");
  const r = await auto({ tokenHash: sha(token1) });
  assert.equal(r.processed, 2);
  const rows = rowsOf(org1);
  const merged = rows.find((x) => x.order_key === "가람식당|2026-12-20 21:30");
  assert.deepEqual([merged.message_ids.length, merged.base_date, merged.status], [1, "2026-12-22", "done"], "주문 키는 이미 가져간 첫 글의 시각 · 아직 안 가져간 글은 1건 · 납품일은 담당자가 정한 날짜");
  assert.ok(merged.result.lines.some((l) => l.품목명_원문.startsWith("대파") && l.수량 === 3 && l.메모 === "직전 주문 참조(수량 변경)"), "묶인 본문(어제 거 그대로 + 대파는 3단으로)으로 다시 읽었다");
  const { orders } = browserOrders(A, text);
  const keys = Inbound.orderKeys(orders);
  const i = keys.indexOf("가람식당|2026-12-20 21:30");
  assert.equal(merged.body_hash, ON.hashText(orders[i].본문), "화면이 가져왔을 때의 본문과 같다");
  assert.equal(orders[i].본문, "어제 거 그대로 주세요\n대파는 3단으로");
  const st = db.rpc(A, "auto_status");
  assert.deepEqual([st.done, st.waiting], [2, 0]);
});

test("처리 도중 오류: 다시 시도하고, 3번 실패하면 '처리 실패' — 다시 처리 / 기본 방식으로 넘기기", async () => {
  await send(token1, "user-garam", "배추 10포기", "2026-12-21 20:00");
  // 이 주문을 읽는 도중에만 예외를 내는 해석기(AI 해석기 자리에 넣는다). 다른 주문은 규칙 엔진으로 읽는다.
  let calls = 0;
  const broken = { mode: () => "ai", start: ({ rule }) => ({ interpret: async (o) => {
    if (!o.본문.includes("배추")) return { ext: await rule.extract(o), engine: "rule", cacheable: false, aiError: null };
    calls++; throw Object.assign(new Error("내부 오류: /var/secret 주문 원문 배추 10포기"), { code: "boom" });
  } }) };
  const key = "가람식당|2026-12-21 20:00";
  const state = () => { const x = rowsOf(org1).find((r) => r.order_key === key); return [x.status, x.attempts, x.error]; };
  const r1 = await auto({ tokenHash: sha(token1) }, { interpreter: broken });
  assert.deepEqual([r1.ok, r1.processed, r1.failed], [true, 2, 1], "읽는 방법이 바뀌어 아직 안 가져간 주문 2건은 다시 읽었고, 이 주문만 실패");
  assert.deepEqual(state(), ["retry", 1, "boom"]);
  assert.equal(db.rpc(A, "auto_status").waiting, 1, "아직 처리되지 않은 글로 보인다");
  await auto({ tokenHash: sha(token1) }, { interpreter: broken });
  assert.deepEqual(state(), ["retry", 2, "boom"]);
  await auto({ tokenHash: sha(token1) }, { interpreter: broken });
  assert.deepEqual(state(), ["failed", 3, "boom"], "3번 시도해도 안 되면 처리 실패");
  await auto({ tokenHash: sha(token1) }, { interpreter: broken });
  assert.equal(calls, 3, "처리 실패로 표시한 주문은 더 시도하지 않는다");
  const st = db.rpc(A2, "auto_status");
  assert.deepEqual([st.failed, st.waiting], [1, 0]);
  assert.ok(!JSON.stringify(rowsOf(org1)).includes("/var/secret") && !logs.join().includes("배추"), "오류 내용·주문 원문은 기록에 남지 않는다(오류 이름만)");

  // 기본 방식으로 넘기기 → 서버는 더 처리하지 않는다
  assert.deepEqual(db.rpc(A2, "auto_skip_failed"), { skipped: 1, accepted: 0 });
  assert.deepEqual([state()[0], db.rpc(A2, "auto_status").skipped], ["skipped", 1]);
  await auto({ userId: A2 }, { interpreter: broken });
  assert.equal(calls, 3);
  // 다시 처리 → 시도 횟수를 되돌리고, 이번에는 정상 해석기로 처리된다
  assert.deepEqual(db.rpc(A2, "auto_retry"), { reset: 1 });
  assert.deepEqual(state(), ["retry", 0, null]);
  const ok = await auto({ userId: A2 });
  assert.deepEqual([ok.processed, ok.failed], [3, 0], "읽는 방법이 기본으로 돌아와 안 가져간 3건을 모두 기본 방식으로 읽었다");
  assert.deepEqual(state(), ["done", 1, null]);

  // 함수가 처리 도중에 죽은 경우(저장도 끝내기도 못 함): 자리표가 시간이 지나 풀리면 다음 실행이 이어서 한다
  await send(token1, "user-garam", "무 5개", "2026-12-21 21:00");
  const dead = db.rpcService("auto_begin", { p_token_hash: sha(token1), p_lease_seconds: 10 });
  const planned = [...rowsOf(org1).filter((x) => x.message_ids.length && x.status !== "ignored").map((x) => ({ order_key: x.order_key, input_hash: x.input_hash, message_ids: x.message_ids })),
    { order_key: "가람식당|2026-12-21 21:00", input_hash: "c".repeat(64), message_ids: [Number(db.admin("select max(id) from public.kakao_messages"))] }];
  db.rpcService("auto_plan", { p_org: org1, p_lease: dead.lease, p_orders: planned });
  assert.equal((await auto({ userId: A })).reason, "busy");
  db.admin("update public.auto_state set lease_until = now() - interval '1 second' where org_id = :'o'::uuid", { o: org1 });
  const next = await auto({ userId: A });
  assert.deepEqual([next.ok, next.processed], [true, 1]);
  assert.equal(db.rpcService("auto_save_order", { p_org: org1, p_lease: dead.lease, p_row: { order_key: "가람식당|2026-12-21 21:00", input_hash: "c".repeat(64), status: "error", error: "late" } }).applied, false, "죽었던 실행이 뒤늦게 쓰려 해도 반영되지 않는다");
});

test("주문이 많이 쌓였을 때: 한 바퀴에 정해진 건수만 처리하고 이어서 돈다 · 차례가 오지 않은 주문은 시도 횟수를 세지 않는다", async () => {
  for (let i = 0; i < 5; i++) await send(token1, "user-garam", `대파 ${i + 1}단`, `2026-12-22 1${i}:00`);
  const mine = () => rowsOf(org1).filter((x) => x.at_text.startsWith("2026-12-22")).map((x) => [x.status, x.attempts]);
  // 시간이 다 된 실행(가짜 시계): 첫 바퀴 2건만 처리하고 자리를 내놓는다. 나머지 3건은 시도한 적이 없다(0번)
  let t = 0;
  const first = await auto({ userId: A }, { env: { ORDERNOTE_AUTO_BATCH: "2", ORDERNOTE_AUTO_BUDGET_MS: "1000" }, now: () => (t += 1200) });
  assert.deepEqual([first.ok, first.processed], [true, 2]);
  assert.deepEqual(mine(), [["done", 1], ["done", 1], ["retry", 0], ["retry", 0], ["retry", 0]], "오래된 것부터 2건");
  const st = db.rpc(A, "auto_status");
  assert.deepEqual([st.waiting, st.running], [3, false], "남은 글은 '처리 대기'로 보인다 → 화면이나 다음 수신이 이어서 처리한다");
  // 다음 실행: 2건씩 두 바퀴를 이어 돌아 끝낸다. 모두 한 번씩만 시도했다
  const next = await auto({ tokenHash: sha(token1) }, { env: { ORDERNOTE_AUTO_BATCH: "2" } });
  assert.deepEqual([next.ok, next.processed, next.rounds], [true, 3, 2]);
  assert.deepEqual(mine(), Array(5).fill(["done", 1]));
  assert.equal(db.rpc(A, "auto_status").waiting, 0);
  // 자리표 연장: 내 자리표일 때만 true
  const run = db.rpcService("auto_begin", { p_user: A });
  assert.deepEqual([db.rpcService("auto_hold", { p_org: org1, p_lease: run.lease }), db.rpcService("auto_hold", { p_org: org1, p_lease: crypto.randomUUID() })], [true, false]);
  db.rpcService("auto_finish", { p_org: org1, p_lease: run.lease, p_continue: false });
  assert.equal(db.rpcService("auto_hold", { p_org: org1, p_lease: run.lease }), false, "끝낸 뒤에는 연장되지 않는다");
});

test("다른 유통사: 결과를 읽을 수 없고, 서버 전용 함수는 브라우저가 부를 수 없다", async () => {
  await send(token2, "user-other", "대파 9단", "2026-12-20 20:00");
  db.rpc(B, "kakao_assign_sender", { p_sender: senderId("user-other"), p_client: "남의식당" });
  const r = await auto({ tokenHash: sha(token2) });
  assert.equal(r.processed, 1);
  const [mine] = db.rpc(B, "auto_results");
  assert.equal(mine.order_key, "남의식당|2026-12-20 20:00");
  // 유통사 2의 사전에는 '대파'가 한빛전용품목의 별칭이다. 유통사 1의 사전(대파 V001)이 섞이지 않았다.
  assert.deepEqual([mine.lines, mine.pending_lines], [1, 0]);
  assert.ok(db.rpc(A, "auto_results").every((x) => !x.order_key.startsWith("남의식당")));
  assert.equal(db.rpc(B, "auto_status").done, 1);
  // RLS: 표를 직접 읽어도 자기 유통사 행만 보인다. 직접 쓰기는 전부 거부.
  assert.equal(Number(db.asUser(B, "select count(*) from public.auto_orders")), 1);
  assert.equal(Number(db.asUser(B, "select count(*) from public.auto_orders where org_id = :'o'::uuid", { o: org1 })), 0);
  assert.equal(Number(db.asUser(C, "select count(*) from public.auto_orders")), 0);
  assert.equal(Number(db.asUser(B, "select count(*) from public.auto_state where org_id = :'o'::uuid", { o: org1 })), 0);
  expectPgError(() => db.asUser(B, "update public.auto_orders set status = 'done'"), "42501");
  expectPgError(() => db.asUser(B, "delete from public.auto_orders"), "42501");
  expectPgError(() => db.asUser(B, "insert into public.auto_state (org_id) values (:'o'::uuid)", { o: org1 }), "42501");
  expectPgError(() => db.asAnon("select count(*) from public.auto_orders"), "42501");
  // 서버 전용 함수: 로그인한 사용자도, 로그인하지 않은 사람도 부를 수 없다
  const lease = crypto.randomUUID();
  for (const [fn, args] of [["auto_begin", { p_user: A }], ["auto_begin", { p_token_hash: sha(token1) }], ["auto_context", { p_org: org1, p_lease: lease }],
    ["auto_plan", { p_org: org1, p_lease: lease, p_orders: [] }], ["auto_hold", { p_org: org1, p_lease: lease }], ["auto_save_order", { p_org: org1, p_lease: lease, p_row: {} }], ["auto_finish", { p_org: org1, p_lease: lease }],
    ["ai_begin_auto", { p_org: org1, p_limit: 500 }], ["ai_finish_call2", { p_id: 1, p_ok: true }]]) {
    expectPgError(() => db.rpc(B, fn, args), "42501");
    expectPgError(() => db.rpcAnon(fn, args), "42501");
  }
  for (const fn of ["auto_status", "auto_results", "auto_retry", "auto_skip_failed", "ai_usage_summary"]) {
    expectPgError(() => db.rpcAnon(fn), "42501");
    expectPgError(() => db.rpc(C, fn), "no_org");
  }
  // 모르는 토큰·소속 없는 사용자는 아무것도 처리하지 못한다
  assert.deepEqual([(await auto({ tokenHash: "0".repeat(64) })).reason, (await auto({ userId: C })).reason, (await auto({})).reason], ["no_org", "no_org", "no_org"]);
  // 다시 처리·넘기기는 자기 유통사 것만 건드린다
  const before = db.admin("select string_agg(status, ',' order by id) from public.auto_orders where org_id = :'o'::uuid", { o: org1 });
  db.rpc(B, "auto_skip_failed"); db.rpc(B, "auto_retry");
  assert.equal(db.admin("select string_agg(status, ',' order by id) from public.auto_orders where org_id = :'o'::uuid", { o: org1 }), before);
});

test("꺼 두면(ORDERNOTE_AUTO=off) 처리하지 않는다 · 받은 글이 지워지면 결과도 같이 지워진다", async () => {
  const off = await auto({ userId: A }, { env: { ORDERNOTE_AUTO: "off" } });
  assert.deepEqual([off.ok, off.reason], [false, "disabled"]);
  // 발신자 삭제(대표): 그 발신자의 받은 글과, 그 글에서 나온 처리 결과가 같이 지워진다
  const ondal = senderId("user-ondal");
  const had = count("public.auto_orders a where a.org_id = :'o'::uuid and exists (select 1 from public.kakao_messages m where m.sender_id = :'s'::bigint and m.id = any (a.message_ids))", { o: org1, s: ondal });
  assert.ok(had >= 3);
  const total = count("public.auto_orders where org_id = :'o'::uuid", { o: org1 });
  db.rpc(A, "kakao_forget_sender", { p_sender: ondal });
  assert.equal(count("public.auto_orders where org_id = :'o'::uuid", { o: org1 }), total - had);
  assert.equal(count("public.auto_orders where client_name = '온달고깃집'"), 0);
  // 유통사 삭제: 전부 지워진다
  db.rpc(B, "delete_org", { p_confirm: "한빛식자재" });
  assert.equal(count("public.auto_orders where org_id = :'o'::uuid", { o: org2 }) + count("public.auto_state where org_id = :'o'::uuid", { o: org2 }), 0);
});

test("묶기만 따로: 거래처 미지정·차단된 발신자의 글은 대상이 아니고, 같은 분에 온 글·사진은 화면과 같은 키를 받는다", () => {
  const b = buildOrders({
    workspace: Store.splitWorkspace(ws1).durable, session: {}, today: "2026-12-20",
    messages: [
      { id: 1, sender_id: 7, at: "2026-12-20 20:05", body: "대파 2단", kind: "text" },
      { id: 2, sender_id: 7, at: "2026-12-20 20:05", body: "", kind: "photo" },
      { id: 3, sender_id: 8, at: "2026-12-20 20:06", body: "무 1개", kind: "text" },
      { id: 4, sender_id: 9, at: "2026-12-20 20:07", body: "[다른식당] [2026-12-20 20:07]\n---\n감자 1박스", kind: "text" },
      { id: 5, sender_id: 7, at: "bad", body: "양파", kind: "text" },
    ],
    senders: [{ id: 7, client_name: "가람식당" }, { id: 8, client_name: null }, { id: 9, client_name: "우물가칼국수" }],
  });
  assert.deepEqual(b.unassignedIds, [3]);
  assert.deepEqual(b.ignoredIds, [5]);
  assert.deepEqual(b.targets.map((o) => [o.key, o.거래처, o.본문, o.messageIds, o.납품일기본]), [
    ["가람식당|2026-12-20 20:05", "가람식당", "대파 2단", [1], "2026-12-21"],
    ["가람식당|2026-12-20 20:05|2", "가람식당", "(사진)", [2], "2026-12-21"],
    ["우물가칼국수|2026-12-20 20:07", "우물가칼국수", "[다른식당] [2026-12-20 20:07]\n ---\n감자 1박스", [4], "2026-12-21"],
  ], "받은 글 안의 머리줄·구분선은 다른 거래처의 주문으로 읽히지 않는다");
});
