// Edge Function: notify — 확정한 주문의 확인서를 식당에 알림톡으로 보낸다(5단계). 발송 대행사는 솔라피.
//
//   POST /functions/v1/notify   (Authorization: Bearer <로그인한 사용자의 JWT>)
//   요청: { "action": "connect", "api_key": "…", "api_secret": "…", "pf_id": "…", "template_id": "…", "sender": "", "template_text": "…#{변수}…", "variables": { "변수": "text" }, "daily_limit": 500 }   연결 저장(대표만)
//         { "action": "test", "to": "010-0000-0000" }                                                        시험 발송(대표만, 하루 5번) — 실제로 1건이 나간다
//         { "action": "preview", "date": "2026-12-22", "clients": ["가람식당"], "resend": [] }                  미리보기 — 솔라피를 부르지 않는다
//         { "action": "send",    "date": "2026-12-22", "clients": ["가람식당"], "resend": [], "seen": { "가람식당": "<미리보기가 준 표>" } }
//   응답: { "ok": true, … } 또는 { "ok": false, "reason": "daily_limit", … } · 형식이 틀리면 { "error": "invalid_input" } (400)
//
// 솔라피는 이 함수만 부른다. 브라우저는 솔라피를 직접 부르지 않고, API Key·Secret 은 브라우저로 다시 내려가지 않는다.
// **요청에는 받는 번호도 글도 없다**(시험 발송의 번호만 예외 — 대표만, 글은 서버가 정한 고정 문구). 글은 DB 에 저장된 오늘 작업에서 서버가 다시 만들고,
// 번호는 DB 에 저장된 거래처의 휴대폰 번호를 쓴다. 로그인한 사용자만 부를 수 있고(withSupabase auth: 'user'),
// 그 사용자가 속한 유통사의 채널·템플릿·키로만 보낸다(유통사는 DB 가 사용자 ID 로 정한다).
// 알맹이는 ../_shared/notify-core.mjs, 솔라피의 주소·필드 이름·응답 읽기는 ../_shared/solapi-api.mjs(응답 모양은 가정)에 있다.
//
// 비밀값(Supabase 대시보드 → Edge Functions → Secrets, 또는 `supabase secrets set`):
//   ORDERNOTE_NOTIFY_SECRET        (필수) 유통사들의 솔라피 API Key·Secret 을 암호화하는 비밀값(32자 이상의 무작위 글자). 저장소·브라우저·DB 에는 두지 않는다.
//                                  이카운트용 비밀값(ORDERNOTE_ECOUNT_SECRET)과 다른 값이다. 바꾸면 저장해 둔 키를 풀 수 없게 된다 → 유통사마다 다시 등록해야 한다
//   ORDERNOTE_NOTIFY_TIMEOUT_MS    (선택) 솔라피의 응답을 기다리는 시간. 기본 15000
//   ORDERNOTE_NOTIFY_UNIT_PRICE    (선택) 화면의 "예상 요금"에 쓰는 건당 단가(원). 기본 13
import { withSupabase } from "@supabase/server";
import { handleNotify, MAX_REQUEST_BYTES, notifyDb } from "../_shared/notify-core.mjs";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    const raw = await req.text();
    if (raw.length > MAX_REQUEST_BYTES) return json(413, { error: "invalid_input" });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return json(400, { error: "invalid_input" }); }

    const admin = ctx.supabaseAdmin;       // RLS 를 거치지 않는 서버 전용 클라이언트. 알림톡용 DB 함수만 부른다(유통사는 사용자 ID 로 DB 가 찾는다)
    const db = notifyDb(async (fn: string, args: Record<string, unknown>) => {
      const { data, error } = await admin.rpc(fn, args);
      // 로그에는 함수 이름과 오류 코드만 남긴다(인자에는 암호문과 확인서 글이 들어 있다)
      if (error) { console.error(`notify: ${fn} 실패`, error.code); throw Object.assign(new Error("rpc"), { code: "db_error" }); }
      return data;
    });
    const out = await handleNotify({
      body, userId: ctx.userClaims?.id, db, fetchImpl: fetch, env: Deno.env.toObject(),
      log: (code: string) => console.error("notify:", code),      // 오류 이름과, 실패한 건의 번호 끝 4자리만
    });
    return json(out.status, out.body);
  }),
};
