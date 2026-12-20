// 서버 자동 처리(3단계) 화면 통합 테스트: node --test tests/e2e/auto.e2e.mjs
// 가짜 카카오 요청 → 수신 함수 → (답장 뒤) 서버 자동 처리 → 화면. DB 는 진짜 PostgreSQL + 진짜 마이그레이션, Claude API 는 가짜 응답.
//   - Deno 가 있으면(DENO_BIN) 수신 함수(kakao-in)와 처리 함수(auto-process)의 index.ts 를 진짜로 띄운다 — 답장 뒤 백그라운드 처리, 동적 import, SDK 호출까지.
//   - 없으면 두 함수의 알맹이를 가짜 Supabase 안에서 그대로 돌린다.
// 확인하는 것
//   - 받은 글이 사람 손 없이 처리되어 "서버가 이미 처리함 N건 · 확인 필요 M줄"이 보인다
//   - 담당자가 가져올 때 AI 를 다시 부르지 않는다(가져온 뒤 '다시 읽기'를 눌러도)
//   - 처음 보는 발신자는 거래처를 지정할 때까지 처리하지 않는다. 지정하면서 가져오면 서버가 읽은 결과와 함께 들어온다
//   - AI 가 실패하면 그 주문은 기본 방식으로 처리되고, 화면에서 다시 처리 / 기본 방식으로 넘기기를 할 수 있다
//   - 기록 탭에 오늘 AI 사용량이 보인다 · 서버는 오늘 작업을 직접 고치지 않는다 · 브라우저는 Claude 를 부르지 않는다
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { startFakeSupabase } from "./fake-supabase.mjs";
import { ROOT } from "../lib/pg.mjs";
import { kakaoBody, replyText } from "../lib/kakao.mjs";

const { chromium } = createRequire(import.meta.url)("playwright");
const sb = await startFakeSupabase();
const browser = await chromium.launch();

// 서버 함수 둘을 진짜 Deno 로 띄운다(있을 때만). Claude API 호출은 가짜 서버(/fake-anthropic)로 간다 — 실제 호출·실제 키 없음.
const deno = await (async () => {
  const bin = process.env.DENO_BIN || "deno";
  if (spawnSync(bin, ["--version"]).status !== 0) return null;
  const proxy = {};
  for (const k of Object.keys(process.env)) if (/^(https?_proxy|ssl_cert_file|deno_cert|deno_tls_ca_store|node_extra_ca_certs)$/i.test(k)) proxy[k] = process.env[k];
  const start = async (name, port) => {
    const child = spawn(bin, ["serve", "--quiet", "--allow-net", "--allow-env", "--allow-read", "--port", String(port), "index.ts"], {
      cwd: path.join(ROOT, "supabase/functions", name), stdio: ["ignore", "inherit", "ignore"],
      env: { PATH: process.env.PATH, HOME: process.env.HOME, DENO_DIR: process.env.DENO_DIR || "", ...proxy, NO_PROXY: "127.0.0.1,localhost", ...sb.functionEnv() },
    });
    for (let i = 0; i < 300; i++) {
      try { await fetch(`http://127.0.0.1:${port}/`, { method: "OPTIONS" }); return child; }
      catch { await new Promise((r) => setTimeout(r, 200)); }
    }
    child.kill();
    throw new Error(`서버 함수 ${name}(Deno)가 뜨지 않았습니다`);
  };
  const base = 22000 + (process.pid % 2000);
  const children = [await start("kakao-in", base), await start("auto-process", base + 1)];
  sb.setKakaoInUrl(`http://127.0.0.1:${base}`);
  sb.setAutoProcessUrl(`http://127.0.0.1:${base + 1}`);
  return children;
})();
test.after(async () => { for (const c of deno || []) c.kill(); await browser.close(); await sb.stop(); });

