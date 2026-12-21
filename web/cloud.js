/* 서버(Supabase) 연결부 — 로그인·RPC 호출을 얇게 감싼다. 화면 코드는 supabase-js 를 직접 만지지 않는다.
 * 브라우저에서는 window.OrderNoteCloud, Node(테스트)에서는 require() 로 쓴다.
 * 서버 설정(web/config.js)이 비어 있으면 이 파일은 아무 일도 하지 않는다. */
(function (root) {
  "use strict";

  /** code: 서버가 알려 준 오류 이름(예: invite_expired). network: 연결 문제라 나중에 다시 해 볼 만한 오류. */
  class CloudError extends Error {
    constructor(code, message, extra) { super(message || code); this.name = "CloudError"; this.code = code; Object.assign(this, extra || {}); }
  }

  const NETWORK_RE = /failed to fetch|networkerror|load failed|network request failed|fetch failed|err_internet|timed? ?out/i;

  // 사용자에게 보여 줄 문구. 내부 정보(SQL 오류·키)는 화면에 내지 않는다.
  const MESSAGES = {
    network: "서버에 연결하지 못했습니다. 인터넷 연결을 확인해 주세요.",
    not_authenticated: "로그인이 필요합니다. 다시 로그인해 주세요.",
    unauthorized: "로그인이 만료됐습니다. 다시 로그인해 주세요.",
    no_org: "아직 소속된 유통사가 없습니다.",
    owner_only: "대표만 할 수 있는 일입니다.",
    already_member: "이미 유통사에 소속되어 있습니다. 한 계정은 유통사 한 곳에만 속할 수 있습니다.",
    invalid_name: "이름을 1~40자로 적어 주세요.",
    invite_not_found: "초대 코드를 찾지 못했습니다. 코드를 다시 확인해 주세요.",
    invite_used: "이미 사용한 초대 코드입니다. 대표에게 새 코드를 받아 주세요.",
    invite_expired: "만료된 초대 코드입니다(7일). 대표에게 새 코드를 받아 주세요.",
    too_many_invites: "쓰지 않은 초대 코드가 너무 많습니다. 안 쓰는 코드를 지운 뒤 다시 만들어 주세요.",
    cannot_remove_self: "자기 자신은 내보낼 수 없습니다.",
    member_not_found: "그 직원을 찾지 못했습니다.",
    owner_cannot_leave: "대표는 나갈 수 없습니다. 유통사를 삭제해야 합니다.",
    owner_must_delete_org: "대표는 유통사를 먼저 삭제해야 계정을 지울 수 있습니다.",
    confirm_mismatch: "유통사 이름이 일치하지 않습니다.",
    too_large: "데이터가 너무 큽니다.",
    // 카카오톡 채널 수신
    not_editor: "오늘 작업을 편집 중인 사람만 받은 주문을 가져올 수 있습니다.",
    sender_not_found: "그 발신자를 찾지 못했습니다.",
    invalid_reply: "답장 문구를 1~300자로 적어 주세요.",
    no_token: "스킬 주소를 먼저 만들어 주세요.",
    too_many: "한 번에 가져올 수 있는 건수를 넘었습니다. 나눠서 가져와 주세요.",
    // 이카운트에 직접 입력
    not_connected: "이카운트 연결이 없습니다. 설정에서 대표가 연결해 주세요.",
    not_confirmed: "납품분을 확정한 뒤에 보낼 수 있습니다. (확정이 아직 서버에 저장되지 않았을 수 있습니다 — 잠시 뒤 다시 눌러 주세요.)",
    key_required: "API 인증키를 넣어 주세요.",
    slip_not_found: "그 전표 기록을 찾지 못했습니다(이미 처리했을 수 있습니다).",
    // 로그인(Auth)
    invalid_credentials: "이메일 또는 비밀번호가 맞지 않습니다.",
    email_not_confirmed: "이메일 확인이 아직 안 됐습니다. 받은 메일의 링크를 눌러 주세요.",
    user_already_exists: "이미 가입한 이메일입니다. 로그인해 주세요.",
    email_exists: "이미 가입한 이메일입니다. 로그인해 주세요.",
    weak_password: "비밀번호가 너무 약합니다. 8자 이상으로 정해 주세요.",
    same_password: "지금 쓰는 비밀번호와 다른 비밀번호를 넣어 주세요.",
    validation_failed: "이메일 형식을 확인해 주세요.",
    email_address_invalid: "이메일 형식을 확인해 주세요.",
    over_email_send_rate_limit: "메일을 너무 자주 보냈습니다. 잠시 뒤 다시 시도해 주세요.",
    over_request_rate_limit: "요청이 너무 많습니다. 잠시 뒤 다시 시도해 주세요.",
    signup_disabled: "지금은 가입을 받지 않습니다.",
    session_missing: "로그인이 필요합니다. 다시 로그인해 주세요.",
    // AI 호출
    daily_limit: "오늘 AI 호출 상한을 다 썼습니다.",
    invalid_input: "주문 내용을 서버가 받아들이지 않았습니다.",
    upstream_error: "AI 응답을 받지 못했습니다.",
    upstream_busy: "AI 서버가 바쁩니다.",
    timeout: "AI 응답이 제때 오지 않았습니다.",
    tool_limit: "AI가 정해진 횟수 안에 읽기를 끝내지 못했습니다.",
    invalid_output: "AI 응답이 형식에 맞지 않았습니다.",
    server_error: "서버에서 처리하지 못했습니다.",
    refused: "AI가 이 주문의 해석을 거절했습니다.",
    not_configured: "서버에 AI 설정이 아직 되어 있지 않습니다.",
  };
  function describeError(e) {
    const code = e && e.code;
    if (code && Object.prototype.hasOwnProperty.call(MESSAGES, code)) return MESSAGES[code];
    if (e && e.network) return MESSAGES.network;
    return "처리하지 못했습니다. 잠시 뒤 다시 시도해 주세요.";
  }

  /** supabase-js 클라이언트를 받아 오더노트가 쓰는 호출만 내놓는다. */
  function createApi(sb) {
    async function rpc(fn, args) {
      let res;
      try { res = await sb.rpc(fn, args || {}); }
      catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
      const { data, error, status } = res;
      if (!error) return data;
      const msg = String(error.message || "");
      if (!status || status >= 500 || NETWORK_RE.test(msg)) throw new CloudError("network", msg, { network: true, status });
      if (status === 401) throw new CloudError("unauthorized", msg, { status });
      // 우리 RPC 는 raise exception '<오류이름>' 으로 알려 준다
      throw new CloudError(/^[a-z_]+$/.test(msg) ? msg : String(error.code || "error"), msg, { status, pg: error.code });
    }

    const authCall = async (fn) => {
      let res;
      try { res = await fn(); }
      catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
      const err = res && res.error;
      if (!err) return res.data;
      const network = err.name === "AuthRetryableFetchError" || NETWORK_RE.test(String(err.message || "")) || (err.status >= 500);
      throw new CloudError(network ? "network" : String(err.code || "auth_error"), String(err.message || ""), { network, status: err.status });
    };

    const auth = {
      /** 저장된 로그인 상태. 연결이 안 돼 토큰을 갱신하지 못한 경우 network 오류를 던진다. */
      async session() { const d = await authCall(() => sb.auth.getSession()); return (d && d.session) || null; },
      async signUp(email, password, name, redirectTo) {
        const d = await authCall(() => sb.auth.signUp({ email, password, options: { emailRedirectTo: redirectTo, data: { name: name || "", agreed_terms_at: new Date().toISOString() } } }));
        return { session: (d && d.session) || null, needsConfirm: !(d && d.session) };
      },
      async signIn(email, password) { const d = await authCall(() => sb.auth.signInWithPassword({ email, password })); return d.session; },
      async signOut() { try { await sb.auth.signOut({ scope: "local" }); } catch { /* 연결이 없어도 이 브라우저에서는 로그아웃 */ } },
      async requestReset(email, redirectTo) { await authCall(() => sb.auth.resetPasswordForEmail(email, { redirectTo })); },
      async updatePassword(password) { await authCall(() => sb.auth.updateUser({ password })); },
      onChange(cb) { return sb.auth.onAuthStateChange((event, session) => cb(event, session)); },
    };

    return {
      rpc, auth,
      myContext: () => rpc("my_context"),
      createOrg: (name, displayName) => rpc("create_org", { p_name: name, p_display_name: displayName || "" }),
      joinOrg: (code, displayName) => rpc("join_org", { p_code: code, p_display_name: displayName || "" }),
      renameOrg: (name) => rpc("rename_org", { p_name: name }),
      setDisplayName: (name) => rpc("set_display_name", { p_name: name }),
      listMembers: () => rpc("list_members"),
      removeMember: (userId) => rpc("remove_member", { p_user: userId }),
      leaveOrg: () => rpc("leave_org"),
      createInvite: () => rpc("create_invite"),
      listInvites: () => rpc("list_invites"),
      revokeInvite: (code) => rpc("revoke_invite", { p_code: code }),
      deleteOrg: (confirmName) => rpc("delete_org", { p_confirm: confirmName }),
      deleteAccount: () => rpc("delete_account"),
      // 저장
      loadState: (workspace, session) => rpc("load_state", { p_workspace: !!workspace, p_session: !!session }),
      saveWorkspace: (expected, data) => rpc("save_workspace", { p_expected: expected, p_data: data }),
      saveSession: (expected, data, client) => rpc("save_session", { p_expected: expected, p_data: data, p_client: client }),
      touchState: (client, claim, force) => rpc("touch_state", { p_client: client, p_claim: !!claim, p_force: !!force }),
      releaseSession: (client) => rpc("release_session", { p_client: client }),
      // 카카오톡 채널로 받은 주문(2단계). 받은 글은 서버 함수 kakao-in 이 저장하고, 화면은 보고 가져가기만 한다.
      kakaoSettings: () => rpc("kakao_settings"),
      kakaoRotateToken: () => rpc("kakao_rotate_token"),
      kakaoUpdateSettings: (enabled, reply) => rpc("kakao_update_settings", { p_enabled: enabled ?? null, p_reply: reply ?? null }),
      kakaoPendingCount: () => rpc("kakao_pending_count"),
      kakaoPending: (limit) => rpc("kakao_pending", { p_limit: limit || 200 }),
      kakaoTake: (client, ids) => rpc("kakao_take", { p_client: client, p_ids: ids }),
      kakaoAssignSender: (senderId, clientName) => rpc("kakao_assign_sender", { p_sender: senderId, p_client: clientName || "" }),
      kakaoBlockSender: (senderId, blocked) => rpc("kakao_block_sender", { p_sender: senderId, p_blocked: blocked !== false }),
      kakaoForgetSender: (senderId) => rpc("kakao_forget_sender", { p_sender: senderId }),
      kakaoSenders: () => rpc("kakao_senders"),
      // 서버 자동 처리(3단계). 서버가 받은 글을 이미 읽어 둔 결과를 보고 가져온다. 처리 자체는 서버 함수가 한다.
      autoStatus: () => rpc("auto_status"),
      autoResults: (limit) => rpc("auto_results", { p_limit: limit || 500 }),
      autoRetry: () => rpc("auto_retry"),
      autoSkipFailed: () => rpc("auto_skip_failed"),
      aiUsageSummary: () => rpc("ai_usage_summary"),
      /** 받아 둔 글을 지금 처리하라고 서버 함수(auto-process)를 깨운다. 본문은 보내지 않는다 — 무엇을 어떻게 처리할지는 서버가 정한다. */
      async autoRun() {
        let res;
        try { res = await sb.functions.invoke("auto-process", { body: {} }); }
        catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
        if (!res.error) return res.data;
        const ctx = res.error.context;
        if (ctx && typeof ctx.status === "number") throw new CloudError(ctx.status === 401 ? "unauthorized" : ctx.status === 404 ? "not_found" : "server_error", "auto-process", { status: ctx.status });
        throw new CloudError("network", String(res.error.message || ""), { network: true });
      },
      // 이카운트에 직접 입력(4단계). 이카운트는 서버 함수 ecount 만 부른다 — 브라우저는 이카운트를 직접 부르지 않고, 인증키는 다시 내려오지 않는다.
      ecountSettings: () => rpc("ecount_settings"),
      ecountDisconnect: () => rpc("ecount_disconnect"),
      ecountResume: () => rpc("ecount_resume"),
      ecountResolveUnknown: (id, exists, slipNo) => rpc("ecount_resolve_unknown", { p_id: id, p_exists: !!exists, p_slip_no: slipNo || null }),
      ecountHistory: (limit) => rpc("ecount_history", { p_limit: limit || 30 }),
      /** 서버 함수 ecount: { action: "connect" | "test" | "preview" | "send", … }. 2xx 가 아니면 서버가 준 오류 이름으로 던진다. */
      async ecount(payload) {
        let res;
        try { res = await sb.functions.invoke("ecount", { body: payload }); }
        catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
        if (!res.error) return res.data;
        const ctx = res.error.context;
        if (ctx && typeof ctx.status === "number") {
          let body = null;
          try { body = await ctx.json(); } catch { body = null; }
          const code = body && typeof body.error === "string" && /^[a-z_]+$/.test(body.error) ? body.error : ctx.status === 401 ? "unauthorized" : ctx.status === 404 ? "not_found" : "server_error";
          throw new CloudError(code, code, { status: ctx.status });
        }
        throw new CloudError("network", String(res.error.message || ""), { network: true });
      },
      // 확인서를 알림톡으로 보내기(5단계). 솔라피는 서버 함수 notify 만 부른다 — 브라우저는 솔라피를 직접 부르지 않고, 키는 다시 내려오지 않는다.
      // 브라우저는 "어느 날 확정분의 어느 거래처"만 고른다. 받는 번호와 글은 서버가 저장된 데이터에서 직접 가져온다.
      notifySettings: () => rpc("notify_settings"),
      notifyDisconnect: () => rpc("notify_disconnect"),
      notifyResume: () => rpc("notify_resume"),
      notifyResolveUnknown: (id, went) => rpc("notify_resolve_unknown", { p_id: id, p_went: !!went }),
      notifyHistory: (limit) => rpc("notify_history", { p_limit: limit || 30 }),
      /** 서버 함수 notify: { action: "connect" | "test" | "preview" | "send", … }. 2xx 가 아니면 서버가 준 오류 이름으로 던진다(why = 틀린 칸의 이름). */
      async notify(payload) {
        let res;
        try { res = await sb.functions.invoke("notify", { body: payload }); }
        catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
        if (!res.error) return res.data;
        const ctx = res.error.context;
        if (ctx && typeof ctx.status === "number") {
          let body = null;
          try { body = await ctx.json(); } catch { body = null; }
          const code = body && typeof body.error === "string" && /^[a-z_]+$/.test(body.error) ? body.error : ctx.status === 401 ? "unauthorized" : ctx.status === 404 ? "not_found" : "server_error";
          throw new CloudError(code, code, { status: ctx.status, why: body && typeof body.why === "string" ? body.why : "" });
        }
        throw new CloudError("network", String(res.error.message || ""), { network: true });
      },
      /** AI 해석(서버 함수 extract). 주문 원문·거래처·날짜만 보낸다 — 프롬프트는 서버가 만든다. 키는 서버에만 있다. */
      async extract(payload) {
        let res;
        try { res = await sb.functions.invoke("extract", { body: payload }); }
        catch (e) { throw new CloudError("network", String((e && e.message) || e), { network: true }); }
        if (!res.error) return res.data;
        const ctx = res.error.context;                       // 서버가 2xx 가 아닌 응답을 준 경우: Response
        if (ctx && typeof ctx.status === "number") {
          let body = null;
          try { body = await ctx.json(); } catch { body = null; }
          const code = body && typeof body.error === "string" && /^[a-z_]+$/.test(body.error) ? body.error : ctx.status === 401 ? "unauthorized" : "upstream_error";
          throw new CloudError(code, code, { status: ctx.status, used: body && body.used, limit: body && body.limit });
        }
        throw new CloudError("network", String(res.error.message || ""), { network: true });
      },
    };
  }

  /** 서버 쪽 AI 로 주문을 읽는 추출기(app.js 의 FallbackExtractor 안에 넣어 쓴다).
   *  하루 상한 초과·설정 없음·권한 없음이면 멈춤 표시(stopped)를 하고, 그 뒤 주문은 서버를 부르지 않고 바로 실패시켜
   *  FallbackExtractor 가 기본(규칙) 방식으로 처리하게 한다 — 밤에 멈추지 않는다. */
  function createServerExtractor(api, ON, { name = "AI", concurrency = 4 } = {}) {
    const STOP = {
      daily_limit: (e) => `오늘 AI 호출 상한${e.limit ? `(${e.limit}건)` : ""}을 다 썼습니다.`,
      not_configured: () => "서버에 AI 설정(API 키)이 아직 되어 있지 않습니다.",
      unauthorized: () => "로그인이 만료되어 AI 해석을 멈췄습니다. 다시 로그인해 주세요.",
      no_org: () => "유통사 소속이 확인되지 않아 AI 해석을 멈췄습니다.",
    };
    // 여러 건을 동시에 부르면 응답이 순서대로 오지 않는다: 오늘 사용량은 가장 큰 값을 남긴다
    const noteUsage = (u) => { if (u && Number.isFinite(u.used) && (!ex.usage || u.used >= ex.usage.used)) ex.usage = { used: u.used, limit: u.limit }; };
    const ex = {
      name, concurrency, stopped: "", usage: null,
      async extract(order) {
        if (ex.stopped) throw Object.assign(new Error(ex.stopped), { retry: false });
        let data;
        try {
          data = await api.extract({ 거래처: order.거래처, 수신시각: order.수신시각.text, 본문: order.본문, ...(order.납품일기본 ? { 납품일기본: order.납품일기본 } : {}) });
        } catch (e) {
          if (e && Object.prototype.hasOwnProperty.call(STOP, e.code)) ex.stopped = STOP[e.code](e);
          if (e && e.code === "daily_limit") noteUsage({ used: e.used, limit: e.limit });
          // 연결 문제·일시적인 업스트림 오류만 한 번 더 해 본다. 입력 거절·상한 초과는 다시 해도 같다.
          const retry = !ex.stopped && !!e && (e.network || e.code === "upstream_error" || e.code === "upstream_busy" || e.code === "timeout");
          throw Object.assign(new Error(describeError(e)), { retry });
        }
        noteUsage(data && data.usage);
        return ON.validateExtracted({ lines: data && data.lines }, order);     // 서버가 검증했어도 화면에 넣기 전에 한 번 더
      },
    };
    return ex;
  }

  // ============================================================ 동기화
  // 화면의 작업공간(ws) 하나를 서버의 두 행(오래 가는 데이터 workspaces / 오늘 작업 sessions)과 맞춘다.
  //
  //  * 저장: save(ws) 를 부르면 먼저 이 브라우저에 임시 저장하고(끊겨도 남는다), 바뀐 조각만 서버로 올린다.
  //  * 덮어쓰기 금지: 올릴 때 "내가 본 버전"을 같이 보낸다. 서버가 거부하면(다른 사람이 먼저 저장)
  //    내 변경분은 따로 보관하고(getConflict) 최신본을 화면에 다시 올린다(onRemote). 말없이 지우지 않는다.
  //  * 오늘 작업은 한 번에 한 창만 편집한다. 편집자가 아니면 오늘 작업을 올리지 않고 서버 것을 따라간다.
  //  * 끊기면 '오프라인' 상태로 계속 일하고, 다시 연결되면 올린다. 그 사이 남이 저장했으면 위의 충돌 처리.
  //
  // 화면·타이머·네트워크와 떨어져 있어 Node 에서 가짜 서버로 테스트한다(web/cloud.test.cjs).
  const CACHE_PREFIX = "ordernote.cloud.v1.";
  const UNKNOWN = "\u0000";             // "서버에 올라간 내용을 모른다"(임시 저장에서 되살린 미저장분)

  function createSync(opts) {
    const { api, Store, orgId, userId, clientId } = opts;
    const storage = opts.storage || null;
    const now = opts.now || (() => Date.now());
    const useTimers = opts.timers !== false;
    const on = { status: opts.onStatus || (() => {}), remote: opts.onRemote || (() => {}), editor: opts.onEditor || (() => {}), gone: opts.onGone || (() => {}) };
    const cacheKey = `${CACHE_PREFIX}${orgId}`;
    const conflictKey = `${cacheKey}.conflict`;

    const base = { ws: { version: -1, json: "{}" }, sess: { version: -1, json: "{}" } };         // 서버가 확인해 준 마지막 내용(-1 = 아직 모름)
    const local = { wsJson: "{}", sessJson: "{}" };                                              // 화면의 지금 내용
    let isEditor = false, editor = null, online = true, busy = false, stopped = false, started = false;
    let savedAt = null, conflict = null, lastError = null, cacheOk = true, retryMs = 3000;
    let pushTimer = null, pollTimer = null;
    let chain = Promise.resolve();
    const exclusive = (fn) => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };   // 올리기와 확인이 겹치지 않게 한 줄로

    const splitJson = (ws) => { const s = Store.splitWorkspace(ws); return { wsJson: JSON.stringify(s.durable), sessJson: JSON.stringify(s.session) }; };
    const parse = (json) => { try { return JSON.parse(json); } catch { return {}; } };
    const currentWs = () => Store.joinWorkspace(parse(local.wsJson), parse(local.sessJson));
    const dirtyWs = () => local.wsJson !== base.ws.json;
    const dirtySess = () => isEditor && local.sessJson !== base.sess.json;
    const pending = () => dirtyWs() || dirtySess();

    function status() {
      const state = conflict && now() - conflict.at < 15000 ? "conflict" : !online ? "offline" : lastError ? "error" : busy || pending() ? "saving" : "saved";
      return { state, pending: pending(), savedAt, cacheOk, isEditor, editor, conflict, error: lastError };
    }
    const emitStatus = () => { try { on.status(status()); } catch { /* 화면 오류가 저장을 막지 않게 */ } };

    function persist() {
      if (!storage) return;
      try {
        storage.setItem(cacheKey, JSON.stringify({
          v: 1, userId, at: now(), wsVersion: base.ws.version, sessVersion: base.sess.version,
          dirtyWs: dirtyWs(), dirtySess: dirtySess(), wasEditor: isEditor,
          durable: local.wsJson, session: isEditor ? local.sessJson : (base.sess.json === UNKNOWN ? local.sessJson : base.sess.json),
        }));
        cacheOk = true;
      } catch { cacheOk = false; }
    }
    function readCache() {
      if (!storage) return null;
      try {
        const c = JSON.parse(storage.getItem(cacheKey) || "null");
        return c && c.v === 1 && c.userId === userId && typeof c.durable === "string" && typeof c.session === "string" ? c : null;
      } catch { return null; }
    }

    /** 서버가 거부한 내 변경분을 보관한다(작업공간 전체를 되살릴 수 있게 다른 조각도 같이). */
    function stash(part) {
      let cur = null;
      try { cur = JSON.parse((storage && storage.getItem(conflictKey)) || "null"); } catch { cur = null; }
      if (!cur || !Array.isArray(cur.rejected)) cur = { durable: local.wsJson, session: local.sessJson, rejected: [] };
      cur[part === "workspace" ? "durable" : "session"] = part === "workspace" ? local.wsJson : local.sessJson;
      if (!cur.rejected.includes(part)) cur.rejected.push(part);
      cur.at = now();
      try { storage && storage.setItem(conflictKey, JSON.stringify(cur)); } catch { /* 보관하지 못해도 계속 */ }
    }
    function getConflict() {
      try {
        const cur = JSON.parse((storage && storage.getItem(conflictKey)) || "null");
        if (!cur || !Array.isArray(cur.rejected)) return null;
        return { at: cur.at, rejected: cur.rejected, ws: Store.joinWorkspace(parse(cur.durable), parse(cur.session)) };
      } catch { return null; }
    }
    function clearConflict() { conflict = null; try { storage && storage.removeItem(conflictKey); } catch { /* ignore */ } emitStatus(); }

    /** 서버에서 받은 조각을 화면 쪽 내용으로 삼는다. parts = { workspace?: {version, data}, session?: {version, data} } */
    function adopt(parts) {
      const ws = Store.joinWorkspace(parts.workspace ? parts.workspace.data : parse(local.wsJson), parts.session ? parts.session.data : parse(local.sessJson));
      const j = splitJson(ws);
      if (parts.workspace) { local.wsJson = j.wsJson; base.ws = { version: parts.workspace.version, json: j.wsJson }; }
      if (parts.session) { local.sessJson = j.sessJson; base.sess = { version: parts.session.version, json: j.sessJson }; }
      return ws;
    }
    const notifyRemote = (ws, info) => { if (started) { try { on.remote(ws, info); } catch (e) { lastError = e; } } };
    const notifyEditor = () => { if (started) { try { on.editor({ isEditor, editor }); } catch { /* ignore */ } } };

    function reject(part, r) {
      stash(part);
      const lostLock = part === "session" && r.reason === "not_editor";
      if (lostLock) { isEditor = false; editor = r.editor || null; }
      conflict = { at: now(), part, reason: r.reason, by: (r.editor && r.editor.name) || r.updated_by_name || "" };
      const ws = adopt({ [part]: { version: r.version, data: r.data } });
      notifyRemote(ws, { workspace: part === "workspace", session: part === "session", reason: r.reason });
      if (lostLock) notifyEditor();
    }

    function fail(e) {
      if (e && e.network) { online = false; return; }
      if (e && ["no_org", "unauthorized", "not_authenticated"].includes(e.code)) { stopped = true; clearTimers(); try { on.gone(e); } catch { /* ignore */ } return; }
      lastError = e;
    }

    async function pushInner() {
      if (stopped || !pending()) return;
      busy = true; emitStatus();
      try {
        if (dirtyWs()) {
          const sent = local.wsJson;
          const r = await api.saveWorkspace(base.ws.version, parse(sent));
          if (r.ok) { base.ws = { version: r.version, json: sent }; savedAt = now(); } else reject("workspace", r);
        }
        if (dirtySess()) {
          const sent = local.sessJson;
          const r = await api.saveSession(base.sess.version, parse(sent), clientId);
          if (r.ok) { base.sess = { version: r.version, json: sent }; savedAt = now(); } else reject("session", r);
        }
        online = true; retryMs = 3000;
      } catch (e) { fail(e); }
      finally { busy = false; persist(); emitStatus(); schedule(); }
    }

    /** 서버 상태 확인: 편집자 표시 갱신(heartbeat), 남이 저장한 최신본 받기, 밀린 저장 올리기. */
    async function pollInner({ force = false } = {}) {
      if (stopped) return;
      try {
        const wasEditor = isEditor;
        const r = await api.touchState(clientId, true, force);
        online = true; retryMs = 3000;
        if (!r.member) return fail(new CloudError("no_org"));
        const editorBefore = JSON.stringify([isEditor, editor && editor.user_id, editor && editor.client]);
        isEditor = !!r.is_editor; editor = r.editor || null;
        const need = {};
        let reason = "remote";
        if (wasEditor && !isEditor && local.sessJson !== base.sess.json) {
          // 편집하던 중(오프라인 등)에 다른 창이 넘겨받았다: 내 미저장분은 보관하고 서버 것을 따른다
          stash("session");
          conflict = { at: now(), part: "session", reason: "not_editor", by: (editor && editor.name) || "" };
          need.session = true; reason = "not_editor";
        } else if (r.session_version !== base.sess.version && !dirtySess()) need.session = true;
        if (r.workspace_version !== base.ws.version && !dirtyWs()) need.workspace = true;
        if (need.workspace || need.session) {
          const before = { ws: local.wsJson, sess: local.sessJson };
          const st = await api.loadState(!!need.workspace, !!need.session);
          // 받아 오는 사이에 화면에서 고친 조각은 덮지 않는다(다음 저장에서 버전 충돌로 가려진다)
          const parts = {};
          if (need.workspace && st.workspace && local.wsJson === before.ws) parts.workspace = st.workspace;
          if (need.session && st.session && (local.sessJson === before.sess || !isEditor || reason === "not_editor")) parts.session = st.session;
          if (parts.workspace || parts.session) notifyRemote(adopt(parts), { workspace: !!parts.workspace, session: !!parts.session, reason });
        }
        if (JSON.stringify([isEditor, editor && editor.user_id, editor && editor.client]) !== editorBefore) notifyEditor();
      } catch (e) { fail(e); }
      finally { persist(); emitStatus(); }
      if (online && !stopped && pending() && !lastError) await pushInner(); else schedule();
    }

    function clearTimers() { clearTimeout(pushTimer); clearTimeout(pollTimer); pushTimer = pollTimer = null; }
    function schedule() {
      if (!useTimers || stopped || !started) return;
      clearTimeout(pollTimer);
      // 끊겼으면 점점 간격을 늘려 다시 시도(최대 30초). 연결돼 있으면 편집자는 15초, 보는 사람은 5초마다 확인.
      const delay = !online ? retryMs : isEditor ? 15000 : 5000;
      if (!online) retryMs = Math.min(retryMs * 2, 30000);
      pollTimer = setTimeout(() => exclusive(pollInner), delay);
    }
    function schedulePush(delay) {
      if (!useTimers || stopped) return;
      clearTimeout(pushTimer);
      pushTimer = setTimeout(() => exclusive(pushInner), delay);
    }

    return {
      /** 시작: 임시 저장을 되살리고 서버와 맞춘다. 서버에 닿지 못하면 임시 저장으로 연다(offline: true). 둘 다 없으면 오류. */
      async start() {
        const cache = readCache();
        if (cache) {
          const j = splitJson(Store.joinWorkspace(parse(cache.durable), parse(cache.session)));
          local.wsJson = j.wsJson; local.sessJson = j.sessJson;
          base.ws = { version: cache.wsVersion, json: cache.dirtyWs ? UNKNOWN : j.wsJson };
          base.sess = { version: cache.sessVersion, json: cache.dirtySess ? UNKNOWN : j.sessJson };
          isEditor = !!cache.dirtySess;            // 미저장분이 있었다면 내가 편집하던 중이었다
        }
        await exclusive(pollInner);
        if (!online) {
          if (!cache) throw new CloudError("network", "서버에 연결하지 못했고 이 브라우저에 임시 저장된 데이터도 없습니다", { network: true });
          isEditor = !!cache.wasEditor;            // 끊긴 채로 열었으면 하던 대로 이어서 일한다
        }
        started = true;
        schedule();
        emitStatus();
        return { ws: currentWs(), offline: !online, isEditor, editor, conflict: getConflict() };
      },
      /** 화면의 현재 작업공간을 저장한다(임시 저장은 즉시, 서버는 잠깐 모았다가). */
      save(ws) {
        const j = splitJson(ws);
        local.wsJson = j.wsJson;
        if (isEditor) local.sessJson = j.sessJson;
        lastError = null;
        persist();
        if (pending()) schedulePush(opts.pushDelay ?? 800);
        emitStatus();
        return cacheOk;
      },
      /** 밀린 저장을 지금 올린다(로그아웃·AI 호출 직전 등). */
      async flush() { clearTimeout(pushTimer); for (let i = 0; i < 3 && pending() && online && !lastError && !stopped; i++) await exclusive(pushInner); return !pending(); },
      poll: () => exclusive(pollInner),
      /** 내가 이어서 하기: 다른 창이 편집 중이어도 넘겨받는다. */
      takeOver: () => exclusive(() => pollInner({ force: true })),
      async release() { if (isEditor) { try { await api.releaseSession(clientId); } catch { /* 90초 뒤 저절로 풀린다 */ } } },
      stop() { stopped = true; clearTimers(); },
      forget() { try { storage && storage.removeItem(cacheKey); storage && storage.removeItem(conflictKey); } catch { /* ignore */ } },
      status, getConflict, clearConflict, hasPending: pending,
      get isEditor() { return isEditor; },
      get editor() { return editor; },
    };
  }

  const api = { CloudError, createApi, createSync, createServerExtractor, describeError, MESSAGES, CACHE_PREFIX };
  root.OrderNoteCloud = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
