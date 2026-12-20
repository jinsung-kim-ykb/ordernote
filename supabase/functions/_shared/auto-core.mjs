// 서버 자동 처리의 알맹이(3단계). 실행 환경(Deno Edge Function / Node 테스트)과 떨어져 있어서 가짜 DB·가짜 모델로 테스트한다.
//
// 하는 일: 카카오톡 채널로 받아 둔 글을 사람 손 없이 주문으로 묶고 → 읽고(기본 규칙 또는 AI) → 검증·매칭하고 → 결과를 저장한다.
// 순서와 코드는 화면과 같다: inbound.js(받은 글 → 붙여넣기와 같은 글) → kakao.js(메시지 → 주문) → core.js(runOrders).
// 로직을 새로 짜지 않는다 — core.js · store.js · kakao.js · inbound.js 는 web/ 의 것을 그대로 복사한 파일이다(scripts/sync-shared.mjs).
//
// 지키는 것 (docs/STAGE3_DESIGN.md)
//  * 서버는 오늘 작업(sessions)·작업공간(workspaces)을 읽기만 한다. 결과는 auto_orders 에만 저장하고,
//    화면에는 담당자가 "받은 주문 가져오기"를 누를 때 들어간다. 서버가 확정하지 않는다.
//  * 같은 주문을 두 번 처리해도 한 번만 반영된다: 유통사 단위 자리표(auto_begin) + 주문 키·입력 해시(auto_plan) + 조건부 저장(auto_save_order).
//  * 거래처를 지정하지 않은 발신자의 글은 처리하지 않고 기다린다(추측으로 거래처를 붙이지 않는다).
//  * AI 가 실패해도 주문은 처리된다: 그 주문만 규칙 엔진 결과로 대신한다(해석기 쪽에서 — ai-core.mjs).
//  * 처리 도중 오류가 난 주문은 다음 실행이 다시 시도하고, 계속 실패하면 DB 가 '처리 실패'로 표시한다.
//  * 로그(log)에는 사유 이름만 넘긴다. 받은 글·토큰은 남기지 않는다.
import "./core.js";
import "./store.js";
import "./kakao.js";
import "./inbound.js";

const ON = globalThis.OrderNote;
const Store = globalThis.OrderNoteStore;
const Kakao = globalThis.OrderNoteKakao;
const Inbound = globalThis.OrderNoteInbound;

export const LEASE_SECONDS = 120;          // 자리표 길이. DB 함수가 저장할 때마다 연장한다
export const MAX_ROUNDS = 10;              // 한 실행이 도는 바퀴 수(주문이 많이 쌓였거나 처리하는 동안 새 글이 계속 와도 여기까지)
export const DEFAULT_BUDGET_MS = 100_000;  // 한 실행이 쓰는 시간. 넘으면 남은 것은 다음 실행에 맡긴다(환경변수 ORDERNOTE_AUTO_BUDGET_MS)
export const CONCURRENCY = 4;              // 한 번에 읽는 주문 수(화면의 서버 AI 추출기와 같다)
export const BATCH = 20;                   // 한 바퀴에 처리하는 주문 수. 더 있으면 같은 실행이 이어서 돈다(환경변수 ORDERNOTE_AUTO_BATCH)
const HASH_VERSION = 1;                    // 입력 해시를 만드는 방식이 바뀌면 올린다(전부 다시 처리된다)

