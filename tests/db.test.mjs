// DB 구조·RLS·RPC 테스트: node --test tests/db.test.mjs
// 일반 PostgreSQL(또는 `supabase start` 의 로컬 DB)에 마이그레이션을 적용해 확인한다. 접속 주소는 tests/lib/pg.mjs 참고.
//  - 다른 유통사 데이터는 읽기·쓰기 모두 불가
//  - 테이블 직접 쓰기 불가(전부 RPC), 로그인 안 한 사용자는 아무것도 못 함
//  - 초대 코드(1회용·만료), 대표 전용 기능
//  - 버전 충돌: 두 곳에서 동시에 저장해도 한쪽이 말없이 사라지지 않는다
//  - 편집 중 표시와 넘겨받기
//  - AI 호출 하루 상한과 기록, 유통사 삭제·계정 삭제
import test from "node:test";
import assert from "node:assert/strict";
import { createTestDb, expectPgError } from "./lib/pg.mjs";

const db = createTestDb();
test.after(() => db.drop());

// 유통사 1: 대표 A + 직원 A2 / 유통사 2: 대표 B / 아직 소속 없는 C
const A = db.addUser("a@one.test"), A2 = db.addUser("a2@one.test"), B = db.addUser("b@two.test"), C = db.addUser("c@none.test");
let org1, org2;

test("유통사 만들기: 만든 사람이 대표가 되고 빈 작업공간이 생긴다", () => {
  const ctxA = db.rpc(A, "create_org", { p_name: "  새벽들유통 ", p_display_name: "김대표" });
  assert.equal(ctxA.role, "owner");
  assert.equal(ctxA.org.name, "새벽들유통");
  org1 = ctxA.org.id;
  org2 = db.rpc(B, "create_org", { p_name: "한빛식자재", p_display_name: "박대표" }).org.id;
  assert.notEqual(org1, org2);
  const st = db.rpc(A, "load_state");
  assert.deepEqual([st.workspace.version, st.workspace.data, st.session.version], [0, {}, 0]);
  expectPgError(() => db.rpc(A, "create_org", { p_name: "두 번째" }), "already_member");   // 한 사람은 한 곳에만
  expectPgError(() => db.rpc(C, "create_org", { p_name: "   " }), "invalid_name");
  assert.equal(db.rpc(C, "my_context").org, null);
});

test("초대 코드: 대표만 만들고, 1회용이며, 만료되면 못 쓴다", () => {
  const inv = db.rpc(A, "create_invite");
  assert.match(inv.code, /^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/);
  const days = (new Date(inv.expires_at) - Date.now()) / 86400000;
  assert.ok(days > 6.9 && days < 7.1, "만료 7일");
  assert.equal(db.rpc(A, "list_invites").length, 1);
  expectPgError(() => db.rpc(B, "join_org", { p_code: inv.code }), "already_member");
  expectPgError(() => db.rpc(A2, "join_org", { p_code: "AAAA-BBBB-CCCC" }), "invite_not_found");
  // 소문자·하이픈 없이 넣어도 된다
  const ctx = db.rpc(A2, "join_org", { p_code: inv.code.toLowerCase().replace(/-/g, ""), p_display_name: "이담당" });
  assert.deepEqual([ctx.role, ctx.org.id], ["member", org1]);
  expectPgError(() => db.rpc(C, "join_org", { p_code: inv.code }), "invite_used");                 // 1회용
  assert.equal(db.rpc(A, "list_invites").length, 0);
  const old = db.rpc(A, "create_invite");
  db.admin("update public.invites set expires_at = now() - interval '1 minute' where code = :'c'", { c: old.code });
  expectPgError(() => db.rpc(C, "join_org", { p_code: old.code }), "invite_expired");
  // 직원은 초대·직원 관리·삭제를 못 한다
  for (const [fn, args] of [["create_invite", {}], ["list_invites", {}], ["remove_member", { p_user: A }], ["rename_org", { p_name: "x" }], ["delete_org", { p_confirm: "새벽들유통" }]]) {
    expectPgError(() => db.rpc(A2, fn, args), "owner_only");
  }
  // 직원 목록: 대표는 이메일까지, 직원은 이름·역할만(자기 이메일 제외)
  const seenByOwner = db.rpc(A, "list_members"), seenByStaff = db.rpc(A2, "list_members");
  assert.deepEqual(seenByOwner.map((m) => [m.display_name, m.role, m.email]), [["김대표", "owner", "a@one.test"], ["이담당", "member", "a2@one.test"]]);
  assert.deepEqual(seenByStaff.map((m) => m.email), ["", "a2@one.test"]);
});

