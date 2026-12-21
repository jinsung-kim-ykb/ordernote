// 확인서 알림톡(5단계)의 DB 구조·RLS·RPC 테스트: node --test tests/notify-db.test.mjs
// 일반 PostgreSQL 에 마이그레이션을 적용해 확인한다(접속 주소는 tests/lib/pg.mjs). 실제 Supabase·솔라피에는 접속하지 않는다.
//  - 연결 설정: 대표만 바꾼다. 키 표는 브라우저 역할이 조회조차 못 한다. 화면에 주는 값에 암호문이 없다
//  - 격리: 유통사 A 계정으로 유통사 B 의 연결·발송 기록을 보거나 쓸 수 없다. 서버 전용 함수는 브라우저 역할이 부르지 못한다
//  - 발송: 순번이 같을 때만 자리를 준다, 다른 발송 중이면 거절, 같은 확인서(지문)는 한 번만("다시 보내기"만 예외), 하루 상한, 시험 발송은 대표만·하루 횟수 제한
//  - 이어진 오류 3번이면 멈춤, 끊긴 발송은 '알 수 없음'으로 남는다(다시 보낼 수 없다), 사람이 확인한 뒤에만 정리된다
//  - 연결을 지우면 키도, 유통사를 지우면 발송 기록도 지워진다. 보관 기간이 지난 기록은 지워진다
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
const KEY_A = "v1.fake-key-cipher-org-one.AAAAAAAAAAAAAAAAAAAAAAAA", SEC_A = "v1.fake-secret-cipher-org-one.AAAAAAAAAAAAAAAAAAAA";
const KEY_B = "v1.fake-key-cipher-org-two.BBBBBBBBBBBBBBBBBBBBBBBB", SEC_B = "v1.fake-secret-cipher-org-two.BBBBBBBBBBBBBBBBBBBB";
const TEMPLATE = "#{거래처명}님, 주문 내용을 안내드립니다.\n#{주문내용}";
const save = (user, extra = {}) => svc("notify_save_connection", { p_user: user, p_pf_id: "PF-FAKE-0001", p_template_id: "TPL-FAKE-0001", p_sender_no: "", p_template_text: TEMPLATE,
  p_variables: { 거래처명: "client", 주문내용: "body" }, p_daily_limit: 500, p_key_cipher: KEY_A, p_key_tail: "ab12", p_secret_cipher: SEC_A, ...extra });
const fp = (n) => String(n).padStart(64, "0").replace(/[^0-9a-f]/g, "0");
const msg = (client, n, extra = {}) => ({ client, date: "2026-12-22", kind: "full", part_no: 1, part_count: 1, fingerprint: fp(n), basis: { [`${client}|k`]: "ok" }, body: `${client}님, 주문 내용을 안내드립니다.\n대파 2단`, phone_tail: "0001", ...extra });
const seq = (user) => svc("notify_context", { p_user: user }).connection.seq;
const begin = (user, messages, purpose = "confirm", s = seq(user)) => svc("notify_begin_send", { p_user: user, p_seq: s, p_purpose: purpose, p_messages: messages });
const note = (b, id, status, extra = {}) => svc("notify_note_result", { p_org: b.org_id, p_batch: b.batch_id, p_lease: b.lease, p_result: { id, status, ...extra }, p_user: A });
const finish = (b, skipped = []) => svc("notify_finish_send", { p_org: b.org_id, p_batch: b.batch_id, p_lease: b.lease, p_skipped: skipped });
const rows = (org = org1) => JSON.parse(one("select coalesce(json_agg(m order by m.id), '[]')::text from public.notify_messages m where org_id = :'o'::uuid", { o: org }));

