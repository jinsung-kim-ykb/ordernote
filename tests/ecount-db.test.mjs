// 이카운트 직접 입력(4단계)의 DB 구조·RLS·RPC 테스트: node --test tests/ecount-db.test.mjs
// 일반 PostgreSQL 에 마이그레이션을 적용해 확인한다(접속 주소는 tests/lib/pg.mjs). 실제 Supabase·이카운트에는 접속하지 않는다.
//  - 연결 설정: 대표만 바꾼다. 인증키 표는 브라우저 역할이 조회조차 못 한다. 화면에 주는 값에 암호문이 없다
//  - 격리: 유통사 A 계정으로 유통사 B 의 연결·전송 기록을 보거나 쓸 수 없다. 서버 전용 함수는 브라우저 역할이 부르지 못한다
//  - 호출 간격(Zone·로그인·저장), 이어진 오류 3번이면 멈춤, 사람이 다시 켬
//  - 전송: 순번이 같을 때만 자리를 준다(동시에 두 번 눌러도 한 번만), 다른 전송 중이면 거절, 끊긴 전송은 '알 수 없음'으로 남는다
//  - 연결을 지우면 인증키도, 유통사를 지우면 전송 기록도 지워진다
import test from "node:test";
import assert from "node:assert/strict";
import { createTestDb, expectPgError } from "./lib/pg.mjs";

const db = createTestDb();
test.after(() => db.drop());

const count = (sql, vars) => Number(db.admin(`select count(*) from ${sql}`, vars));
const one = (sql, vars) => db.admin(sql, vars);
const svc = (fn, args) => db.rpcService(fn, args);

// 유통사 1: 대표 A + 직원 A2 / 유통사 2: 대표 B / 소속 없는 C
const A = db.addUser("a@one.test"), A2 = db.addUser("a2@one.test"), B = db.addUser("b@two.test"), C = db.addUser("c@none.test");
const org1 = db.rpc(A, "create_org", { p_name: "새벽들유통", p_display_name: "김대표" }).org.id;
const org2 = db.rpc(B, "create_org", { p_name: "한빛식자재", p_display_name: "박대표" }).org.id;
db.rpc(A2, "join_org", { p_code: db.rpc(A, "create_invite").code, p_display_name: "이담당" });

// 한눈에 가짜인 값들. 암호문 자리에는 서버 함수가 만든 것과 길이만 비슷한 글을 넣는다(이 테스트는 암호화를 다루지 않는다).
const CIPHER_A = "v1.fake-cipher-for-org-one.AAAAAAAAAAAAAAAAAAAAAAAA", CIPHER_B = "v1.fake-cipher-for-org-two.BBBBBBBBBBBBBBBBBBBBBBBB";
const save = (user, extra = {}) => svc("ecount_save_connection", { p_user: user, p_com_code: "600001", p_user_id: "FAKE_USER", p_env: "test", p_item_code_mode: "erp", p_key_cipher: CIPHER_A, p_key_tail: "ab12", ...extra });
const slip = (client, lines = [{ code: "V001", prod_cd: "E-V001", name: "대파", spec: "1단", qty: "2", note: "대파 2단" }], extra = {}) =>
  ({ date: "2026-12-21", client, client_code: "C-0001", kind: "new", lines, ...extra });
const seq = (user) => svc("ecount_context", { p_user: user }).connection.seq;