export async function sha256Hex(text) {
  const buf = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export function budgetMs(env) {
  const n = Number.parseInt(env?.ORDERNOTE_AUTO_BUDGET_MS ?? "", 10);
  return Number.isFinite(n) && n >= 1000 ? Math.min(n, 300_000) : DEFAULT_BUDGET_MS;
}

export function batchSize(env) {
  const n = Number.parseInt(env?.ORDERNOTE_AUTO_BATCH ?? "", 10);
  return Number.isFinite(n) && n >= 1 ? Math.min(n, 200) : BATCH;
}

/** 자동 처리를 꺼 두었는가(환경변수 ORDERNOTE_AUTO=off). 끄면 2단계처럼 받아서 쌓아 두기만 한다. */
export function autoDisabled(env) {
  return /^(off|0|false|no)$/i.test(String(env?.ORDERNOTE_AUTO ?? "").trim());
}

const pad = (n) => String(n).padStart(2, "0");
const ymd = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;

/** 받은 날 기준의 기본 납품일: 받은 날 + leadDays, 배송 없는 요일은 건너뛴다. 화면(app.js 의 defaultDeliveryDate)과 같은 규칙. */
export function defaultDelivery(receivedYmd, leadDays, noDeliveryDays) {
  const [y, m, d] = String(receivedYmd).split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + (leadDays ?? 1)));
  const skip = new Set(noDeliveryDays || []);
  for (let i = 0; i < 7 && skip.has(dt.getUTCDay()); i++) dt.setUTCDate(dt.getUTCDate() + 1);
  return ymd(dt);
}

/** 그 주문에 쓸 기본 납품일. 오늘 작업의 납품일이 그 주문을 받은 날보다 이르지 않으면 그 날짜(담당자가 정한 것),
 *  아니면(어제 작업이 그대로 남아 있는 경우) 받은 날 기준의 기본값. 화면의 날짜와 다르면 가져올 때 화면이 날짜만 옮긴다(inbound.js). */
export function baseDateFor(order, ws) {
  const received = order.수신시각.text.slice(0, 10);
  const chosen = ws.session.deliveryDate;
  if (chosen && chosen >= received) return chosen;
  return defaultDelivery(received, ws.settings.leadDays, ws.settings.noDeliveryDays);
}

const minutes = (t) => Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi) / 60000;
const msgKey = (sender, at, text) => `${sender}\n${at}\n${text}`;

/**
 * 받아 둔 글을 화면과 같은 방법으로 주문으로 묶는다.
 *   workspace / session : DB 에서 읽은 작업공간·오늘 작업(Store.joinWorkspace → migrate 로 다시 검증한다)
 *   messages            : 아직 가져가지 않은 받은 글 [{ id, sender_id, at: "YYYY-MM-DD HH:MM", body, kind }]
 *   senders             : 그 발신자들 [{ id, client_name }]  — client_name 이 없으면 거래처 미지정
 * 돌려주는 값
 *   ws          : 합친 작업공간(이 함수 안에서만 쓰는 사본 — 저장하지 않는다)
 *   orders      : 채널 발신자의 주문 전부(오늘 작업에 이미 들어 있는 같은 발신자의 글과 묶인 것 포함). key · 납품일기본 · messageIds 가 붙는다
 *   targets     : 그중 아직 가져가지 않은 글이 든 주문 = 처리 대상
 *   ignoredIds  : 주문이 아닌 글(이모티콘처럼 파서가 버리는 글, 빈 글)
 *   unassignedIds : 거래처 미지정 발신자의 글(처리하지 않고 기다린다)
 */