test("연결 설정: 대표만 저장한다. 처음에는 키가 있어야 하고, 하루 상한의 기본은 500건이다", () => {
  const s0 = db.rpc(A2, "notify_settings");
  assert.deepEqual([s0.connected, s0.is_owner, s0.halted, s0.unknown, s0.daily_limit, s0.used_today], [false, false, false, 0, 500, 0]);
  expectPgError(() => db.rpc(C, "notify_settings"), "no_org");
  assert.deepEqual(save(A2), { ok: false, reason: "owner_only" });
  assert.deepEqual(save(C), { ok: false, reason: "no_org" });
  assert.deepEqual(save(A, { p_key_cipher: null, p_secret_cipher: null }), { ok: false, reason: "key_required" });
  for (const bad of [{ p_pf_id: "" }, { p_pf_id: "PF 1" }, { p_pf_id: "p".repeat(101) }, { p_template_id: "" }, { p_template_id: "T\n1" }, { p_sender_no: "02-930" }, { p_sender_no: "1".repeat(16) },
    { p_template_text: "" }, { p_template_text: "가".repeat(1001) }, { p_variables: ["a"] }, { p_daily_limit: 0 }, { p_daily_limit: 10001 },
    { p_key_cipher: "short" }, { p_secret_cipher: "short" }, { p_secret_cipher: null }, { p_key_cipher: null }, { p_key_tail: "12345" }])
    assert.deepEqual(save(A, bad), { ok: false, reason: "invalid_input" }, JSON.stringify(bad));
  assert.equal(count("public.notify_connections"), 0);
  const r = save(A, { p_pf_id: " PF-FAKE-0001 ", p_daily_limit: null });
  assert.equal(r.ok, true);
  assert.deepEqual([r.settings.connected, r.settings.provider, r.settings.pf_id, r.settings.template_id, r.settings.key_tail, r.settings.daily_limit, r.settings.template_text, r.settings.variables, r.settings.test_ok],
    [true, "solapi", "PF-FAKE-0001", "TPL-FAKE-0001", "ab12", 500, TEMPLATE, { 거래처명: "client", 주문내용: "body" }, null]);
  // 직원에게는 연결됐다는 것과 상한·오늘 보낸 건수만 보인다
  const m = db.rpc(A2, "notify_settings");
  assert.deepEqual([m.connected, m.pf_id, m.template_id, m.key_tail, m.template_text, m.variables, m.sender_no, m.is_owner, m.daily_limit], [true, null, null, null, null, null, null, false, 500]);
  // 화면에 주는 값 어디에도 암호문이 없다
  for (const u of [A, A2]) assert.ok(!/fake-(key|secret)-cipher/.test(JSON.stringify(db.rpc(u, "notify_settings"))));
  assert.ok(!/fake-(key|secret)-cipher/.test(JSON.stringify(r)));
  // 키를 주지 않고 저장하면 저장된 키는 그대로다. 하루 상한은 대표가 바꾼다
  assert.equal(save(A, { p_key_cipher: null, p_secret_cipher: null, p_daily_limit: 300 }).settings.daily_limit, 300);
  assert.deepEqual(JSON.parse(one("select json_build_array(key_cipher, secret_cipher)::text from public.notify_secrets where org_id = :'o'::uuid", { o: org1 })), [KEY_A, SEC_A]);
  assert.equal(save(A, { p_key_cipher: null, p_secret_cipher: null }).settings.daily_limit, 500);
});

test("키 표와 연결 표는 브라우저 역할이 조회조차 못 한다. 서버 전용 함수도 부르지 못한다", () => {
  for (const t of ["notify_secrets", "notify_connections"]) {
    expectPgError(() => db.asUser(A, `select * from public.${t}`), "42501");
    expectPgError(() => db.asUser(B, `select * from public.${t}`), "42501");
    expectPgError(() => db.asAnon(`select * from public.${t}`), "42501");
    expectPgError(() => db.asUser(A, `update public.${t} set org_id = org_id`), "42501");
    expectPgError(() => db.asUser(A, `delete from public.${t}`), "42501");
  }
  expectPgError(() => db.asUser(A, "insert into public.notify_messages (org_id, batch_id, phone_tail, fingerprint, body) values (app_private.current_org(), gen_random_uuid(), '0001', repeat('0', 64), 'x')"), "42501");
  expectPgError(() => db.asUser(A, "update public.notify_messages set status = 'void'"), "42501");
  expectPgError(() => db.asUser(A, "select app_private.notify_settings_json(app_private.current_org(), true)"), "42501");
  for (const [fn, args] of [
    ["notify_context", { p_user: A }], ["notify_save_connection", { p_user: A, p_pf_id: "p", p_template_id: "t", p_sender_no: "", p_template_text: "x", p_variables: {}, p_key_cipher: KEY_B, p_secret_cipher: SEC_B }],
    ["notify_begin_send", { p_user: A, p_seq: 0, p_purpose: "confirm", p_messages: [] }], ["notify_note_result", { p_org: org1, p_batch: org1, p_lease: org1, p_result: {} }],
    ["notify_finish_send", { p_org: org1, p_batch: org1, p_lease: org1, p_skipped: [] }], ["notify_purge_old", {}],
  ]) {
    expectPgError(() => db.rpc(A, fn, args), "42501");
    expectPgError(() => db.rpcAnon(fn, args), "42501");
  }
  for (const fn of ["notify_settings", "notify_history", "notify_disconnect", "notify_resume"]) expectPgError(() => db.rpcAnon(fn), /42501|not_authenticated/);
});