test("연결 설정: 대표만 저장한다. 처음에는 인증키가 있어야 하고, 기본은 테스트 서버다", () => {
  const s0 = db.rpc(A2, "ecount_settings");
  assert.deepEqual([s0.connected, s0.env, s0.is_owner, s0.halted, s0.unknown], [false, null, false, false, 0]);
  expectPgError(() => db.rpc(C, "ecount_settings"), "no_org");
  assert.deepEqual(save(A2), { ok: false, reason: "owner_only" });
  assert.deepEqual(save(C), { ok: false, reason: "no_org" });
  assert.deepEqual(save(A, { p_key_cipher: null }), { ok: false, reason: "key_required" });
  for (const bad of [{ p_com_code: "" }, { p_com_code: "6000 01" }, { p_com_code: "a".repeat(21) }, { p_user_id: "" }, { p_user_id: "x".repeat(61) }, { p_env: "live" }, { p_item_code_mode: "guess" }, { p_key_cipher: "short" }, { p_key_tail: "12345" }])
    assert.deepEqual(save(A, bad), { ok: false, reason: "invalid_input" }, JSON.stringify(bad));
  assert.equal(count("public.ecount_connections"), 0);
  const r = svc("ecount_save_connection", { p_user: A, p_com_code: " 600001 ", p_user_id: "FAKE_USER", p_key_cipher: CIPHER_A, p_key_tail: "ab12" });
  assert.equal(r.ok, true);
  assert.deepEqual([r.settings.connected, r.settings.env, r.settings.item_code_mode, r.settings.com_code, r.settings.user_id, r.settings.key_tail, r.settings.test_ok, r.settings.has_session],
    [true, "test", "erp", "600001", "FAKE_USER", "ab12", null, false], "env 를 주지 않으면 테스트 서버");
  // 직원에게는 연결됐다는 것과 어느 서버인지만 보인다
  const m = db.rpc(A2, "ecount_settings");
  assert.deepEqual([m.connected, m.env, m.com_code, m.user_id, m.key_tail, m.is_owner], [true, "test", null, null, null, false]);
  // 화면에 주는 값 어디에도 암호문이 없다
  for (const u of [A, A2]) assert.ok(!JSON.stringify(db.rpc(u, "ecount_settings")).includes("fake-cipher"));
  assert.ok(!JSON.stringify(r).includes("fake-cipher"));
});

test("인증키 표와 연결 표는 브라우저 역할이 조회조차 못 한다. 서버 전용 함수도 부르지 못한다", () => {
  for (const t of ["ecount_secrets", "ecount_connections"]) {
    expectPgError(() => db.asUser(A, `select * from public.${t}`), "42501");
    expectPgError(() => db.asUser(B, `select * from public.${t}`), "42501");
    expectPgError(() => db.asAnon(`select * from public.${t}`), "42501");
    expectPgError(() => db.asUser(A, `update public.${t} set org_id = org_id`), "42501");
    expectPgError(() => db.asUser(A, `delete from public.${t}`), "42501");
  }
  expectPgError(() => db.asUser(A, "insert into public.ecount_slips (org_id, env, batch_id, io_date, client_name, client_code, lines, line_count) values (app_private.current_org(), 'test', gen_random_uuid(), now(), 'x', 'y', '[]', 1)"), "42501");
  expectPgError(() => db.asUser(A, "select app_private.ecount_settings_json(app_private.current_org(), true)"), "42501");
  for (const [fn, args] of [
    ["ecount_context", { p_user: A }], ["ecount_save_connection", { p_user: A, p_com_code: "1", p_user_id: "u", p_key_cipher: CIPHER_B }],
    ["ecount_claim_call", { p_org: org1, p_kind: "login", p_gap_seconds: 0 }], ["ecount_note_call", { p_org: org1, p_kind: "login", p_ok: true }],
    ["ecount_note_test", { p_org: org1, p_ok: true }], ["ecount_begin_send", { p_user: A, p_seq: 0, p_slips: [] }],
    ["ecount_hold", { p_org: org1, p_lease: org1 }], ["ecount_finish_send", { p_org: org1, p_batch: org1, p_lease: org1, p_results: [] }],
  ]) {
    expectPgError(() => db.rpc(A, fn, args), "42501");
    expectPgError(() => db.rpcAnon(fn, args), "42501");
  }
  for (const fn of ["ecount_settings", "ecount_history", "ecount_disconnect", "ecount_resume"]) expectPgError(() => db.rpcAnon(fn), /42501|not_authenticated/);
});