test("격리: 유통사 1 계정으로 유통사 2 의 데이터를 읽거나 쓸 수 없다", () => {
  db.rpc(B, "save_workspace", { p_expected: 0, p_data: { items: [{ 품목명: "B사 비밀 품목" }] } });
  db.rpc(B, "save_session", { p_expected: 0, p_data: { ordersText: "B사 주문" }, p_client: "b1" });
  db.rpcService("ai_begin_call", { p_user: B, p_limit: 5, p_model: "m" });
  const invB = db.rpc(B, "create_invite").code;

  for (const who of [A, A2]) {
    // 읽기: 직접 select 해도 자기 유통사 행만 보인다
    assert.equal(db.asUser(who, "select count(*) from public.orgs"), "1");
    assert.equal(db.asUser(who, "select string_agg(id::text, ',') from public.orgs"), org1);
    assert.equal(db.asUser(who, "select count(*) from public.members where org_id <> :'o'::uuid", { o: org1 }), "0");
    assert.equal(db.asUser(who, "select count(*) from public.workspaces where org_id = :'o'::uuid", { o: org2 }), "0");
    assert.equal(db.asUser(who, "select count(*) from public.sessions where org_id = :'o'::uuid", { o: org2 }), "0");
    assert.equal(db.asUser(who, "select count(*) from public.ai_calls"), "0");
    assert.equal(db.asUser(who, "select count(*) from public.invites where org_id = :'o'::uuid", { o: org2 }), "0");
    assert.ok(!JSON.stringify(db.rpc(who, "load_state")).includes("B사"));
    // 쓰기: 직접 update/insert/delete 는 권한 자체가 없다(42501) — 자기 유통사 행이라도 RPC 로만 쓴다
    for (const sql of [
      `update public.workspaces set data = '{"hacked":true}'::jsonb`,
      `update public.sessions set data = '{"hacked":true}'::jsonb where org_id = '${org2}'`,
      `insert into public.workspaces (org_id) values ('${org2}')`,
      `delete from public.workspaces where org_id = '${org2}'`,
      `update public.members set org_id = '${org2}' where user_id = '${who}'`,          // 남의 유통사로 옮겨 가기
      `insert into public.members (user_id, org_id, role) values ('${C}', '${org2}', 'owner')`,
      `update public.orgs set name = 'x'`,
      `delete from public.orgs`,
      `insert into public.invites (code, org_id, created_by) values ('ZZZZ-ZZZZ-ZZZZ', '${org2}', '${who}')`,
      `delete from public.ai_calls`,
      `insert into public.ai_calls (org_id) values ('${org2}')`,
    ]) expectPgError(() => db.asUser(who, sql), "42501");
  }
  // 대표 A 도 남의 직원·초대는 못 건드린다
  expectPgError(() => db.rpc(A, "remove_member", { p_user: B }), "member_not_found");
  db.rpc(A, "revoke_invite", { p_code: invB });
  assert.equal(db.rpc(B, "list_invites").length, 1, "남의 초대 코드는 지워지지 않는다");
  // 서버 전용 함수는 브라우저 역할로 부를 수 없다
  expectPgError(() => db.rpc(A, "ai_begin_call", { p_user: B, p_limit: 999 }), "42501");
  expectPgError(() => db.rpc(A, "ai_finish_call", { p_id: 1, p_ok: true }), "42501");
  // 도우미 스키마의 함수도 인자로 다른 사용자를 지정할 수 없다(전부 auth.uid() 기준)
  assert.equal(db.asUser(A, "select app_private.current_org()"), org1);
  // B 의 데이터는 그대로다
  const stB = db.rpc(B, "load_state");
  assert.deepEqual([stB.workspace.version, stB.workspace.data.items[0].품목명, stB.session.data.ordersText], [1, "B사 비밀 품목", "B사 주문"]);
});

test("로그인하지 않으면 아무것도 못 한다", () => {
  for (const t of ["orgs", "members", "invites", "workspaces", "sessions", "ai_calls"]) expectPgError(() => db.asAnon(`select count(*) from public.${t}`), "42501");
  for (const fn of ["my_context", "load_state", "create_invite", "list_members", "ai_usage_today"]) expectPgError(() => db.rpcAnon(fn), "42501");
  expectPgError(() => db.rpcAnon("create_org", { p_name: "x" }), "42501");
  // 소속 없는 사용자(C)는 로그인했어도 저장소를 못 쓴다
  expectPgError(() => db.rpc(C, "load_state"), "no_org");
  expectPgError(() => db.rpc(C, "save_workspace", { p_expected: 0, p_data: {} }), "no_org");
  assert.deepEqual(db.rpc(C, "touch_state", { p_client: "c1", p_claim: true }), { member: false });
});