test("격리: 유통사 2 는 유통사 1 의 연결을 쓰거나 볼 수 없다", () => {
  assert.equal(db.rpc(B, "notify_settings").connected, false);
  const ctxB = svc("notify_context", { p_user: B, p_with_data: true, p_date: "2026-12-22" });
  assert.deepEqual([ctxB.ok, ctxB.org_id, ctxB.connection, ctxB.priors], [true, org2, null, []], "서버 함수도 로그인 사용자의 유통사 것만 받는다");
  assert.deepEqual(svc("notify_begin_send", { p_user: B, p_seq: 0, p_purpose: "confirm", p_messages: [msg("가람식당", 1)] }), { ok: false, reason: "not_connected" });
  assert.deepEqual(svc("notify_context", { p_user: C }), { ok: false, reason: "no_org" });
  const ctxA = svc("notify_context", { p_user: A2 });
  assert.deepEqual([ctxA.org_id, ctxA.role, ctxA.name, ctxA.connection.key_cipher, ctxA.connection.secret_cipher, ctxA.connection.busy, ctxA.connection.pf_id], [org1, "member", "이담당", KEY_A, SEC_A, false, "PF-FAKE-0001"]);
  assert.match(ctxA.today, /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(Number.isSafeInteger(ctxA.connection.seq) && ctxA.connection.seq > 1e12, "순번은 지금 시각에서 시작한다");
  assert.equal(save(B, { p_pf_id: "PF-FAKE-0002", p_key_cipher: KEY_B, p_secret_cipher: SEC_B, p_key_tail: "zz99" }).ok, true);
  assert.deepEqual([svc("notify_context", { p_user: A }).connection.pf_id, svc("notify_context", { p_user: B }).connection.pf_id], ["PF-FAKE-0001", "PF-FAKE-0002"]);
  assert.deepEqual([svc("notify_context", { p_user: A }).connection.secret_cipher, svc("notify_context", { p_user: B }).connection.secret_cipher], [SEC_A, SEC_B]);
});

test("발송: '보내는 중'을 먼저 적고, 한 건씩 결과를 적는다. 접수는 접수일 뿐이다. 순번이 다르거나 다른 발송 중이면 자리를 주지 않는다", () => {
  const s = seq(A);
  for (const bad of [[], [msg("가람식당", 1, { fingerprint: "xyz" })], [msg("가람식당", 1, { body: "" })], [msg("가람식당", 1, { body: "가".repeat(1101) })], [msg("가람식당", 1, { phone_tail: "010" })],
    [msg("가람식당", 1, { kind: "test" })], [msg("가람식당", 1, { kind: "weird" })], [msg("", 1)], [msg("가람식당", 1, { date: "내일" })], [msg("가람식당", 1, { part_no: 21 })], [msg("가람식당", 1, { part_no: "x" })], [msg("가람식당", 1, { basis: [] })]])
    assert.deepEqual(begin(A, bad), { ok: false, reason: "invalid_input" }, JSON.stringify(bad).slice(0, 120));
  assert.deepEqual(svc("notify_begin_send", { p_user: A, p_seq: s - 1, p_purpose: "confirm", p_messages: [msg("가람식당", 1)] }), { ok: false, reason: "stale" });
  assert.deepEqual(begin(A, [msg("가람식당", 1)], "weird"), { ok: false, reason: "invalid_input" });
  assert.equal(count("public.notify_messages"), 0, "거절된 요청은 행을 남기지 않는다");
  const b = begin(A2, [msg("가람식당", 1), msg("모퉁이국밥", 2, { phone_tail: "0002" }), msg("솔밭분식", 3)]);
  assert.deepEqual([b.ok, b.ids.length, b.used, b.limit, b.org_id], [true, 3, 3, 500, org1]);
  assert.deepEqual(rows().map((r) => [r.client_name, r.status, r.kind, r.phone_tail, r.sent_by_name, r.delivery_date, r.purpose, r.chars]),
    [["가람식당", "sending", "full", "0001", "이담당", "2026-12-22", "confirm", 27], ["모퉁이국밥", "sending", "full", "0002", "이담당", "2026-12-22", "confirm", 28], ["솔밭분식", "sending", "full", "0001", "이담당", "2026-12-22", "confirm", 27]]);
  // 다른 발송 중: 자리를 주지 않는다. 순번도 달라졌다
  assert.deepEqual(begin(A, [msg("온달고깃집", 4)]), { ok: false, reason: "busy" });
  assert.deepEqual(svc("notify_begin_send", { p_user: A, p_seq: s, p_purpose: "confirm", p_messages: [msg("온달고깃집", 4)] }), { ok: false, reason: "busy" });
  assert.equal(svc("notify_context", { p_user: A }).connection.busy, true);
  // 한 건씩 결과를 적는다
  assert.deepEqual(note(b, b.ids[0], "accepted", { http: 200, ms: 41 }), { ok: true, applied: 1, errors: 0, halted: false });
  assert.deepEqual(note(b, b.ids[1], "failed", { error: "rejected", detail: "가짜 사유", http: 400, ms: 12 }), { ok: true, applied: 1, errors: 1, halted: false });
  assert.deepEqual(note(b, b.ids[0], "failed", { error: "rejected" }).applied, 0, "이미 결과를 적은 행은 다시 고치지 않는다");
  assert.deepEqual(note(b, 999999, "accepted").applied, 0);
  for (const bad of [{}, { id: b.ids[2] }, { id: b.ids[2], status: "delivered" }, { id: "x", status: "accepted" }]) assert.equal(svc("notify_note_result", { p_org: org1, p_batch: b.batch_id, p_lease: b.lease, p_result: bad }).ok, false);
  assert.deepEqual(finish(b, [b.ids[2]]), { ok: true, skipped: 1 });
  assert.deepEqual(rows().map((r) => [r.status, r.error, r.detail, r.http_status]), [["accepted", null, null, 200], ["failed", "rejected", "가짜 사유", 400], ["failed", "not_attempted", null, null]]);
  assert.equal(svc("notify_context", { p_user: A }).connection.busy, false);
  // 화면에 보이는 이력: 발송 한 번이 한 줄. 'accepted' 는 접수된 건수다(도착 건수가 아니다 — 그런 칸은 없다)
  const h = db.rpc(A, "notify_history");
  assert.deepEqual(h.map((x) => [x.by, x.purpose, x.accepted, x.failed, x.unknown, x.messages.map((m) => `${m.client}:${m.status}:${m.phone_tail}`)]), [["이담당", "confirm", 1, 2, 0, ["가람식당:accepted:0001", "모퉁이국밥:failed:0002", "솔밭분식:failed:0001"]]]);
  assert.ok(!("delivered" in h[0]) && !JSON.stringify(h).includes("delivered"));
  assert.equal(h[0].messages[0].body, "가람식당님, 주문 내용을 안내드립니다.\n대파 2단");
  assert.deepEqual([db.rpc(A, "notify_settings").used_today, db.rpc(A, "notify_settings").errors], [1, 1], "오늘 보낸 건수는 접수된(또는 나갔을 수 있는) 것만 센다");
  assert.deepEqual(JSON.parse(one("select coalesce(json_agg(json_build_array(kind, ok, error, http_status, duration_ms) order by id), '[]')::text from public.notify_calls where org_id = :'o'::uuid", { o: org1 })),
    [["confirm", true, null, 200, 41], ["confirm", false, "rejected", 400, 12]]);
  // 서버가 다음에 계획을 세울 때 보는 것: 그 납품일의 발송 기록(글은 주지 않는다)
  const priors = svc("notify_context", { p_user: A, p_with_data: true, p_date: "2026-12-22" }).priors;
  assert.deepEqual(priors.map((p) => [p.client, p.status, p.kind, p.basis, p.by]), [["가람식당", "accepted", "full", { "가람식당|k": "ok" }, "이담당"], ["모퉁이국밥", "failed", "full", { "모퉁이국밥|k": "ok" }, "이담당"], ["솔밭분식", "failed", "full", { "솔밭분식|k": "ok" }, "이담당"]]);
  assert.ok(priors.every((p) => !("body" in p)));
  assert.deepEqual(svc("notify_context", { p_user: A, p_with_data: true, p_date: "2026-12-23" }).priors, []);
});

test("같은 확인서(같은 지문)는 두 번 받지 않는다 — '다시 보내기'만 예외. 실패한 것은 다시 보낼 수 있다", () => {
  assert.deepEqual(begin(A, [msg("가람식당", 1)]), { ok: false, reason: "duplicate" }, "접수된 것과 같은 지문");
  assert.deepEqual(begin(A, [msg("온달고깃집", 5), msg("가람식당", 1)]), { ok: false, reason: "duplicate" }, "하나라도 겹치면 전부 받지 않는다");
  assert.deepEqual(begin(A, [msg("온달고깃집", 5), msg("온달고깃집", 5)]), { ok: false, reason: "duplicate" }, "한 요청 안에서 같은 것 둘");
  assert.equal(rows().length, 3);
  // 실패한 것(모퉁이국밥 · 솔밭분식)은 다시 보낼 수 있다
  const b = begin(A, [msg("모퉁이국밥", 2, { phone_tail: "0002" })]);
  assert.equal(b.ok, true);
  // 보내는 중인 것과 같은 지문도 받지 않는다(자리표를 넘겨받은 뒤에도)
  one("update public.notify_connections set lease_until = now() + interval '1 hour' where org_id = :'o'::uuid", { o: org1 });
  note(b, b.ids[0], "accepted"); finish(b);
  assert.deepEqual(begin(A, [msg("모퉁이국밥", 2)]), { ok: false, reason: "duplicate" });
  // 사람이 "다시 보내기"를 고른 것(forced)은 같은 글이어도 받는다
  const f = begin(A, [msg("가람식당", 1, { kind: "forced" })]);
  assert.equal(f.ok, true);
  note(f, f.ids[0], "accepted"); finish(f);
  assert.deepEqual(rows().filter((r) => r.client_name === "가람식당").map((r) => [r.kind, r.status]), [["full", "accepted"], ["forced", "accepted"]]);
  // DB 의 유일 색인이 마지막 방어선이다: 함수를 거치지 않고 같은 지문을 또 넣을 수 없다
  expectPgError(() => one("insert into public.notify_messages (org_id, batch_id, phone_tail, fingerprint, body, client_name, delivery_date) values (:'o'::uuid, gen_random_uuid(), '0001', :'f', 'x', '가람식당', '2026-12-22')", { o: org1, f: fp(1) }), "23505");
  // 다른 유통사는 같은 지문이어도 무관하다(지문에는 유통사가 들어가지만, DB 도 유통사별로 본다)
  const bb = begin(B, [msg("가람식당", 1)]);
  assert.equal(bb.ok, true);
  svc("notify_note_result", { p_org: org2, p_batch: bb.batch_id, p_lease: bb.lease, p_result: { id: bb.ids[0], status: "accepted" } });
  svc("notify_finish_send", { p_org: org2, p_batch: bb.batch_id, p_lease: bb.lease });
  assert.deepEqual([rows(org2).length, db.rpc(B, "notify_history").length, db.rpc(A, "notify_history").every((x) => x.by !== "박대표")], [1, 1, true]);
  // 브라우저 역할로 발송 기록을 직접 읽어도 자기 유통사 것만 보인다
  assert.equal(Number(db.asUser(B, "select count(*) from public.notify_messages")), 1);
  assert.equal(Number(db.asUser(A, "select count(*) from public.notify_messages where client_name = '가람식당'")), 2);
});

test("하루 상한을 넘으면 한 건도 받지 않는다. 시험 발송은 대표만, 하루 5번까지", () => {
  const used = db.rpc(A, "notify_settings").used_today;
  assert.equal(used, 3);
  save(A, { p_key_cipher: null, p_secret_cipher: null, p_daily_limit: used + 2 });
  const many = [msg("온달고깃집", 11), msg("온달고깃집", 12, { date: "2026-12-23" }), msg("온달고깃집", 13, { date: "2026-12-24" })];
  assert.deepEqual(begin(A, many), { ok: false, reason: "daily_limit", used, limit: used + 2 });
  assert.equal(count("public.notify_messages where client_name = '온달고깃집'"), 0, "상한을 넘는 요청은 일부만 받지 않는다 — 전부 거절");
  const b = begin(A, many.slice(0, 2));
  assert.deepEqual([b.ok, b.used, b.limit], [true, used + 2, used + 2]);
  note(b, b.ids[0], "accepted"); note(b, b.ids[1], "failed", { error: "rejected" }); finish(b);
  // 거절된 것은 세지 않는다 → 한 건 더 보낼 수 있고, 그 다음은 안 된다
  const c = begin(A, [many[2]]);
  assert.equal(c.ok, true);
  note(c, c.ids[0], "unknown", { error: "no_response" }); finish(c);
  assert.deepEqual(begin(A, [msg("온달고깃집", 14, { date: "2026-12-25" })]), { ok: false, reason: "daily_limit", used: used + 2, limit: used + 2 }, "보냈는지 알 수 없는 것도 센다");
  // 어제 보낸 것은 오늘의 상한에 들어가지 않는다
  one("update public.notify_messages set created_at = created_at - interval '2 days' where org_id = :'o'::uuid and fingerprint = :'f'", { o: org1, f: fp(11) });
  assert.equal(db.rpc(A, "notify_settings").used_today, used + 1);
  save(A, { p_key_cipher: null, p_secret_cipher: null });
  db.rpc(A, "notify_resume");
  // 시험 발송: 대표만. 한 번에 한 건, kind 는 test. 하루 5번
  const t = (user, n) => begin(user, [{ kind: "test", fingerprint: fp(`9${n}`), body: "(시험 발송)", phone_tail: "0000" }], "test");
  assert.deepEqual(t(A2, 0), { ok: false, reason: "owner_only" });
  assert.deepEqual(begin(A, [{ kind: "full", fingerprint: fp(90), body: "x", phone_tail: "0000" }], "test"), { ok: false, reason: "invalid_input" });
  for (let i = 1; i <= 5; i++) {
    const x = t(A, i);
    assert.deepEqual([x.ok, x.used, x.limit], [true, i, 5]);
    svc("notify_note_result", { p_org: org1, p_batch: x.batch_id, p_lease: x.lease, p_result: { id: x.ids[0], status: i === 5 ? "failed" : "accepted", error: i === 5 ? "auth" : null } });
    finish(x);
  }
  assert.deepEqual(t(A, 6), { ok: false, reason: "test_limit", used: 5, limit: 5 }, "실패한 시험 발송도 횟수에 센다");
  const s = db.rpc(A, "notify_settings");
  assert.deepEqual([s.tests_today, s.max_tests_per_day, s.test_ok, s.test_error, s.used_today], [5, 5, false, "auth", used + 1], "시험 발송은 하루 상한(확인서)에 세지 않는다");
  assert.deepEqual(rows().filter((r) => r.purpose === "test").map((r) => [r.kind, r.client_name, r.delivery_date]).slice(0, 1), [["test", "", null]]);
  db.rpc(A, "notify_resume");
});

test("오류가 3번 이어지면 멈춘다. 멈춘 동안에는 자리를 주지 않고, 사람이 다시 켜야 한다. 접수되면 이어진 오류는 0으로 돌아간다", () => {
  db.rpc(A, "notify_resume");
  const b = begin(A, [msg("가람식당", 21, { date: "2026-12-26" }), msg("모퉁이국밥", 22, { date: "2026-12-26" }), msg("솔밭분식", 23, { date: "2026-12-26" }), msg("온달고깃집", 24, { date: "2026-12-26" })]);
  assert.deepEqual(note(b, b.ids[0], "failed", { error: "rejected" }), { ok: true, applied: 1, errors: 1, halted: false });
  assert.deepEqual(note(b, b.ids[1], "accepted"), { ok: true, applied: 1, errors: 0, halted: false });
  note(b, b.ids[2], "failed", { error: "rejected" }); finish(b, [b.ids[3]]);
  const c = begin(A, [msg("가람식당", 21, { date: "2026-12-26" }), msg("솔밭분식", 23, { date: "2026-12-26" }), msg("온달고깃집", 24, { date: "2026-12-26" })]);
  assert.deepEqual(note(c, c.ids[0], "unknown", { error: "no_response" }).halted, false);
  assert.deepEqual(note(c, c.ids[1], "failed", { error: "balance" }), { ok: true, applied: 1, errors: 3, halted: true });
  finish(c, [c.ids[2]]);
  const s = db.rpc(A2, "notify_settings");
  assert.deepEqual([s.halted, s.halt_reason, s.errors, s.max_errors], [true, "balance", 3, 3]);
  assert.deepEqual(begin(A, [msg("온달고깃집", 24, { date: "2026-12-26" })]), { ok: false, reason: "halted" });
  assert.equal(db.rpc(A2, "notify_resume").halted, false, "직원도 확인하고 다시 켤 수 있다");
  assert.equal(begin(A, [msg("온달고깃집", 24, { date: "2026-12-26" })]).ok, true);
  // 설정(템플릿)을 고치면 멈춤이 풀리고 시험 발송 결과가 지워진다
  one("update public.notify_connections set halted_at = now(), halt_reason = 'rejected', errors = 3, lease_until = null, lease_id = null, lease_batch = null where org_id = :'o'::uuid", { o: org1 });
  const r = save(A, { p_key_cipher: null, p_secret_cipher: null, p_template_id: "TPL-FAKE-0002" });
  assert.deepEqual([r.settings.halted, r.settings.errors, r.settings.test_ok, r.settings.template_id], [false, 0, null, "TPL-FAKE-0002"]);
});

test("끊긴 발송: 자리표가 끝난 '보내는 중'은 '보냈는지 알 수 없음'이 되고, 같은 것을 다시 받지 않는다. 사람이 확인한 뒤에만 정리된다", () => {
  one("update public.notify_messages set status = 'failed', error = 'not_attempted' where org_id = :'o'::uuid and status = 'sending'", { o: org1 });
  const b = begin(A, [msg("가람식당", 31, { date: "2026-12-27" }), msg("모퉁이국밥", 32, { date: "2026-12-27" })]);
  note(b, b.ids[0], "accepted");
  // 서버 함수가 여기서 죽었다: 둘째 건은 '보내는 중'으로 남는다 → 자리표가 끝나면 '알 수 없음'
  one("update public.notify_connections set lease_until = now() - interval '1 second' where org_id = :'o'::uuid", { o: org1 });
  const pr = svc("notify_context", { p_user: A, p_with_data: true, p_date: "2026-12-27" }).priors;
  assert.deepEqual(pr.map((p) => [p.client, p.status, p.error]), [["가람식당", "accepted", null], ["모퉁이국밥", "unknown", "interrupted"]]);
  assert.equal(db.rpc(A, "notify_settings").unknown >= 1, true);
  assert.deepEqual(begin(A, [msg("모퉁이국밥", 32, { date: "2026-12-27" })]), { ok: false, reason: "duplicate" }, "알 수 없는 것은 다시 보내지 않는다");
  // 늦게 도착한 확실한 결과는 받아들인다(모르는 채로 두는 것보다 낫다). 사람이 이미 확인한 뒤라면 고치지 않는다
  assert.equal(note(b, b.ids[1], "accepted").applied, 1);
  assert.equal(rows().find((r) => r.id === b.ids[1]).status, "accepted");
  // 사람이 확인: 다른 유통사의 행·알 수 없음이 아닌 행은 고칠 수 없다
  const c = begin(A, [msg("솔밭분식", 33, { date: "2026-12-27" }), msg("온달고깃집", 34, { date: "2026-12-27" })]);
  note(c, c.ids[0], "unknown", { error: "no_response" }); note(c, c.ids[1], "unknown", { error: "unreadable" }); finish(c);
  expectPgError(() => db.rpc(B, "notify_resolve_unknown", { p_id: c.ids[0], p_went: false }), "message_not_found");
  expectPgError(() => db.rpc(A, "notify_resolve_unknown", { p_id: b.ids[0], p_went: false }), "message_not_found");
  expectPgError(() => db.rpc(A, "notify_resolve_unknown", { p_id: c.ids[0], p_went: null }), "invalid_input");
  // "나가지 않았다" → 다시 보낼 수 있다 / "나갔다" → 접수된 것으로 두고 다시 보내지 않는다
  assert.deepEqual(db.rpc(A2, "notify_resolve_unknown", { p_id: c.ids[0], p_went: false }), { ok: true });
  assert.deepEqual(db.rpc(A, "notify_resolve_unknown", { p_id: c.ids[1], p_went: true }), { ok: true });
  assert.deepEqual(rows().filter((r) => c.ids.includes(r.id)).map((r) => [r.status, r.resolved_by_name]), [["void", "이담당"], ["accepted", "김대표"]]);
  assert.equal(note(c, c.ids[0], "accepted").applied, 0, "사람이 확인한 행은 늦은 결과로 고치지 않는다");
  assert.deepEqual(begin(A, [msg("온달고깃집", 34, { date: "2026-12-27" })]), { ok: false, reason: "duplicate" });
  const again = begin(A, [msg("솔밭분식", 33, { date: "2026-12-27" })]);
  assert.equal(again.ok, true);
  note(again, again.ids[0], "accepted"); finish(again);
});

test("보관 기간(90일)이 지난 발송 기록은 지워진다. 연결을 지우면 키도, 유통사를 지우면 발송 기록도 지워진다", () => {
  const before = count("public.notify_messages where org_id = :'o'::uuid", { o: org1 });
  one("update public.notify_messages set created_at = now() - interval '91 days' where org_id = :'o'::uuid and fingerprint = :'f'", { o: org1, f: fp(1) });
  const b = begin(A, [msg("가람식당", 41, { date: "2026-12-28" })]);
  note(b, b.ids[0], "accepted"); finish(b);
  assert.equal(count("public.notify_messages where org_id = :'o'::uuid and fingerprint = :'f'", { o: org1, f: fp(1) }), 0, "새로 보낼 때 그 유통사의 오래된 기록을 지운다");
  assert.equal(count("public.notify_messages where org_id = :'o'::uuid", { o: org1 }), before - 2 + 1);
  one("update public.notify_messages set created_at = now() - interval '91 days' where org_id = :'o'::uuid", { o: org2 });
  assert.equal(svc("notify_purge_old"), 1);
  assert.equal(count("public.notify_messages where org_id = :'o'::uuid", { o: org2 }), 0);
  // 연결 지우기: 대표만. 키가 함께 지워지고, 발송 기록은 남는다
  expectPgError(() => db.rpc(A2, "notify_disconnect"), "owner_only");
  const d = db.rpc(A, "notify_disconnect");
  assert.deepEqual([d.connected, count("public.notify_secrets where org_id = :'o'::uuid", { o: org1 }), count("public.notify_messages where org_id = :'o'::uuid", { o: org1 }) > 0], [false, 0, true]);
  assert.deepEqual(svc("notify_begin_send", { p_user: A, p_seq: 0, p_purpose: "confirm", p_messages: [msg("가람식당", 51)] }), { ok: false, reason: "not_connected" });
  assert.equal(db.rpc(A, "notify_history").length > 0, true);
  // 유통사를 지우면 연결·키·발송 기록·호출 기록이 전부 지워진다
  save(A);
  db.rpc(A, "delete_org", { p_confirm: "새벽들유통" });
  for (const t of ["notify_connections", "notify_secrets", "notify_messages", "notify_calls"]) assert.equal(count(`public.${t} where org_id = :'o'::uuid`, { o: org1 }), 0, t);
  assert.equal(count("public.notify_connections where org_id = :'o'::uuid", { o: org2 }), 1, "다른 유통사의 것은 그대로다");
});
