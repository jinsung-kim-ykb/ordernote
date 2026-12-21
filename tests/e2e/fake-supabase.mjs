// 테스트용 가짜 Supabase. 실제 프로젝트(*.supabase.co)에 접속할 수 없는 환경에서 화면까지 통째로 확인하기 위한 것.
//   - 정적 파일(이 저장소)을 그대로 내보내고, /web/config.js 만 이 서버 주소로 바꿔 준다
//   - /auth/v1/*      가입·로그인·토큰 갱신·비밀번호 재설정 (GoTrue 가 주는 응답 모양만 흉내)
//   - /rest/v1/rpc/*  진짜 PostgreSQL 에 진짜 마이그레이션(supabase/migrations)을 적용해 그 함수를 그대로 부른다 → RLS·RPC 는 실물
//   - /functions/v1/* 따로 띄운 서버 함수(Deno)로 넘긴다. /functions/v1/kakao-in/<토큰> 은 Deno 가 없어도 함수의 알맹이를 그대로 돌려 받는다
//                     (3단계) 받은 글을 저장한 뒤 자동 처리의 알맹이(auto-core.mjs · ai-core.mjs)를 뒤에서 돌리고, /functions/v1/auto-process 도 여기서 돌린다
//                     (4단계) /functions/v1/ecount 도 여기서 돌린다(이카운트 서버 함수의 알맹이 ecount-core.mjs). 이카운트는 ecount.env 가 가리키는 가짜 서버로만 부른다
//                     (5단계) /functions/v1/notify 도 여기서 돌린다(알림톡 서버 함수의 알맹이 notify-core.mjs). 솔라피는 notify.env 가 가리키는 가짜 발송 서버로만 부른다
//   - /fake-anthropic/v1/messages  Claude API 흉내(가짜 응답). 실제 호출은 하지 않는다
// 사용: import { startFakeSupabase } from "./fake-supabase.mjs"
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { createTestDb, PgError, ROOT } from "../lib/pg.mjs";
import { handleKakaoIn, sha256Hex, tokenFromPath } from "../../supabase/functions/_shared/kakao-in-core.mjs";
import { publicSummary, runAuto } from "../../supabase/functions/_shared/auto-core.mjs";
import { createAiInterpreter } from "../../supabase/functions/_shared/ai-core.mjs";
import { makeCallModel } from "../../supabase/functions/_shared/anthropic-call.mjs";
import { ecountDb, handleEcount, MAX_REQUEST_BYTES as ECOUNT_MAX_BYTES } from "../../supabase/functions/_shared/ecount-core.mjs";
import { handleNotify, MAX_REQUEST_BYTES as NOTIFY_MAX_BYTES, notifyDb } from "../../supabase/functions/_shared/notify-core.mjs";

const MIME = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".mjs": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".csv": "text/csv; charset=utf-8", ".txt": "text/plain; charset=utf-8", ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ".md": "text/markdown; charset=utf-8" };
const b64u = (buf) => Buffer.from(buf).toString("base64url");
const sha = (s) => crypto.createHash("sha256").update(String(s)).digest("hex");