test("버전 충돌: 두 곳에서 동시에 저장하면 늦은 쪽은 거부되고 최신본을 받는다", () => {
  const v0 = db.rpc(A, "load_state").workspace.version;
  // A 와 A2 가 같은 버전을 보고 각자 고친다
  const first = db.rpc(A, "save_workspace", { p_expected: v0, p_data: { items: [{ 품목명: "대파" }], who: "A" } });
  assert.deepEqual(first, { ok: true, version: v0 + 1 });
  const second = db.rpc(A2, "save_workspace", { p_expected: v0, p_data: { items: [{ 품목명: "양파" }], who: "A2" } });
  assert.equal(second.ok, false);
  assert.equal(second.reason, "conflict");
  assert.equal(second.version, v0 + 1);
  assert.equal(second.data.who, "A", "먼저 저장한 A 의 작업이 그대로 남아 있고, 그 최신본을 돌려준다");
  assert.equal(second.updated_by_name, "김대표");
  assert.equal(db.rpc(A, "load_state").workspace.data.who, "A");
  // 최신본을 받은 뒤 다시 저장하면 된다
  assert.deepEqual(db.rpc(A2, "save_workspace", { p_expected: second.version, p_data: { ...second.data, who: "A2" } }), { ok: true, version: v0 + 2 });
  expectPgError(() => db.rpc(A, "save_workspace", { p_expected: v0 + 2, p_data: [1, 2] }), "invalid_data");
  expectPgError(() => db.rpc(A, "save_workspace", { p_expected: v0 + 2, p_data: { big: "x".repeat(6_100_000) } }), "too_large");
});

test("편집 중 표시: 한 번에 한 창만 오늘 작업을 고치고, 넘겨받을 수 있다", () => {
  // A 가 먼저 열어 편집자가 된다
  const a = db.rpc(A, "touch_state", { p_client: "tabA", p_claim: true });
  assert.deepEqual([a.member, a.is_editor, a.editor.name], [true, true, "김대표"]);
  // A2 가 나중에 열면 읽기 전용: 누가 편집 중인지 보인다
  const a2 = db.rpc(A2, "touch_state", { p_client: "tabA2", p_claim: true });
  assert.deepEqual([a2.is_editor, a2.editor.name, a2.editor.user_id], [false, "김대표", A]);
  const v = a.session_version;
  // 편집자가 아닌 창의 저장은 거부되고 최신본을 받는다
  const denied = db.rpc(A2, "save_session", { p_expected: v, p_data: { ordersText: "A2 가 몰래" }, p_client: "tabA2" });
  assert.deepEqual([denied.ok, denied.reason, denied.editor.name], [false, "not_editor", "김대표"]);
  assert.deepEqual(db.rpc(A, "save_session", { p_expected: v, p_data: { ordersText: "대파 2단" }, p_client: "tabA" }), { ok: true, version: v + 1 });
  // 같은 사람의 다른 창도 편집자가 아니다
  assert.equal(db.rpc(A, "touch_state", { p_client: "tabA-second", p_claim: true }).is_editor, false);
  // "내가 이어서 하기": A2 가 넘겨받으면 A 의 저장이 거부된다(말없이 덮어쓰지 않는다)
  const took = db.rpc(A2, "touch_state", { p_client: "tabA2", p_claim: true, p_force: true });
  assert.deepEqual([took.is_editor, took.editor.name, took.session_version], [true, "이담당", v + 1]);
  const late = db.rpc(A, "save_session", { p_expected: v + 1, p_data: { ordersText: "A 의 늦은 저장" }, p_client: "tabA" });
  assert.deepEqual([late.ok, late.reason, late.data.ordersText], [false, "not_editor", "대파 2단"]);
  assert.equal(db.rpc(A, "touch_state", { p_client: "tabA" }).is_editor, false, "확인(heartbeat)만으로는 되찾지 못한다");
  assert.deepEqual(db.rpc(A2, "save_session", { p_expected: v + 1, p_data: { ordersText: "대파 2단\n양파 1망" }, p_client: "tabA2" }), { ok: true, version: v + 2 });
  // 버전이 어긋난 저장은 편집자여도 거부
  assert.equal(db.rpc(A2, "save_session", { p_expected: v, p_data: {}, p_client: "tabA2" }).reason, "conflict");
  // 90초 넘게 소식이 없으면 편집 중 표시가 풀리고 다른 사람이 그냥 열 수 있다
  db.admin("update public.sessions set editor_at = now() - interval '91 seconds' where org_id = :'o'::uuid", { o: org1 });
  assert.equal(db.rpc(A, "touch_state", { p_client: "tabA" }).editor, null);
  assert.equal(db.rpc(A, "touch_state", { p_client: "tabA", p_claim: true }).is_editor, true);
  // 나가면서 풀어 준다
  db.rpc(A, "release_session", { p_client: "tabA" });
  assert.equal(db.rpc(A2, "touch_state", { p_client: "tabA2" }).editor, null);
  db.rpc(A2, "release_session", { p_client: "tabA" });   // 남의 창 이름으로는 아무 일도 없다
});

