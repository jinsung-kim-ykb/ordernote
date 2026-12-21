// Edge Function: extract — 카톡 주문 1건을 Claude 로 구조화한다.
//
//   POST /functions/v1/extract   (Authorization: Bearer <로그인한 사용자의 JWT>)
//   요청: { "거래처": "가람식당", "수신시각": "2026-12-19 20:12", "본문": "대파 2단…", "납품일기본": "2026-12-20" }
//   응답: { "lines": [...], "usage": { "used": 12, "limit": 500 } }   또는   { "error": "daily_limit", "used": 500, "limit": 500 }
//
// 로그인한 사용자만 부를 수 있고(withSupabase auth: 'user' — 플랫폼의 verify_jwt 에 더해 여기서도 JWT 를 검증한다),
// 그 사용자가 속한 유통사의 품목 사전으로 서버가 직접 프롬프트를 만든다. 알맹이는 ../_shared/extract-core.mjs,
// 모델을 부르는 방식(한 번 호출 + 프롬프트 캐싱 / 도구 방식)은 ../_shared/ai-core.mjs — 서버 자동 처리와 같이 쓴다.
//
// 비밀값(Supabase 대시보드 → Edge Functions → Secrets, 또는 `supabase secrets set`):
//   ANTHROPIC_API_KEY          (필수) Claude API 키. 저장소·브라우저·DB 에는 두지 않는다.
//   ORDERNOTE_MODEL            (선택) 기본 claude-haiku-5-5
//   ORDERNOTE_DAILY_LIMIT      (선택) 유통사당 하루 호출 상한. 기본 500
//   ORDERNOTE_TOOLS_MIN_ITEMS  (선택) 품목 수가 이 값 이상인 유통사는 도구 방식으로 읽는다. 없으면 도구 방식을 쓰지 않는다
//   ORDERNOTE_TOOLS_MAX_CALLS  (선택) 주문 1건의 도구 호출 상한. 기본 8      ORDERNOTE_TOOLS_MAX_MS (선택) 도구 방식의 전체 시간. 기본 20000
import { withSupabase } from "@supabase/server";
import Anthropic from "@anthropic-ai/sdk";
import { errorBody, handleExtract, HttpError, MAX_REQUEST_BYTES } from "../_shared/extract-core.mjs";
import { makeCallModel } from "../_shared/anthropic-call.mjs";

let anthropic: Anthropic | null = null;
// 키는 환경변수 ANTHROPIC_API_KEY 에서 SDK 가 읽는다. 일시적인 오류(429·5xx)는 SDK 가 두 번까지 다시 시도한다.
const client = () => (anthropic ??= new Anthropic({ maxRetries: 2, timeout: 25_000 }));

// 요청의 모양은 ../_shared/anthropic-call.mjs 가 만든다. 업스트림 오류의 내용은 버리고 오류 이름과 상태 코드만 서버 로그에 남긴다
// (키는 SDK 오류 메시지에 들어 있지 않다). 브라우저에는 오류 이름만 간다.
// deno-lint-ignore no-explicit-any
const callModel = makeCallModel((params: any) => client().messages.create(params), (code: string, status: number) => console.error("extract: Anthropic", code, status));

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    if (!Deno.env.get("ANTHROPIC_API_KEY")) return json(503, { error: "not_configured" });
    const raw = await req.text();
    if (raw.length > MAX_REQUEST_BYTES) return json(413, { error: "invalid_input" });
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return json(400, { error: "invalid_input" }); }

    const admin = ctx.supabaseAdmin;       // RLS 를 거치지 않는 서버 전용 클라이언트. 아래 두 함수만 부른다(유통사는 사용자 ID 로 DB 가 찾는다)
    const db = {
      async beginCall(userId: string, limit: number, model: string) {
        const { data, error } = await admin.rpc("ai_begin_call", { p_user: userId, p_limit: limit, p_model: model });
        if (error) { console.error("extract: ai_begin_call 실패", error.code); throw new HttpError(500, "server_error"); }
        return data;
      },
      async finishCall(id: number, ok: boolean, inputTokens: number | null, outputTokens: number | null, errorCode: string | null, meta: unknown) {
        const { error } = await admin.rpc("ai_finish_call2", { p_id: id, p_ok: ok, p_input_tokens: inputTokens, p_output_tokens: outputTokens, p_error: errorCode, p_meta: meta ?? null });
        if (error) console.error("extract: ai_finish_call2 실패", error.code);
      },
    };
    try {
      const out = await handleExtract({ body, userId: ctx.userClaims?.id, db, callModel, env: Deno.env.toObject() });
      return json(200, out);
    } catch (e) {
      const { status, body: errBody } = errorBody(e);
      if (status >= 500 && !(e instanceof HttpError)) console.error("extract: 처리 실패", e instanceof Error ? e.name : "unknown");
      return json(status, errBody);
    }
  }),
};