export async function startFakeSupabase({ port = 0, autoconfirm = true, publishableKey = "sb_publishable_test", secretKey = "sb_secret_test" } = {}) {
  const db = createTestDb();
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
  const kid = "test-key-1";
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid, alg: "ES256", use: "sig" }] };
  const state = { autoconfirm, functionsUrl: null, kakaoInUrl: null, kakaoEnv: {}, kakaoLogs: [], anthropic: { calls: [], reply: null, status: 200 }, recovery: new Map(), refresh: new Map(), base: "",
    // 서버 자동 처리(3단계): 수신 함수가 글을 저장한 뒤 뒤에서 돈다. interpreter = AI 해석기(없으면 기본 규칙만), runs = 돌고 있는(돌았던) 실행들
    auto: { enabled: true, interpreter: undefined, hasKey: true, env: {}, logs: [], runs: [], results: [] },
    // 이카운트 서버 함수(4단계): env = 그 함수의 환경변수(비밀값·가짜 이카운트 서버 주소·호출 간격), responses = 브라우저로 나간 응답들(인증 정보가 섞였는지 테스트가 훑는다)
    ecount: { env: {}, logs: [], responses: [] },
    // 알림톡 서버 함수(5단계): env = 그 함수의 환경변수(비밀값·가짜 발송 서버 주소), requests = 브라우저가 보낸 요청들(번호·글을 실어 보내지 않는지), responses = 브라우저로 나간 응답들
    notify: { env: {}, logs: [], requests: [], responses: [] } };

  // 자동 처리의 알맹이(auto-core.mjs)가 쓰는 DB 함수 묶음 — 서버 함수(auto-deno.ts)와 같은 함수를 서버 전용 역할로 부른다
  const autoDb = {
    begin: async (a) => db.rpcService("auto_begin", { p_token_hash: a.tokenHash, p_user: a.userId, p_lease_seconds: a.leaseSeconds }),
    context: async (org, lease) => db.rpcService("auto_context", { p_org: org, p_lease: lease }),
    plan: async (org, lease, rows, limit) => db.rpcService("auto_plan", { p_org: org, p_lease: lease, p_orders: rows, p_limit: limit }),
    hold: async (org, lease) => db.rpcService("auto_hold", { p_org: org, p_lease: lease }),
    saveOrder: async (org, lease, row) => db.rpcService("auto_save_order", { p_org: org, p_lease: lease, p_row: row }),
    finish: async (org, lease, cont) => db.rpcService("auto_finish", { p_org: org, p_lease: lease, p_continue: cont }),
    aiBegin: async (org, limit, model) => db.rpcService("ai_begin_auto", { p_org: org, p_limit: limit, p_model: model }),
    aiFinish: async (id, ok, inTok, outTok, err, meta) => db.rpcService("ai_finish_call2", { p_id: id, p_ok: ok, p_input_tokens: inTok, p_output_tokens: outTok, p_error: err, p_meta: meta }),
  };
  // 자동 처리의 AI: 서버 함수와 같은 해석기(ai-core.mjs)에, Claude API 대신 이 서버의 가짜 응답(anthropic.reply)을 물린다.
  // 요청의 모양은 서버 함수와 같은 코드(anthropic-call.mjs)가 만든다. auto.interpreter 를 넣으면 그것을 대신 쓴다(null = 기본 규칙만).
  const fakeCallModel = makeCallModel(async (params) => {
    const out = anthropicMessage(params, { "x-fake": "auto" });
    if (out.status !== 200) throw Object.assign(new Error("가짜 오류"), { status: out.status });
    return out.json;
  });
  const runAutoHere = (by) => {
    const interpreter = state.auto.interpreter === undefined ? createAiInterpreter({ db: autoDb, callModel: state.auto.hasKey ? fakeCallModel : null, env: state.auto.env })
      : typeof state.auto.interpreter === "function" ? state.auto.interpreter(autoDb) : state.auto.interpreter;
    const p = runAuto({ db: autoDb, by, interpreter, env: state.auto.env, log: (code) => state.auto.logs.push(code) })
      .then((out) => { state.auto.results.push(out); return out; });
    state.auto.runs.push(p.catch(() => null));
    return p;
  };

  const signJwt = (user) => {
    const now = Math.floor(Date.now() / 1000);
    const head = b64u(JSON.stringify({ alg: "ES256", typ: "JWT", kid }));
    const body = b64u(JSON.stringify({ iss: `${state.base}/auth/v1`, sub: user.id, aud: "authenticated", role: "authenticated", email: user.email, iat: now, exp: now + 3600,
      session_id: crypto.randomUUID(), user_metadata: user.user_metadata, app_metadata: { provider: "email" }, is_anonymous: false }));
    const sig = crypto.sign("sha256", Buffer.from(`${head}.${body}`), { key: privateKey, dsaEncoding: "ieee-p1363" });
    return `${head}.${body}.${b64u(sig)}`;
  };
  const verifyJwt = (token) => {
    const [h, b, s] = String(token || "").split(".");
    if (!h || !b || !s) return null;
    if (!crypto.verify("sha256", Buffer.from(`${h}.${b}`), { key: publicKey, dsaEncoding: "ieee-p1363" }, Buffer.from(s, "base64url"))) return null;
    const claims = JSON.parse(Buffer.from(b, "base64url").toString());
    return claims.exp > Date.now() / 1000 ? claims : null;
  };
  const userRow = (where, vars) => {
    const out = db.admin(`select json_build_object('id', id, 'email', email, 'pw', encrypted_password, 'meta', raw_user_meta_data, 'created_at', created_at)::text from auth.users where ${where}`, vars);
    return out ? JSON.parse(out) : null;
  };
  const publicUser = (u, confirmed = true) => ({ id: u.id, aud: "authenticated", role: "authenticated", email: u.email, user_metadata: u.meta || {}, app_metadata: { provider: "email" },
    created_at: u.created_at, ...(confirmed ? { email_confirmed_at: u.created_at, confirmed_at: u.created_at } : {}) });
  const session = (u) => {
    const refresh = crypto.randomBytes(12).toString("hex");
    state.refresh.set(refresh, u.id);
    const user = publicUser(u);
    return { access_token: signJwt(user), token_type: "bearer", expires_in: 3600, expires_at: Math.floor(Date.now() / 1000) + 3600, refresh_token: refresh, user };
  };
  const unconfirmed = new Set();

  const send = (res, status, body, headers = {}) => {
    const data = body == null ? "" : typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json; charset=utf-8", "access-control-allow-origin": "*", "access-control-allow-headers": "*", "access-control-allow-methods": "*", "cache-control": "no-store", ...headers });
    res.end(data);
  };
  const readBody = (req) => new Promise((resolve) => { const chunks = []; req.on("data", (c) => chunks.push(c)); req.on("end", () => resolve(Buffer.concat(chunks))); });
  const authErr = (res, status, code, msg) => send(res, status, { code: status, error_code: code, msg });

  async function auth(req, res, url, body) {
    const p = url.pathname.replace("/auth/v1", "");
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (p === "/signup" && req.method === "POST") {
      const email = String(body.email || "").trim().toLowerCase();
      if (!/^[^@\s]+@[^@\s]+$/.test(email)) return authErr(res, 400, "validation_failed", "Unable to validate email address: invalid format");
      if (String(body.password || "").length < 8) return authErr(res, 422, "weak_password", "Password should be at least 8 characters.");
      if (userRow("email = :'e'", { e: email })) return authErr(res, 422, "user_already_exists", "User already registered");
      db.admin("insert into auth.users (email, encrypted_password, raw_user_meta_data) values (:'e', :'p', :'m'::jsonb)", { e: email, p: sha(body.password), m: JSON.stringify(body.data || {}) });
      const u = userRow("email = :'e'", { e: email });
      if (state.autoconfirm) return send(res, 200, session(u));
      unconfirmed.add(u.id);
      return send(res, 200, { ...publicUser(u, false), confirmation_sent_at: new Date().toISOString() });
    }
    if (p === "/token" && req.method === "POST" && url.searchParams.get("grant_type") === "password") {
      const u = userRow("email = :'e'", { e: String(body.email || "").trim().toLowerCase() });
      if (!u || u.pw !== sha(body.password)) return authErr(res, 400, "invalid_credentials", "Invalid login credentials");
      if (unconfirmed.has(u.id)) return authErr(res, 400, "email_not_confirmed", "Email not confirmed");
      return send(res, 200, session(u));
    }
    if (p === "/token" && req.method === "POST" && url.searchParams.get("grant_type") === "refresh_token") {
      const id = state.refresh.get(body.refresh_token);
      const u = id && userRow("id = :'i'::uuid", { i: id });
      if (!u) return authErr(res, 400, "refresh_token_not_found", "Invalid Refresh Token: Refresh Token Not Found");
      state.refresh.delete(body.refresh_token);
      return send(res, 200, session(u));
    }
    if (p === "/recover" && req.method === "POST") {
      const u = userRow("email = :'e'", { e: String(body.email || "").trim().toLowerCase() });
      if (u) state.recovery.set(u.email, u.id);           // 실제로는 메일로 링크가 간다. 테스트는 recoveryLink() 로 꺼낸다
      return send(res, 200, {});
    }
    const claims = verifyJwt(bearer);
    if (p === "/logout") return send(res, 204, null);
    if (!claims) return authErr(res, 401, "bad_jwt", "invalid JWT");
    const u = userRow("id = :'i'::uuid", { i: claims.sub });
    if (!u) return authErr(res, 403, "user_not_found", "User from sub claim in JWT does not exist");
    if (p === "/user" && req.method === "GET") return send(res, 200, publicUser(u));
    if (p === "/user" && req.method === "PUT") {
      if (body.password != null) {
        if (String(body.password).length < 8) return authErr(res, 422, "weak_password", "Password should be at least 8 characters.");
        db.admin("update auth.users set encrypted_password = :'p' where id = :'i'::uuid", { p: sha(body.password), i: u.id });
      }
      if (body.data) db.admin("update auth.users set raw_user_meta_data = raw_user_meta_data || :'m'::jsonb where id = :'i'::uuid", { m: JSON.stringify(body.data), i: u.id });
      return send(res, 200, publicUser(userRow("id = :'i'::uuid", { i: u.id })));
    }
    return authErr(res, 404, "not_found", "not found");
  }

  function rest(req, res, url, body) {
    const m = /^\/rest\/v1\/rpc\/([a-z_0-9]+)$/.exec(url.pathname);
    if (!m || req.method !== "POST") return send(res, 404, { code: "PGRST125", message: "테스트 서버는 RPC 만 지원합니다" });
    const bearer = (req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const apikey = req.headers.apikey || "";
    try {
      let out;
      if (apikey === secretKey || bearer === secretKey) out = db.rpcService(m[1], body || {});
      else {
        const claims = verifyJwt(bearer);
        if (!claims && bearer && bearer !== publishableKey) return send(res, 401, { code: "PGRST301", message: "JWT expired" });
        out = claims ? db.rpc(claims.sub, m[1], body || {}) : db.rpcAnon(m[1], body || {});
      }
      return out === null ? send(res, 204, null) : send(res, 200, out);
    } catch (e) {
      if (!(e instanceof PgError)) throw e;
      const status = e.code === "42501" ? 403 : e.code === "28000" ? 401 : e.code === "42883" ? 404 : 400;
      return send(res, status, { code: e.code, message: e.message, details: null, hint: null });
    }
  }

  async function functions(req, res, url, raw) {
    const name = (/^\/functions\/v1\/([^/]+)/.exec(url.pathname) || [])[1];
    // 카카오 수신 함수: Deno 로 띄운 진짜 함수(index.ts)가 있으면 그쪽으로 넘기고(주소는 실제 플랫폼처럼 /kakao-in/<토큰>),
    // 없으면 함수의 알맹이(kakao-in-core.mjs)를 이 서버 안에서 그대로 돌린다 — DB 함수 kakao_receive 는 어느 쪽이든 진짜다.
    if (name === "kakao-in" && !state.kakaoInUrl) {
      const out = await handleKakaoIn({
        method: req.method, pathname: url.pathname, rawBody: raw ? raw.toString("utf8") : "", env: state.kakaoEnv,
        log: (code) => state.kakaoLogs.push(code),
        db: { receive: async (a) => db.rpcService("kakao_receive", { p_token_hash: a.tokenHash, p_sender_key: a.senderKey, p_text: a.text, p_kind: a.kind,
          p_plusfriend_key: a.plusfriendKey, p_is_friend: a.isFriend, p_rate_per_min: a.ratePerMin }) },
      });
      send(res, out.status, out.body);
      // 진짜 수신 함수(index.ts)처럼: 답장을 보낸 뒤에, 새로 저장됐을 때만 자동 처리를 뒤에서 돌린다
      const token = out.stored ? tokenFromPath(url.pathname) : null;
      if (token && state.auto.enabled) setImmediate(async () => { try { await runAutoHere({ tokenHash: await sha256Hex(token) }); } catch { state.auto.logs.push("auto_failed"); } });
      return;
    }
    // 자동 처리 함수(auto-process): 로그인한 사용자의 유통사 글을 지금 처리한다. Deno 로 띄운 진짜 함수가 있으면 그쪽으로 넘기고,
    // 없으면 알맹이를 이 서버 안에서 그대로 돌린다.
    if (name === "auto-process" && state.autoProcessUrl) {
      const headers = { ...req.headers }; delete headers.host; delete headers["content-length"];
      const r = await fetch(state.autoProcessUrl + "/", { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw });
      const h = {}; r.headers.forEach((v, k) => { if (!["content-encoding", "transfer-encoding", "content-length"].includes(k)) h[k] = v; });
      res.writeHead(r.status, h); return res.end(Buffer.from(await r.arrayBuffer()));
    }
    if (name === "auto-process") {
      if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
      const claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
      if (!claims) return send(res, 401, { error: "unauthorized" });
      try { return send(res, 200, publicSummary(await runAutoHere({ userId: claims.sub }))); }
      catch { return send(res, 500, { error: "server_error" }); }
    }
    // 이카운트 함수(ecount): Deno 로 띄운 진짜 함수가 있으면 그쪽으로 넘기고, 없으면 알맹이를 이 서버 안에서 그대로 돌린다(DB 함수는 어느 쪽이든 진짜).
    if (name === "ecount") {
      let status, text;
      if (state.ecountUrl) {
        const headers = { ...req.headers }; delete headers.host; delete headers["content-length"];
        const r = await fetch(state.ecountUrl + "/", { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw });
        status = r.status; text = await r.text();
      } else {
        if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
        const claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
        if (!claims) return send(res, 401, { error: "unauthorized" });
        let body = null;
        if (raw && raw.length <= ECOUNT_MAX_BYTES) { try { body = JSON.parse(raw.toString("utf8")); } catch { body = null; } }
        const out = await handleEcount({ body, userId: claims.sub, db: ecountDb(async (fn, args) => db.rpcService(fn, args)), fetchImpl: fetch, env: state.ecount.env, log: (code) => state.ecount.logs.push(code) });
        status = out.status; text = JSON.stringify(out.body);
      }
      state.ecount.responses.push(text);
      return send(res, status, text);
    }
    // 알림톡 함수(notify): 이카운트 함수와 같은 방식 — Deno 로 띄운 진짜 함수가 있으면 그쪽으로, 없으면 알맹이(notify-core.mjs)를 이 서버 안에서 돌린다.
    if (name === "notify") {
      let status, text;
      if (state.notifyUrl) {
        const headers = { ...req.headers }; delete headers.host; delete headers["content-length"];
        const r = await fetch(state.notifyUrl + "/", { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw });
        status = r.status; text = await r.text();
      } else {
        if (req.method !== "POST") return send(res, 405, { error: "method_not_allowed" });
        const claims = verifyJwt((req.headers.authorization || "").replace(/^Bearer\s+/i, ""));
        if (!claims) return send(res, 401, { error: "unauthorized" });
        let body = null;
        if (raw && raw.length <= NOTIFY_MAX_BYTES) { try { body = JSON.parse(raw.toString("utf8")); } catch { body = null; } }
        const out = await handleNotify({ body, userId: claims.sub, db: notifyDb(async (fn, args) => db.rpcService(fn, args)), fetchImpl: fetch, env: state.notify.env, log: (code) => state.notify.logs.push(code) });
        status = out.status; text = JSON.stringify(out.body);
      }
      state.notify.requests.push(raw ? raw.toString("utf8") : "");
      state.notify.responses.push(text);
      return send(res, status, text);
    }
    const base = name === "kakao-in" ? state.kakaoInUrl : state.functionsUrl;
    if (!base) return send(res, 404, { error: "함수 서버가 떠 있지 않습니다" });
    const target = base + (name === "kakao-in" ? url.pathname.replace(/^\/functions\/v1/, "") : url.pathname.replace(/^\/functions\/v1\/[^/]+/, "")) + url.search;
    const headers = { ...req.headers }; delete headers.host; delete headers["content-length"];
    const r = await fetch(target, { method: req.method, headers, body: ["GET", "HEAD"].includes(req.method) ? undefined : raw });
    const h = {}; r.headers.forEach((v, k) => { if (!["content-encoding", "transfer-encoding", "content-length"].includes(k)) h[k] = v; });
    res.writeHead(r.status, h); res.end(Buffer.from(await r.arrayBuffer()));
  }

  /** Claude API 흉내. reply(요청 본문) 이 { lines } 를 주면 그 JSON 을 글로 답하고, { content: [...] } 를 주면 그대로(도구 호출 흉내) 답한다. */
  function anthropicMessage(body, headers = {}) {
    state.anthropic.calls.push({ headers, body });
    if (state.anthropic.status !== 200) return { status: state.anthropic.status, json: { type: "error", error: { type: "api_error", message: "가짜 오류" } } };
    const reply = typeof state.anthropic.reply === "function" ? state.anthropic.reply(body) : state.anthropic.reply;
    const raw = reply && Array.isArray(reply.content);
    return { status: 200, json: { id: "msg_test", type: "message", role: "assistant", model: body.model,
      content: raw ? reply.content : [{ type: "text", text: JSON.stringify(reply ?? { lines: [] }) }],
      stop_reason: raw ? (reply.stop_reason || "tool_use") : "end_turn", stop_sequence: null, usage: { input_tokens: 1234, output_tokens: 56 } } };
  }
  function fakeAnthropic(req, res, body) {
    const out = anthropicMessage(body, req.headers);
    return send(res, out.status, out.json);
  }

  function serveStatic(res, url) {
    if (url.pathname === "/web/config.js") {
      return send(res, 200, `window.ORDERNOTE_CONFIG = Object.assign(${JSON.stringify({ supabaseUrl: state.base, supabaseKey: publishableKey })}, window.ORDERNOTE_CONFIG || {});`, { "content-type": MIME[".js"] });
    }
    const rel = decodeURIComponent(url.pathname === "/" ? "/index.html" : url.pathname);
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return send(res, 404, "not found", { "content-type": "text/plain" });
    return send(res, 200, fs.readFileSync(file), { "content-type": MIME[path.extname(file)] || "application/octet-stream" });
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, state.base || "http://127.0.0.1");
      if (req.method === "OPTIONS") return send(res, 204, null);
      const raw = ["POST", "PUT", "PATCH", "DELETE"].includes(req.method) ? await readBody(req) : null;
      const json = () => { try { return raw && raw.length ? JSON.parse(raw.toString("utf8")) : {}; } catch { return {}; } };
      if (url.pathname.startsWith("/auth/v1/")) return await auth(req, res, url, json());
      if (url.pathname.startsWith("/rest/v1/")) return rest(req, res, url, json());
      if (url.pathname.startsWith("/functions/v1/")) return await functions(req, res, url, raw);
      if (url.pathname === "/fake-anthropic/v1/messages") return fakeAnthropic(req, res, json());
      return serveStatic(res, url);
    } catch (e) {
      console.error("[fake-supabase]", e);
      send(res, 500, { message: String(e.message || e) });
    }
  });
  await new Promise((r) => server.listen(port, "127.0.0.1", r));
  state.base = `http://127.0.0.1:${server.address().port}`;

  return {
    url: state.base, db, jwks, publishableKey, secretKey, anthropic: state.anthropic,
    setAutoconfirm(on) { state.autoconfirm = on; },
    confirmEmail(email) { const u = userRow("email = :'e'", { e: email }); if (u) unconfirmed.delete(u.id); },
    /** 비밀번호 재설정 메일에 들어 있을 링크(메일 대신 여기서 꺼낸다). */
    recoveryLink(email) {
      const id = state.recovery.get(email);
      const u = id && userRow("id = :'i'::uuid", { i: id });
      if (!u) return null;
      const s = session(u);
      return `${state.base}/#access_token=${s.access_token}&expires_in=3600&expires_at=${s.expires_at}&refresh_token=${s.refresh_token}&token_type=bearer&type=recovery`;
    },
    setFunctionsUrl(u) { state.functionsUrl = u; },
    /** 카카오 수신 함수(kakao-in)를 Deno 로 따로 띄웠을 때 그 주소. 안 주면 함수의 알맹이를 이 서버 안에서 돌린다. */
    setKakaoInUrl(u) { state.kakaoInUrl = u; },
    kakaoLogs: state.kakaoLogs,
    /** 자동 처리 함수(auto-process)를 Deno 로 따로 띄웠을 때 그 주소. 안 주면 함수의 알맹이를 이 서버 안에서 돌린다. */
    setAutoProcessUrl(u) { state.autoProcessUrl = u; },
    /** 이카운트 함수(ecount)를 Deno 로 따로 띄웠을 때 그 주소. 안 주면 함수의 알맹이를 이 서버 안에서 돌린다. */
    setEcountUrl(u) { state.ecountUrl = u; },
    /** 이카운트 함수의 환경변수(ecount.env)와 로그·브라우저로 나간 응답. */
    ecount: state.ecount,
    /** 알림톡 함수(notify)를 Deno 로 따로 띄웠을 때 그 주소. 안 주면 함수의 알맹이를 이 서버 안에서 돌린다. */
    setNotifyUrl(u) { state.notifyUrl = u; },
    /** 알림톡 함수의 환경변수(notify.env)와 로그·브라우저가 보낸 요청·브라우저로 나간 응답. */
    notify: state.notify,
    /** 서버 자동 처리(3단계) 설정과 기록. auto.enabled = false 면 2단계처럼 쌓아 두기만 한다. auto.interpreter 에 AI 해석기를 넣는다. */
    auto: state.auto,
    autoDb,
    /** 뒤에서 도는 자동 처리가 모두 끝날 때까지 기다린다(수신 직후에 건 것 포함). */
    async autoIdle() {
      for (let i = 0; i < 50; i++) {
        await new Promise((r) => setTimeout(r, 30));
        const n = state.auto.runs.length;
        await Promise.all(state.auto.runs);
        if (n === state.auto.runs.length) return;
      }
    },
    /** 서버 함수(Deno)에 넘길 환경변수. Anthropic 호출은 이 서버의 가짜 응답으로 간다. */
    functionEnv(extra = {}) {
      return { SUPABASE_URL: state.base, SUPABASE_PUBLISHABLE_KEY: publishableKey, SUPABASE_SECRET_KEY: secretKey, SUPABASE_JWKS: JSON.stringify(jwks),
        ANTHROPIC_API_KEY: "test-key-not-real", ANTHROPIC_BASE_URL: `${state.base}/fake-anthropic`, ...extra };
    },
    async stop() { await new Promise((r) => { server.closeAllConnections?.(); server.close(r); }); db.drop(); },
  };
}

// 직접 실행하면 손으로 눌러 볼 수 있게 서버만 띄운다: node tests/e2e/fake-supabase.mjs [포트]
if (import.meta.url === `file://${process.argv[1]}`) {
  const s = await startFakeSupabase({ port: Number(process.argv[2]) || 8787 });
  console.log(`가짜 Supabase + 오더노트: ${s.url}  (Ctrl+C 로 종료)`);
  process.on("SIGINT", async () => { await s.stop(); process.exit(0); });
}