test("AI 호출: 유통사별 하루 상한을 넘으면 거부하고, 호출마다 기록을 남긴다", () => {
  assert.deepEqual(db.rpcService("ai_begin_call", { p_user: C, p_limit: 3 }), { ok: false, reason: "no_org" });
  const c1 = db.rpcService("ai_begin_call", { p_user: A, p_limit: 3, p_model: "claude-haiku-5-5" });
  assert.deepEqual([c1.ok, c1.org_id, c1.used, c1.limit], [true, org1, 1, 3]);
  assert.equal(c1.workspace.who, "A2", "프롬프트에 쓸 품목 사전은 그 사용자의 유통사 것");
  assert.equal(c1.session.ordersText, "대파 2단\n양파 1망");
  db.rpcService("ai_finish_call", { p_id: c1.call_id, p_ok: true, p_input_tokens: 1200, p_output_tokens: 80 });
  const c2 = db.rpcService("ai_begin_call", { p_user: A2, p_limit: 3 });     // 같은 유통사 직원의 호출도 같이 센다
  db.rpcService("ai_finish_call", { p_id: c2.call_id, p_ok: false, p_error: "upstream_error" });
  assert.equal(db.rpcService("ai_begin_call", { p_user: A, p_limit: 3 }).used, 3);
  const over = db.rpcService("ai_begin_call", { p_user: A, p_limit: 3 });
  assert.deepEqual(over, { ok: false, reason: "daily_limit", used: 3, limit: 3 });
  assert.equal(db.rpcService("ai_begin_call", { p_user: B, p_limit: 3 }).ok, true, "다른 유통사의 상한은 따로");
  assert.deepEqual(db.rpc(A2, "ai_usage_today"), { used: 3 });
  const log = db.asUser(A, "select string_agg(concat_ws('/', model, ok, input_tokens, output_tokens, error), ' ' order by id) from public.ai_calls");
  assert.equal(log, "claude-haiku-5-5/t/1200/80 /f/upstream_error ");
  // 날이 바뀌면(한국 시간) 다시 쓸 수 있다
  db.admin("update public.ai_calls set day = day - 1 where org_id = :'o'::uuid", { o: org1 });
  assert.equal(db.rpcService("ai_begin_call", { p_user: A, p_limit: 3 }).used, 1);
});

test("직원 내보내기·나가기, 유통사 삭제, 계정 삭제", () => {
  expectPgError(() => db.rpc(A, "remove_member", { p_user: A }), "cannot_remove_self");
  expectPgError(() => db.rpc(A, "leave_org"), "owner_cannot_leave");
  db.rpc(A, "remove_member", { p_user: A2 });
  expectPgError(() => db.rpc(A2, "load_state"), "no_org");                     // 내보낸 직원은 바로 못 본다
  assert.equal(db.asUser(A2, "select count(*) from public.workspaces"), "0");
  // C 가 초대로 들어왔다가 스스로 나간다
  db.rpc(C, "join_org", { p_code: db.rpc(A, "create_invite").code });
  db.rpc(C, "leave_org");
  assert.equal(db.rpc(C, "my_context").org, null);
  // 직원 계정 삭제: 유통사 데이터는 남는다
  db.rpc(C, "join_org", { p_code: db.rpc(A, "create_invite").code });
  db.rpc(C, "delete_account");
  assert.equal(db.admin("select count(*) from auth.users where id = :'u'::uuid", { u: C }), "0");
  assert.equal(db.rpc(A, "list_members").length, 1);
  // 대표: 유통사 이름을 정확히 넣어야 지워진다. 지우면 그 유통사의 모든 행이 사라지고 다른 유통사는 그대로다
  expectPgError(() => db.rpc(A, "delete_account"), "owner_must_delete_org");
  expectPgError(() => db.rpc(A, "delete_org", { p_confirm: "한빛식자재" }), "confirm_mismatch");
  db.rpc(A, "delete_org", { p_confirm: "새벽들유통" });
  for (const t of ["orgs", "members", "invites", "workspaces", "sessions", "ai_calls"]) {
    const col = t === "orgs" ? "id" : "org_id";
    assert.equal(db.admin(`select count(*) from public.${t} where ${col} = :'o'::uuid`, { o: org1 }), "0", `${t} 에 유통사 1 의 행이 남음`);
    assert.notEqual(db.admin(`select count(*) from public.${t} where ${col} = :'o'::uuid`, { o: org2 }), "0", `${t} 에서 유통사 2 의 행이 사라짐`);
  }
  assert.equal(db.rpc(A, "my_context").org, null);
  db.rpc(A, "delete_account");                                                  // 이제 계정도 지울 수 있다
  assert.equal(db.admin("select count(*) from auth.users where id = :'u'::uuid", { u: A }), "0");
});