test("격리: 유통사 2 는 유통사 1 의 연결을 쓰거나 볼 수 없다", () => {
  assert.equal(db.rpc(B, "ecount_settings").connected, false);
  const ctxB = svc("ecount_context", { p_user: B, p_with_data: true, p_dates: ["2026-12-21"] });
  assert.deepEqual([ctxB.ok, ctxB.org_id, ctxB.connection, ctxB.priors], [true, org2, null, []], "서버 함수도 로그인 사용자의 유통사 것만 받는다");
  assert.deepEqual(svc("ecount_begin_send", { p_user: B, p_seq: 0, p_slips: [slip("가람식당")] }), { ok: false, reason: "not_connected" });
  assert.deepEqual(svc("ecount_context", { p_user: C }), { ok: false, reason: "no_org" });
  const ctxA = svc("ecount_context", { p_user: A2 });
  assert.deepEqual([ctxA.org_id, ctxA.role, ctxA.name, ctxA.connection.key_cipher, ctxA.connection.session_cipher, ctxA.connection.busy], [org1, "member", "이담당", CIPHER_A, null, false]);
  assert.ok(Number.isSafeInteger(ctxA.connection.seq) && ctxA.connection.seq > 1e12, "순번은 지금 시각에서 시작한다(연결을 다시 만들어도 예전 순번과 겹치지 않게)");
  // 유통사 2 가 자기 연결을 만들어도 서로 섞이지 않는다
  assert.equal(save(B, { p_com_code: "700002", p_key_cipher: CIPHER_B, p_key_tail: "zz99", p_env: "prod" }).ok, true);
  assert.deepEqual([svc("ecount_context", { p_user: A }).connection.com_code, svc("ecount_context", { p_user: B }).connection.com_code], ["600001", "700002"]);
  assert.deepEqual([svc("ecount_context", { p_user: A }).connection.key_cipher, svc("ecount_context", { p_user: B }).connection.key_cipher], [CIPHER_A, CIPHER_B]);
});

test("호출 간격: 같은 종류를 정해 둔 간격 안에 또 부르지 못한다. 로그인에 성공하면 세션을 저장하고 다시 쓴다", () => {
  assert.deepEqual(svc("ecount_claim_call", { p_org: org1, p_kind: "zone", p_gap_seconds: 600 }), { ok: true });
  const w = svc("ecount_claim_call", { p_org: org1, p_kind: "zone", p_gap_seconds: 600 });
  assert.deepEqual([w.ok, w.reason, w.wait_s > 590 && w.wait_s <= 600], [false, "wait", true]);
  assert.deepEqual(svc("ecount_claim_call", { p_org: org1, p_kind: "login", p_gap_seconds: 600 }), { ok: true }, "종류마다 따로 센다");
  assert.equal(svc("ecount_claim_call", { p_org: org1, p_kind: "login", p_gap_seconds: 600 }).reason, "wait");
  assert.deepEqual(svc("ecount_claim_call", { p_org: org1, p_kind: "login", p_gap_seconds: 0 }), { ok: true });
  assert.deepEqual(svc("ecount_claim_call", { p_org: org2, p_kind: "login", p_gap_seconds: 600 }), { ok: true }, "유통사마다 따로 센다");
  assert.equal(svc("ecount_claim_call", { p_org: org1, p_kind: "delete", p_gap_seconds: 0 }).reason, "invalid_input");
  // Zone · 로그인 성공을 적는다
  assert.deepEqual(svc("ecount_note_call", { p_org: org1, p_kind: "zone", p_ok: true, p_http: 200, p_ms: 12, p_patch: { zone: "CC" } }), { ok: true, errors: 0, halted: false });
  svc("ecount_note_call", { p_org: org1, p_kind: "zone", p_ok: true, p_patch: { zone: "evil.example.com/" } });
  assert.equal(svc("ecount_context", { p_user: A }).connection.zone, "CC", "Zone 은 영문·숫자만 받는다(주소에 들어가는 값)");
  svc("ecount_note_call", { p_org: org1, p_kind: "login", p_ok: true, p_patch: { session_cipher: "v1.fake-session-cipher.SSSSSSSS", test: true }, p_user: A });
  const c = svc("ecount_context", { p_user: A }).connection;
  assert.deepEqual([c.session_cipher, c.session_age_s >= 0 && c.session_age_s < 30, c.login_age_s >= 0], ["v1.fake-session-cipher.SSSSSSSS", true, true]);
  const s = db.rpc(A, "ecount_settings");
  assert.deepEqual([s.test_ok, s.test_error, s.has_session, !!s.tested_at], [true, null, true, true]);
  assert.ok(!JSON.stringify(s).includes("fake-session"), "SESSION_ID 의 암호문도 화면에 가지 않는다");
  // 품목코드 쓰는 방법만 바꾸면 세션은 그대로, 인증키·회사코드·서버를 바꾸면 세션과 시험 결과를 지운다
  assert.equal(save(A, { p_key_cipher: null, p_item_code_mode: "item" }).settings.has_session, true);
  assert.equal(svc("ecount_context", { p_user: A }).connection.key_cipher, CIPHER_A, "키를 주지 않으면 저장된 키를 그대로 둔다");
  const changed = save(A, { p_key_cipher: "v1.fake-cipher-new-key.CCCCCCCCCCCCCCCCCCCCCCCC", p_key_tail: "cd34" }).settings;
  assert.deepEqual([changed.has_session, changed.test_ok, changed.key_tail, changed.item_code_mode], [false, null, "cd34", "erp"]);
  assert.equal(svc("ecount_context", { p_user: A }).connection.session_cipher, null);
  assert.equal(svc("ecount_context", { p_user: A }).connection.zone, "CC", "회사코드·서버가 그대로면 Zone 은 다시 쓴다");
  assert.equal(save(A, { p_key_cipher: null, p_env: "prod" }).settings.env, "prod");
  assert.equal(svc("ecount_context", { p_user: A }).connection.zone, null, "서버를 바꾸면 Zone 도 다시 묻는다");
  assert.equal(svc("ecount_claim_call", { p_org: org1, p_kind: "zone", p_gap_seconds: 600 }).reason, "wait", "설정을 바꿔도 호출 간격은 그대로 지킨다");
  save(A, { p_key_cipher: CIPHER_A, p_env: "test" });
});

