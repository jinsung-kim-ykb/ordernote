// Edge Function: ecount — 확정한 주문을 이카운트 전표(판매입력)로 넣는다(4단계).
//
//   POST /functions/v1/ecount   (Authorization: Bearer <로그인한 사용자의 JWT>)
//   요청: { "action": "connect", "com_code": "…", "user_id": "…", "api_key": "…", "env": "test" | "prod", "item_code_mode": "erp" | "item" }   연결 저장(대표만)
//         { "action": "test" }                                                                                                             연결 시험(대표만) — 로그인까지만
//         { "action": "preview", "slips": [{ "date": "2026-12-21", "client": "가람식당", "lines": [{ "code": "V001", "qty": 2, "note": "대파 2단" }] }], "resend": [] }
//         { "action": "send",    "slips": [...], "resend": ["2026-12-21|가람식당"] }
//   응답: { "ok": true, … } 또는 { "ok": false, "reason": "wait", "wait_s": 7 } · 형식이 틀리면 { "error": "invalid_input" } (400)
//
// 이카운트는 이 함수만 부른다. 브라우저는 이카운트를 직접 부르지 않고, 인증키는 브라우저로 다시 내려가지 않는다.
// 로그인한 사용자만 부를 수 있고(withSupabase auth: 'user'), 그 사용자가 속한 유통사의 연결·인증키로만 부른다(유통사는 DB 가 사용자 ID 로 정한다).
// 알맹이는 ../_shared/ecount-core.mjs, 이카운트의 주소·필드 이름·응답 모양은 ../_shared/ecount-api.mjs(비공식 정보에 기댄 가정)에 있다.
//
// 비밀값(Supabase 대시보드 → Edge Functions → Secrets, 또는 `supabase secrets set`):
//   ORDERNOTE_ECOUNT_SECRET        (필수) 인증키·SESSION_ID 를 암호화하는 비밀값(32자 이상의 무작위 글자). 저장소·브라우저·DB 에는 두지 않는다.
//                                  바꾸면 저장해 둔 인증키를 풀 수 없게 된다 → 유통사마다 연결을 다시 등록해야 한다
//   ORDERNOTE_ECOUNT_SAVE_GAP_S    (선택) 저장 호출 간격(초). 기본 10      ORDERNOTE_ECOUNT_LOGIN_GAP_S (선택) 로그인·Zone 호출 간격(초). 기본 600
//   ORDERNOTE_ECOUNT_TIMEOUT_MS    (선택) 이카운트 응답을 기다리는 시간. 기본 25000
import { withSupabase } from "@supabase/server";
import { ecountDb, handleEcount, MAX_REQUEST_BYTES } from "../_shared/ecount-core.mjs";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    const raw = await req.text();
    if (raw.length > MAX_REQUEST_BYTES) return json(413, { error: "invalid_input" });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return json(400, { error: "invalid_input" }); }

    const admin = ctx.supabaseAdmin;       // RLS 를 거치지 않는 서버 전용 클라이언트. 이카운트용 DB 함수만 부른다(유통사는 사용자 ID 로 DB 가 찾는다)
    const db = ecountDb(async (fn: string, args: Record<string, unknown>) => {
      const { data, error } = await admin.rpc(fn, args);
      // 로그에는 함수 이름과 오류 코드만 남긴다(인자에는 암호문이 들어 있다)
      if (error) { console.error(`ecount: ${fn} 실패`, error.code); throw Object.assign(new Error("rpc"), { code: "db_error" }); }
      return data;
    });
    const out = await handleEcount({
      body, userId: ctx.userClaims?.id, db, fetchImpl: fetch, env: Deno.env.toObject(),
      log: (code: string) => console.error("ecount:", code),
    });
    return json(out.status, out.body);
  }),
};