export function buildOrders({ workspace, session, messages, senders, today }) {
  const ws = Store.joinWorkspace(workspace, session);
  const clientOf = new Map((Array.isArray(senders) ? senders : []).map((s) => [s.id, typeof s.client_name === "string" ? s.client_name.trim() : ""]));
  const assigned = [], unassignedIds = [], ignoredIds = [];
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || typeof m.id !== "number") continue;
    if (clientOf.get(m.sender_id)) assigned.push(m); else unassignedIds.push(m.id);
  }
  const nameOf = (m) => clientOf.get(m.sender_id);

  // 화면의 "받은 주문 가져오기"(web/inbound-ui.js 의 addToSession)와 같은 순서: 받은 글을 붙여넣기와 같은 글로 바꿔 오늘 작업의 글 뒤에 붙인다
  const conv = Inbound.toOursText(assigned, nameOf);
  for (const [label, client] of conv.labels) Store.ensureClient(ws, Store.clientNameFor(ws, client), label);
  const text = Inbound.appendOrders(ws.session.ordersText, conv.text);
  const parsed = Kakao.parseMessages(text, { baseDate: ws.session.baseDate || today });
  const labels = new Set(conv.labels.keys());
  const mine = parsed.messages.filter((m) => labels.has(m.sender));      // 채널 발신자의 글만. 붙여넣은 다른 대화는 화면이 읽는다
  const orders = Kakao.toOrders(mine, { roles: {}, mergeGapMin: ws.settings.mergeGapMin, clientNameFor: (n) => Store.clientNameFor(ws, n), deliveryDate: null });

  // 받은 글 한 건이 파서를 거치면 어떤 메시지가 되는지(발신자·시각·본문)로 번호를 찾는다. 파서가 버리는 글은 주문이 아니다.
  const idsByMsg = new Map();
  for (const m of assigned) {
    const one = Inbound.toOursText([m], nameOf);
    const p = one.count ? Kakao.parseMessages(one.text, { baseDate: today }).messages[0] : null;
    if (!p) { ignoredIds.push(m.id); continue; }
    const k = msgKey(p.sender, p.time.text, p.text);
    if (!idsByMsg.has(k)) idsByMsg.set(k, []);
    idsByMsg.get(k).push(m.id);
  }
  // toOrders 는 발신자마다 시각 순으로 메시지를 차례로 묶는다. 같은 순서로 따라가며 주문마다 받은 글 번호를 붙인다.
  const queue = new Map();
  for (const m of mine.slice().sort((a, b) => minutes(a.time) - minutes(b.time))) {
    if (!queue.has(m.sender)) queue.set(m.sender, []);
    queue.get(m.sender).push(m);
  }
  const seen = new Map();
  for (const o of orders) {
    const part = (queue.get(o.발신자) || []).splice(0, o.메시지수);
    o.messageIds = [...new Set(part.flatMap((p) => idsByMsg.get(msgKey(p.sender, p.time.text, p.text)) || []))].sort((a, b) => a - b);
    o.납품일기본 = baseDateFor(o, ws);
    // 주문 키: core.js 의 runOrders 가 붙이는 것과 같은 식(같은 거래처·같은 분에 둘이면 |2, |3 …)
    const base = `${o.거래처}|${o.수신시각.text}`;
    const n = (seen.get(base) || 0) + 1;
    seen.set(base, n);
    o.key = n === 1 ? base : `${base}|${n}`;
  }
  return { ws, orders, targets: orders.filter((o) => o.messageIds.length > 0), ignoredIds, unassignedIds };
}

/** 결과를 정하는 입력의 해시. 같으면 다시 처리하지 않는다. mode = 읽는 방법('rule' | 'ai'). */
export function inputHash(mode, order) {
  return sha256Hex(JSON.stringify([HASH_VERSION, mode, order.거래처, order.수신시각.text, order.key, order.납품일기본 || "", order.본문]));
}

const errorCode = (e) => (e && typeof e.code === "string" && /^[a-z_]{1,40}$/.test(e.code) ? e.code : "error");

async function pool(items, size, fn) {
  let next = 0;
  const worker = async () => { while (next < items.length) { const i = next++; await fn(items[i]); } };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(size, items.length)) }, worker));
}