const admin = (sql, vars) => sb.db.admin(sql, vars);
const visible = (page, sel) => page.waitForSelector(sel, { state: "visible", timeout: 15000 });
const waitText = (page, sel, re) => page.waitForFunction(([s, src]) => new RegExp(src).test(document.querySelector(s).textContent), [sel, re.source], { timeout: 20000 });
const poke = (page) => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
const detail = (page) => page.locator('[data-panel="detail"] tbody tr').allTextContents().then((rows) => rows.map((t) => t.replace(/\s+/g, " ").trim()));
async function until(what, fn, ms = 20000) {
  const t0 = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - t0 > ms) throw new Error(`기다리다 포기: ${what}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}
const autoRows = () => JSON.parse(admin("select coalesce(json_agg(a order by a.at_text, a.id), '[]')::text from public.auto_orders a where status <> 'ignored'"));
const sessionVersion = () => Number(admin("select version from public.sessions"));
async function send(skillUrl, user, text) {
  const r = await fetch(skillUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(kakaoBody({ user, text })) });
  return [r.status, replyText(await r.json())];
}
/** 가짜 Claude: 메시지의 "이름 숫자단위"를 읽되 수량에 100을 더해 답한다 — 기본(규칙) 방식이 읽은 것과 구분하기 위해서. */
const aiReply = (body) => {
  const user = body.messages[0].content;
  const base = /기본 납품일: (\d{4}-\d{2}-\d{2})/.exec(user)[1];
  const text = /\[메시지\]\n([\s\S]*)$/.exec(user)[1];
  return { lines: [...text.matchAll(/([가-힣]+)\s*(\d+)\s*(단|망|개|박스|포기)/g)].map((m) => ({ 품목명_원문: m[1], 규격: null, 수량: Number(m[2]) + 100, 단위: m[3], 납품일: base, 메모: null, 확신도: 0.95 })) };
};

const context = await browser.newContext({ viewport: { width: 1280, height: 900 }, locale: "ko-KR" });
const pc = await context.newPage();
const errors = [];
pc.on("pageerror", (e) => errors.push(e.message));
pc.on("console", (m) => { if (m.type() === "error" && !/Failed to load resource|net::ERR_/.test(m.text())) errors.push(m.text()); });
const requests = [];
pc.on("request", (r) => requests.push(r.url()));
let skillUrl = "";

test("준비: 가입 → 유통사 → 기본 사전 → 'AI 해석' → 채널 수신 주소", async () => {
  await pc.goto(sb.url);
  await visible(pc, "#view-auth");
  if (await pc.isVisible("#auth-to-signup")) await pc.click("#auth-to-signup");
  await pc.fill("#auth-name", "김대표"); await pc.fill("#auth-email", "owner@auto.test"); await pc.fill("#auth-pw", "password-1234");
  await pc.check("#auth-agree"); await pc.click("#auth-submit");
  await visible(pc, "#view-org");
  await pc.fill("#org-name", "새벽들유통"); await pc.click("#org-create");
  await visible(pc, "#view-onboard");
  await pc.click("#ob-default");
  await visible(pc, "#view-inbox");
  assert.equal(await pc.isVisible("#kakao-auto"), false);
  await pc.click('#nav button[data-view="settings"]');
  await pc.click('#engine-choice button[data-engine="llm"]');
  await visible(pc, "#kakao-owner");
  await pc.click("#kakao-rotate");
  await pc.waitForFunction(() => /\/functions\/v1\/kakao-in\/[0-9a-f]{64}$/.test(document.querySelector("#kakao-url").value));
  skillUrl = await pc.inputValue("#kakao-url");
  await pc.click('#nav button[data-view="inbox"]');
  await until("AI 해석 설정이 서버에 저장됨", () => admin("select data->'settings'->>'engine' from public.workspaces") === "llm");
  sb.anthropic.reply = aiReply;
});

test("처음 보는 발신자: 거래처를 지정할 때까지 서버는 처리하지 않는다 → 지정하면서 가져오면 서버가 AI 로 읽은 결과와 함께 들어온다", async () => {
  assert.deepEqual(await send(skillUrl, "kakao-user-garam", "대파 2단, 양파 1망"), [200, "주문 접수했습니다. 확인 후 안내드리겠습니다."]);
  await new Promise((r) => setTimeout(r, 1500));       // 답장 뒤의 자동 처리가 돌 시간
  await sb.autoIdle();
  assert.deepEqual([autoRows().length, sb.anthropic.calls.length], [0, 0], "거래처를 모르는 글은 처리하지 않고 AI 에도 보내지 않는다");
  await poke(pc);
  await visible(pc, "#kakao-in");
  await waitText(pc, "#kakao-auto-text", /거래처 지정 대기 1건/);
  assert.equal(await pc.isVisible("#kakao-auto-fail"), false);
  const v0 = sessionVersion();
  // 가져오기 → 거래처 지정 창 → 새 거래처로 지정하고 가져오기
  await pc.click("#kakao-in-import");
  await visible(pc, "#kakao-assign");
  await pc.selectOption('#kakao-assign-list select[data-role="client"]', { index: 1 });
  await pc.fill('#kakao-assign-list input[data-role="new"]', "가람식당");
  await pc.click("#kakao-assign-go");
  await waitText(pc, "#progress", /받은 주문 1건을 가져왔습니다 — 서버가 이미 AI로 읽어 둔 결과입니다\(AI를 다시 부르지 않습니다\)/);
  // 서버가 AI 로 읽은 결과(수량 +100)가 화면에 들어왔다
  await pc.click('[role="tab"][data-tab="detail"]');
  const rows = await detail(pc);
  assert.ok(rows.some((r) => /대파/.test(r) && /102/.test(r)) && rows.some((r) => /양파/.test(r) && /101/.test(r)), `AI 가 읽은 결과: ${rows.join(" / ")}`);
  assert.equal(sb.anthropic.calls.length, 1, "AI 는 서버가 한 번 불렀다");
  const [row] = autoRows();
  assert.deepEqual([row.client_name, row.status, row.engine, row.cacheable], ["가람식당", "done", "ai", true]);
  // 가져온 결과는 오늘 작업의 AI 캐시에 들어 있고, 편집 중인 담당자의 저장으로 서버에 올라갔다(서버가 직접 쓴 것이 아니다)
  await until("오늘 작업 저장", () => admin("select (select count(*) from jsonb_object_keys(data->'extracted'))::text from public.sessions") === "1");
  assert.ok(sessionVersion() > v0);
  assert.match(admin("select data->>'ordersText' from public.sessions"), /\[가람식당\] \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}\]\n대파 2단, 양파 1망/);
  await until("가져감 표시", () => admin("select count(*) from public.kakao_messages where taken_at is null") === "0");
  // '다시 읽기'를 눌러도 AI 를 다시 부르지 않는다(캐시에 있다)
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  assert.equal(sb.anthropic.calls.length, 1, "담당자가 가져온 뒤에도 AI 를 다시 부르지 않는다");
  assert.equal(requests.filter((u) => /\/functions\/v1\/extract/.test(u)).length, 0, "화면은 AI 해석 함수를 부르지 않았다");
  assert.equal(requests.filter((u) => /anthropic/i.test(u)).length, 0, "브라우저는 Claude 를 직접 부르지 않는다");
});

test("아는 발신자: 글이 들어오면 사람 손 없이 처리되어 '서버가 이미 처리함'이 보인다 → 가져와도 AI 를 다시 부르지 않는다", async () => {
  const v0 = sessionVersion();
  assert.equal((await send(skillUrl, "kakao-user-garam", "애호박 5개도 주세요"))[0], 200);
  // 화면을 건드리지 않아도 서버가 처리한다. 방금 가져간 글과 10분 안이라 한 주문으로 묶여 다시 읽힌다(모델 1번 더)
  const row = await until("서버 자동 처리", () => autoRows().find((r) => r.message_ids.length === 1 && r.result && r.result.lines.length === 3 && r.status === "done"));
  assert.deepEqual([row.engine, row.cacheable, row.lines, row.pending_lines], ["ai", true, 3, 0]);
  assert.equal(sb.anthropic.calls.length, 2);
  assert.equal(sessionVersion(), v0, "서버는 오늘 작업을 건드리지 않았다(버전 그대로)");
  assert.equal(admin("select count(*) from public.kakao_messages where taken_at is null"), "1", "가져가는 것은 담당자");
  await poke(pc);
  await waitText(pc, "#kakao-auto-text", /서버가 이미 처리함 1건 · 확인 필요 0줄/);
  assert.match(await pc.textContent("#kakao-auto-text"), /AI로 읽음 1건 — 가져와도 AI를 다시 부르지 않습니다/);
  assert.match(await pc.textContent("#kakao-in-text"), /카카오톡 채널로 받은 주문 1건/);
  await pc.click("#kakao-in-import");
  await waitText(pc, "#progress", /받은 주문 1건을 가져왔습니다 — 서버가 이미 AI로 읽어 둔 결과입니다/);
  await pc.click('[role="tab"][data-tab="detail"]');
  const rows = await detail(pc);
  assert.ok(rows.some((r) => /애호박/.test(r) && /105/.test(r)) && rows.some((r) => /대파/.test(r) && /102/.test(r)), rows.join(" / "));
  assert.equal(await pc.textContent("#k-orders"), "1건", "두 글이 한 주문으로 묶였다");
  await pc.click("#run");
  await waitText(pc, "#progress", /다 읽었어요/);
  assert.equal(sb.anthropic.calls.length, 2, "AI 를 다시 부르지 않았다");
  await pc.waitForSelector("#kakao-in", { state: "hidden", timeout: 15000 });
});

test("AI 실패: 그 주문은 기본 방식으로 처리되고 따로 표시된다 → 다시 처리 / 기본 방식으로 넘기기", async () => {
  // 다른 식당: 첫 글은 거래처를 몰라 기다린다 → 거래처를 지정해 둔다 → 다음 글이 오면 수신 직후 사람 손 없이 처리된다
  sb.anthropic.status = 500;                               // Claude 가 계속 오류를 낸다
  const before = sb.anthropic.calls.length;
  await send(skillUrl, "kakao-user-ondal", "무 3개");
  await until("발신자 기록", () => admin("select count(*) from public.kakao_senders where sender_key = 'kakao-user-ondal'") === "1");
  const user = admin("select id from auth.users where email = 'owner@auto.test'");
  sb.db.rpc(user, "kakao_assign_sender", { p_sender: Number(admin("select id from public.kakao_senders where sender_key = 'kakao-user-ondal'")), p_client: "온달고깃집" });
  await send(skillUrl, "kakao-user-ondal", "배추 2포기");
  const row = await until("기본 방식으로 대신 처리", () => autoRows().find((r) => r.client_name === "온달고깃집" && r.status === "done" && r.result.lines.length === 2));
  assert.deepEqual([row.engine, row.cacheable, row.lines, row.auto_lines], ["rule", false, 2, 2], "멈추지 않고 규칙 엔진 결과로 처리됐다");
  assert.ok(["upstream_error", "upstream_busy"].includes(row.ai_error), row.ai_error);
  assert.ok(sb.anthropic.calls.length > before, "AI 를 불러 봤지만 실패했다");
  await poke(pc);
  await visible(pc, "#kakao-auto-fail");
  await waitText(pc, "#kakao-auto-fail-text", /AI 대신 기본 방식으로 읽은 주문 1건/);
  await waitText(pc, "#kakao-auto-text", /서버가 이미 처리함 1건 · 확인 필요 0줄/);
  // 다시 처리: Claude 가 돌아왔다 → 이번에는 AI 로 읽힌다
  sb.anthropic.status = 200;
  await pc.click("#kakao-auto-retry");
  await until("AI 로 다시 처리", () => autoRows().find((r) => r.client_name === "온달고깃집" && r.status === "done" && r.engine === "ai"));
  await pc.waitForSelector("#kakao-auto-fail", { state: "hidden", timeout: 15000 });
  await waitText(pc, "#kakao-auto-text", /AI로 읽음 1건/);
  // 또 실패하게 만들고, 이번에는 "기본 방식으로 넘기기"
  sb.anthropic.status = 500;
  await send(skillUrl, "kakao-user-ondal", "당근 1박스");
  await until("대체 처리", () => autoRows().find((r) => r.client_name === "온달고깃집" && r.status === "done" && r.ai_error && r.result.lines.length === 3));
  await poke(pc);
  await visible(pc, "#kakao-auto-fail");
  await pc.click("#kakao-auto-skip");
  await pc.waitForSelector("#kakao-auto-fail", { state: "hidden", timeout: 15000 });
  assert.equal(autoRows().find((r) => r.client_name === "온달고깃집").ai_error, null);
  sb.anthropic.status = 200;
  // 가져오면 이 주문은 캐시에 없으므로(대체 결과) 기본 방식으로 보이고, '다시 읽기'로 AI 를 부를 수 있다고 알려 준다
  const calls = sb.anthropic.calls.length;
  await pc.click("#kakao-in-import");
  await waitText(pc, "#progress", /받은 주문 3건을 가져왔습니다 — 서버가 아직 AI로 읽지 않은 1건은 기본 방식으로 보여 줍니다\. '다시 읽기'를 누르면 AI로 읽습니다/);
  await pc.click('[role="tab"][data-tab="detail"]');
  const rows = await detail(pc);
  assert.ok(rows.some((r) => /무 3개/.test(r)) && rows.some((r) => /배추 2포기/.test(r)) && rows.some((r) => /당근 1박스/.test(r)) && !rows.some((r) => /무 103개/.test(r)), `기본 방식이 읽은 수량 그대로: ${rows.join(" / ")}`);
  assert.ok(rows.some((r) => /대파 102단/.test(r)), "앞서 AI 로 읽은 주문은 그대로");
  assert.equal(sb.anthropic.calls.length, calls, "가져오기는 AI 를 부르지 않는다");
});

test("기록 탭에 오늘 AI 사용량이 보인다 · 호출 기록에 주문 원문이 없다 · 화면 오류 없음", async () => {
  await pc.click('#nav button[data-view="history"]');
  await visible(pc, "#ai-usage");
  const used = Number(admin("select count(*) from public.ai_calls"));
  const text = await pc.textContent("#ai-usage");
  assert.match(text, new RegExp(`오늘 AI 호출 ${used}건 / 상한 500건 · 그중 서버 자동 처리 ${used}건`));
  assert.match(text, /토큰 입력 [\d,]+ · 출력 [\d,]+/);
  assert.match(text, /실패 \d+건\(기본 방식으로 처리\)/);
  const calls = admin("select coalesce(json_agg(c), '[]')::text from public.ai_calls c");
  for (const word of ["대파", "애호박", "배추", "무 3개"]) assert.ok(!calls.includes(word), `호출 기록에 주문 원문이 없다: ${word}`);
  assert.deepEqual([...new Set(JSON.parse(calls).map((c) => `${c.source}/${c.mode}/${c.user_id}`))], ["auto/single/null"]);
  assert.deepEqual(errors, [], "화면 오류 없음");
  if (deno) console.log("# 서버 함수 kakao-in · auto-process 를 Deno 로 띄워서 확인함(답장 뒤 백그라운드 처리 · 동적 import · SDK 호출)");
});