test("오류가 3번 이어지면 멈춘다. 성공하면 다시 0부터 센다. 사람이 다시 켠다", () => {
  const note = (ok, error) => svc("ecount_note_call", { p_org: org1, p_kind: "save", p_ok: ok, p_error: error, p_http: ok ? 200 : 500 });
  assert.deepEqual([note(false, "upstream_error").errors, note(false, "upstream_error").errors], [1, 2]);
  assert.deepEqual(note(true), { ok: true, errors: 0, halted: false });
  assert.deepEqual([note(false, "rate_limited").halted, note(false, "rate_limited").halted], [false, false]);
  assert.deepEqual(note(false, "no_response"), { ok: true, errors: 3, halted: true });
  const s = db.rpc(A2, "ecount_settings");
  assert.deepEqual([s.halted, s.halt_reason, s.errors, s.max_errors, s.errors_last_hour], [true, "no_response", 3, 3, 5]);
  assert.equal(svc("ecount_claim_call", { p_org: org1, p_kind: "login", p_gap_seconds: 0 }).reason, "halted");
  assert.deepEqual(svc("ecount_begin_send", { p_user: A, p_seq: seq(A), p_slips: [slip("가람식당")], p_gap_seconds: 0 }), { ok: false, reason: "halted" });
  assert.equal(db.rpc(B, "ecount_resume").halted, false);
  assert.equal(db.rpc(A, "ecount_settings").halted, true, "다른 유통사가 풀 수 없다");
  const r = db.rpc(A2, "ecount_resume");
  assert.deepEqual([r.halted, r.errors, r.halt_reason], [false, 0, null]);
  assert.equal(count("public.ecount_calls where org_id = :'o'::uuid and not ok", { o: org1 }), 5, "호출 기록은 남는다");
  assert.ok(!/cipher|FAKE_USER/.test(one("select coalesce(json_agg(c), '[]')::text from public.ecount_calls c")), "호출 기록에는 인증 정보가 없다");
});