/** 한 바퀴: 지금 받아 둔 글을 묶고, 처리할 주문을 정해 읽고, 저장한다. */
async function processRound({ db, org, lease, ctx, interpreter, env }) {
  const built = buildOrders({ workspace: ctx.workspace, session: ctx.session, messages: ctx.messages, senders: ctx.senders, today: ctx.today });
  const { ws, orders, targets } = built;
  const mode = interpreter ? interpreter.mode(ws, env) : "rule";
  const hashes = new Map();
  const planRows = [];
  for (const o of targets) {
    hashes.set(o, await inputHash(mode, o));
    planRows.push({ order_key: o.key, input_hash: hashes.get(o), client_name: o.거래처, at_text: o.수신시각.text, base_date: o.납품일기본,
      body_hash: ON.hashText(o.본문), message_ids: o.messageIds });
  }
  for (const id of built.ignoredIds) planRows.push({ order_key: `!msg:${id}`, input_hash: await sha256Hex(`ignored:${HASH_VERSION}:${id}`), message_ids: [id], ignored: true });
  const plan = await db.plan(org, lease, planRows, batchSize(env));       // 한 바퀴에 정해진 건수까지만(오래된 것부터). 나머지는 다음 바퀴
  if (!plan || plan.ok !== true) throw Object.assign(new Error("plan"), { code: (plan && plan.reason) || "plan_failed" });
  const todoKeys = new Set(Array.isArray(plan.todo) ? plan.todo : []);
  const todo = targets.filter((o) => todoKeys.has(o.key));
  const stats = { orders: targets.length, processed: 0, failed: 0, ai: 0, fallback: 0, duplicate: 0, unassigned: built.unassignedIds.length, ignored: built.ignoredIds.length,
    deferred: Number.isFinite(plan.deferred) ? plan.deferred : 0 };
  if (!todo.length) return stats;

  const catalog = new ON.Catalog(ws.items, ws.clientAliases);
  const history = Store.history(ws);
  const rule = new ON.RuleExtractor(catalog, history);
  // 해석: 기본(규칙) 또는 AI. AI 해석기는 실패한 주문을 스스로 규칙 엔진 결과로 대신한다(ai-core.mjs).
  const reader = mode === "ai" ? interpreter.start({ ws, catalog, history, rule, org, env }) : null;
  const prepared = new Map();
  await pool(todo, CONCURRENCY, async (o) => {
    try {
      prepared.set(o, reader ? await reader.interpret(o) : { ext: await rule.extract(o), engine: "rule", cacheable: false, aiError: null });
    } catch (e) { prepared.set(o, { error: errorCode(e) }); }
    // 주문 하나를 읽을 때마다 자리표를 연장한다(AI 가 느려도 다른 실행이 같은 주문을 또 읽기 시작하지 않게)
    if (db.hold) { try { await db.hold(org, lease); } catch { /* 저장할 때 다시 확인된다 */ } }
  });

  // 검증·매칭: 화면과 같은 runOrders. 이번에 읽지 않은 주문(이미 처리된 것)은 규칙 엔진으로 채운다 — 나중 글이 앞 주문을 고치는 표시 등은 주문 전체를 봐야 한다.
  const extractor = { name: "서버 자동 처리", extract: async (order) => { const p = prepared.get(order); return p && p.ext ? p.ext : rule.extract(order); } };
  let res = null;
  try { res = await ON.runOrders({ orders, catalog, history, extractor, noDeliveryDays: ws.settings.noDeliveryDays }); } catch { res = null; }

  for (const o of todo) {
    const p = prepared.get(o);
    const rows = res ? res.resolved.filter((r) => r.order === o) : [];
    let row;
    if (!p || p.error || !p.ext) row = { status: "error", error: (p && p.error) || "error" };
    else if (!res || rows.some((r) => r.key.endsWith("#fail"))) row = { status: "error", error: "resolve_failed" };
    else {
      row = {
        status: "done", engine: p.engine, cacheable: !!p.cacheable, ai_error: p.aiError || null, result: { lines: p.ext.lines },
        lines: rows.length, pending_lines: rows.filter((r) => r.status === "확인필요").length, auto_lines: rows.filter((r) => r.status === "정상").length,
      };
    }
    const saved = await db.saveOrder(org, lease, { order_key: o.key, input_hash: hashes.get(o), ...row });
    if (!saved || saved.ok !== true) throw Object.assign(new Error("save"), { code: (saved && saved.reason) || "save_failed" });
    if (!saved.applied) { stats.duplicate++; continue; }
    if (row.status !== "done") { stats.failed++; continue; }
    stats.processed++;
    if (row.engine !== "rule") stats.ai++;
    if (row.ai_error) stats.fallback++;
  }
  return stats;
}

