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
    };
  }

  const api = { CloudError, createApi, describeError, MESSAGES };
  root.OrderNoteCloud = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