let batch1 = null;
test("전송 시작: 순번이 같을 때만 자리를 준다 — 동시에 두 번 눌러도 한 번만 들어간다", () => {
  const s0 = seq(A);
  for (const bad of [null, [], [slip("가람식당", [])], [slip("", undefined)], [slip("가람식당", undefined, { date: "12/21" })], [slip("가람식당", undefined, { client_code: "" })], [slip("가람식당", undefined, { kind: "resend" })],
    [slip("가람식당", Array.from({ length: 301 }, () => ({ code: "V001", qty: "1" })))]])
    assert.deepEqual(svc("ecount_begin_send", { p_user: A, p_seq: s0, p_slips: bad, p_gap_seconds: 0 }), { ok: false, reason: "invalid_input" }, JSON.stringify(bad).slice(0, 80));
  assert.equal(count("public.ecount_slips"), 0, "거절된 요청은 아무 행도 남기지 않는다");
  assert.deepEqual(svc("ecount_begin_send", { p_user: A, p_seq: s0 + 5, p_slips: [slip("가람식당")], p_gap_seconds: 0 }), { ok: false, reason: "stale" });
  const b = svc("ecount_begin_send", { p_user: A2, p_seq: s0, p_slips: [slip("가람식당"), slip("모퉁이국밥", undefined, { client_code: "00123", kind: "added" })], p_gap_seconds: 0 });
  assert.deepEqual([b.ok, b.org_id, b.env, b.ids.length], [true, org1, "test", 2]);
  batch1 = b;
  const rows = JSON.parse(one("select json_agg(s order by s.id)::text from public.ecount_slips s"));
  assert.deepEqual(rows.map((r) => [r.org_id, r.env, r.batch_id, r.io_date, r.client_name, r.client_code, r.kind, r.line_count, r.status, r.sent_by, r.sent_by_name]),
    [[org1, "test", b.batch_id, "2026-12-21", "가람식당", "C-0001", "new", 1, "sending", A2, "이담당"], [org1, "test", b.batch_id, "2026-12-21", "모퉁이국밥", "00123", "added", 1, "sending", A2, "이담당"]]);
  // 같은 순번으로 한 번 더(다른 창이 동시에 누른 경우): 자리를 주지 않는다
  assert.deepEqual(svc("ecount_begin_send", { p_user: A, p_seq: s0, p_slips: [slip("가람식당")], p_gap_seconds: 0 }), { ok: false, reason: "busy" });
  assert.equal(count("public.ecount_slips"), 2);
  // 보내는 중인 것도 "이미 보낸 것"으로 계획에 들어온다
  const ctx = svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-21"] });
  assert.deepEqual([ctx.connection.busy, ctx.connection.seq, ctx.priors.map((p) => [p.client, p.status, p.lines[0].code])], [true, s0 + 1, [["가람식당", "sending", "V001"], ["모퉁이국밥", "sending", "V001"]]]);
  assert.deepEqual(svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-22"] }).priors, [], "다른 날짜의 것은 주지 않는다");
  assert.equal(svc("ecount_hold", { p_org: org1, p_lease: b.lease, p_seconds: 120 }), true);
  assert.equal(svc("ecount_hold", { p_org: org1, p_lease: org1, p_seconds: 120 }), false);
});

test("전송 끝: 전표마다 결과를 적고 자리를 내놓는다. 저장 호출 간격을 지킨다", () => {
  assert.deepEqual(svc("ecount_finish_send", { p_org: org1, p_batch: batch1.batch_id, p_lease: batch1.lease, p_results: [{ id: batch1.ids[0], status: "sent", slip_no: "20261221-1" }, { id: batch1.ids[1], status: "failed", error: "rejected", detail: "거래처코드가 없습니다" }] }), { ok: true, applied: 2 });
  assert.deepEqual(JSON.parse(one("select json_agg(json_build_array(status, slip_no, error, detail) order by id)::text from public.ecount_slips")), [["sent", "20261221-1", null, null], ["failed", null, "rejected", "거래처코드가 없습니다"]]);
  // 한 번 더 불러도(늦게 도착한 중복) 끝난 행은 고치지 않는다
  assert.equal(svc("ecount_finish_send", { p_org: org1, p_batch: batch1.batch_id, p_lease: batch1.lease, p_results: [{ id: batch1.ids[0], status: "failed", error: "late" }] }).applied, 0);
  assert.equal(svc("ecount_finish_send", { p_org: org2, p_batch: batch1.batch_id, p_lease: batch1.lease, p_results: [{ id: batch1.ids[1], status: "sent" }] }).applied, 0, "다른 유통사의 행은 고치지 못한다");
  assert.equal(svc("ecount_finish_send", { p_org: org1, p_batch: batch1.batch_id, p_lease: batch1.lease, p_results: [{ id: batch1.ids[1], status: "done" }] }).reason, "invalid_input");
  const c = svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-21"] });
  assert.deepEqual([c.connection.busy, c.priors.map((p) => [p.client, p.status, p.slip_no])], [false, [["가람식당", "sent", "20261221-1"]]], "실패한 전표는 '이미 보낸 것'에 들지 않는다 → 다시 보낼 수 있다");
  // 저장 호출 간격
  const w = svc("ecount_begin_send", { p_user: A, p_seq: c.connection.seq, p_slips: [slip("모퉁이국밥")], p_gap_seconds: 10 });
  assert.deepEqual([w.ok, w.reason, w.wait_s >= 1 && w.wait_s <= 10], [false, "wait", true]);
  assert.equal(count("public.ecount_slips"), 2);
});

test("끊긴 전송: 자리표가 끝났는데 '보내는 중'으로 남은 전표는 '보냈는지 알 수 없음'이 된다 — 다시 보내지 않고 사람이 확인한다", () => {
  const b = svc("ecount_begin_send", { p_user: A, p_seq: seq(A), p_slips: [slip("모퉁이국밥", undefined, { client_code: "00123" }), slip("솔밭분식")], p_gap_seconds: 0, p_lease_seconds: 10 });
  assert.equal(b.ok, true);
  db.admin("update public.ecount_connections set lease_until = now() - interval '1 second' where org_id = :'o'::uuid", { o: org1 });      // 함수가 응답 없이 죽은 뒤 시간이 지났다
  const c = svc("ecount_context", { p_user: A2, p_with_data: true, p_dates: ["2026-12-21"] });
  assert.deepEqual([c.connection.busy, c.priors.map((p) => [p.client, p.status])], [false, [["가람식당", "sent"], ["모퉁이국밥", "unknown"], ["솔밭분식", "unknown"]]]);
  assert.equal(db.rpc(A2, "ecount_settings").unknown, 2);
  // 늦게라도 이카운트의 확실한 결과가 오면(사람이 확인하기 전) 그 결과로 고친다
  assert.equal(svc("ecount_finish_send", { p_org: org1, p_batch: b.batch_id, p_lease: b.lease, p_results: [{ id: b.ids[1], status: "sent", slip_no: "20261221-7" }] }).applied, 1);
  // 사람이 확인: 다른 유통사는 못 한다. 전표가 없다고 하면 없던 일(void)이 되어 다시 보낼 수 있다
  expectPgError(() => db.rpc(B, "ecount_resolve_unknown", { p_id: b.ids[0], p_exists: true }), "slip_not_found");
  expectPgError(() => db.rpc(A, "ecount_resolve_unknown", { p_id: b.ids[1], p_exists: true }), "slip_not_found");     // 이미 '보냄'
  const before = seq(A);
  assert.deepEqual(db.rpc(A2, "ecount_resolve_unknown", { p_id: b.ids[0], p_exists: false }), { ok: true });
  assert.equal(seq(A), before + 1, "사람이 고치면 순번이 올라 그 전에 세운 계획은 쓸 수 없다");
  assert.deepEqual(JSON.parse(one("select json_build_array(status, resolved_by, resolved_by_name, slip_no)::text from public.ecount_slips where id = :'i'::bigint", { i: b.ids[0] })), ["void", A2, "이담당", null]);
  assert.deepEqual(svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-21"] }).priors.map((p) => p.client), ["가람식당", "솔밭분식"]);
  assert.equal(svc("ecount_finish_send", { p_org: org1, p_batch: b.batch_id, p_lease: b.lease, p_results: [{ id: b.ids[0], status: "sent" }] }).applied, 0, "사람이 확인한 뒤에는 늦은 결과가 덮지 못한다");
});

test("전송 이력: 자기 유통사 것만, 최근 것부터. 누가 언제 몇 건, 전표번호", () => {
  const h = db.rpc(A2, "ecount_history");
  assert.deepEqual(h.map((b) => [b.env, b.by, b.sent, b.failed, b.unknown, b.void, b.lines, b.slips.map((s) => [s.client, s.status, s.slip_no])]), [
    ["test", "김대표", 1, 0, 0, 1, 1, [["모퉁이국밥", "void", null], ["솔밭분식", "sent", "20261221-7"]]],
    ["test", "이담당", 1, 1, 0, 0, 1, [["가람식당", "sent", "20261221-1"], ["모퉁이국밥", "failed", null]]],
  ]);
  assert.deepEqual(db.rpc(B, "ecount_history"), []);
  assert.equal(db.asUser(B, "select count(*) from public.ecount_slips"), "0", "RLS: 다른 유통사의 전송 기록은 보이지 않는다");
  assert.equal(db.asUser(B, "select count(*) from public.ecount_calls"), "0");
  assert.equal(db.asUser(A2, "select count(*) from public.ecount_slips"), "4");
  expectPgError(() => db.rpc(C, "ecount_history"), "no_org");
});

test("연결을 지우면 인증키도 지워진다(대표만). 유통사를 지우면 전송 기록·호출 기록도 지워진다", () => {
  expectPgError(() => db.rpc(A2, "ecount_disconnect"), "owner_only");
  const oldSeq = seq(A);
  const b = svc("ecount_begin_send", { p_user: A, p_seq: oldSeq, p_slips: [slip("온달고깃집")], p_gap_seconds: 0 });     // 보내는 중에 연결을 지운 경우
  assert.equal(b.ok, true);
  assert.equal(db.rpc(A, "ecount_disconnect").connected, false);
  assert.deepEqual([count("public.ecount_connections where org_id = :'o'::uuid", { o: org1 }), count("public.ecount_secrets where org_id = :'o'::uuid", { o: org1 })], [0, 0]);
  assert.equal(count("public.ecount_secrets"), 1, "다른 유통사의 인증키는 그대로");
  assert.equal(one("select status from public.ecount_slips where id = :'i'::bigint", { i: b.ids[0] }), "unknown", "보내는 중이던 것은 '알 수 없음'으로 남는다");
  assert.equal(count("public.ecount_slips where org_id = :'o'::uuid", { o: org1 }), 5, "전송 기록은 연결을 지워도 남는다");
  assert.deepEqual(svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-21"] }).connection, null);
  // 다시 연결하면 예전 기록이 '이미 보낸 것'으로 살아 있다
  assert.equal(save(A).ok, true);
  assert.deepEqual(svc("ecount_context", { p_user: A, p_with_data: true, p_dates: ["2026-12-21"] }).priors.map((p) => [p.client, p.status]), [["가람식당", "sent"], ["솔밭분식", "sent"], ["온달고깃집", "unknown"]]);
  assert.ok(seq(A) > oldSeq + 1, "다시 만든 연결의 순번은 예전 순번보다 크다");
  assert.deepEqual(svc("ecount_begin_send", { p_user: A, p_seq: oldSeq + 1, p_slips: [slip("가람식당")], p_gap_seconds: 0 }), { ok: false, reason: "stale" }, "연결을 지우기 전에 세운 계획은 통과하지 못한다");
  db.rpc(A, "delete_org", { p_confirm: "새벽들유통" });
  for (const t of ["ecount_connections", "ecount_secrets", "ecount_slips", "ecount_calls"]) assert.equal(count(`public.${t} where org_id = :'o'::uuid`, { o: org1 }), 0, t);
  assert.equal(count("public.ecount_connections"), 1, "다른 유통사의 연결은 그대로");
});