/**
 * 한 유통사의 받아 둔 글을 처리한다.
 *   by          : { tokenHash } (카카오 수신 직후) 또는 { userId } (화면이 깨운 경우). 유통사는 DB 가 이것으로 정한다 — 인자로 유통사를 받지 않는다.
 *   db          : DB 함수 묶음
 *     begin({ tokenHash, userId, leaseSeconds }) → auto_begin    context(org, lease) → auto_context
 *     plan(org, lease, rows, limit) → auto_plan                  saveOrder(org, lease, row) → auto_save_order
 *     finish(org, lease, cont) → auto_finish                     hold(org, lease) → auto_hold (자리표 연장. 없어도 된다)
 *   interpreter : AI 해석기(없으면 기본 규칙만). { mode(ws, env) → 'rule' | 'ai', start(shared) → { interpret(order) → { ext, engine, cacheable, aiError } } }
 * 돌려주는 값: { ok, reason?, rounds, orders, processed, failed, ai, fallback, duplicate, unassigned, ignored } — 숫자와 사유 이름만.
 *   reason = 'busy' 는 실패가 아니다: 다른 실행이 돌고 있고, 그 실행이 끝낼 때 한 번 더 돈다.
 * @param {{ db: any, by: any, interpreter?: any, env?: Record<string, string | undefined>, now?: () => number, log?: (code: string) => void }} opts
 */
export async function runAuto({ db, by, interpreter = null, env = {}, now = () => Date.now(), log = (_code) => {} }) {
  const total = { ok: true, rounds: 0, orders: 0, processed: 0, failed: 0, ai: 0, fallback: 0, duplicate: 0, unassigned: 0, ignored: 0 };
  if (autoDisabled(env)) return { ...total, ok: false, reason: "disabled" };
  const started = now();
  const budget = budgetMs(env);
  let ctx;
  try { ctx = await db.begin({ tokenHash: (by && by.tokenHash) || null, userId: (by && by.userId) || null, leaseSeconds: LEASE_SECONDS }); }
  catch { log("begin_failed"); return { ...total, ok: false, reason: "db_error" }; }
  if (!ctx || ctx.ok !== true) {
    const reason = ctx && typeof ctx.reason === "string" && /^[a-z_]+$/.test(ctx.reason) ? ctx.reason : "db_error";
    if (reason !== "busy") log(reason);
    return { ...total, ok: false, reason };
  }
  const org = ctx.org_id, lease = ctx.lease;
  try {
    for (;;) {
      total.rounds++;
      const r = await processRound({ db, org, lease, ctx, interpreter, env });
      for (const k of ["processed", "failed", "ai", "fallback", "duplicate"]) total[k] += r[k];
      for (const k of ["orders", "unassigned", "ignored"]) total[k] = r[k];
      const more = total.rounds < MAX_ROUNDS && now() - started < budget;
      if (r.deferred > 0 && more) {                  // 한 바퀴 몫을 넘는 주문이 남았다: 자리를 쥔 채로 자료를 다시 읽고 이어서
        ctx = await db.context(org, lease);
        if (!ctx || ctx.ok !== true) break;
        continue;
      }
      const fin = await db.finish(org, lease, more);
      if (!fin || !fin.again) break;
      ctx = await db.context(org, lease);            // 처리하는 동안 새 글이 왔다: 자료를 다시 읽고 한 번 더
      if (!ctx || ctx.ok !== true) break;
    }
  } catch (e) {
    log(errorCode(e) === "error" ? "run_failed" : errorCode(e));
    try { await db.finish(org, lease, false); } catch { /* 자리표는 시간이 지나면 풀린다 */ }
    return { ...total, ok: false, reason: "error" };
  }
  return total;
}

/** 화면에 돌려줄 요약(숫자와 사유 이름만). */
export function publicSummary(out) {
  const o = out || {};
  const num = (k) => (Number.isFinite(o[k]) ? o[k] : 0);
  return { ok: o.ok === true, ...(typeof o.reason === "string" ? { reason: o.reason } : {}),
    orders: num("orders"), processed: num("processed"), failed: num("failed"), ai: num("ai"), fallback: num("fallback"), unassigned: num("unassigned") };
}
