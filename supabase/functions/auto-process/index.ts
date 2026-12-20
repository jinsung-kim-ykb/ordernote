// Edge Function: auto-process — 카카오톡 채널로 받아 둔 글을 지금 처리한다(3단계 서버 자동 처리).
//
//   POST /functions/v1/auto-process   (Authorization: Bearer <로그인한 사용자의 JWT>)   본문 없음
//   응답: { "ok": true, "orders": 3, "processed": 2, "failed": 0, "ai": 2, "fallback": 0, "unassigned": 1 }
//         { "ok": false, "reason": "busy" }   ← 다른 실행이 돌고 있다(실패가 아니다. 그 실행이 끝낼 때 한 번 더 돈다)
//
// 평소에는 수신 함수(kakao-in)가 글을 받은 직후 스스로 처리한다. 이 함수는 화면이 깨울 때 쓴다:
//   - "다시 처리"를 눌렀을 때, 처음 보는 발신자의 거래처를 지정했을 때
//   - 받은 글이 처리되지 않은 채 남아 있을 때(백그라운드 처리가 끊긴 경우의 안전망)
// 로그인한 사용자만 부를 수 있고, 그 사용자가 속한 유통사의 글만 처리한다(유통사는 DB 가 사용자 ID 로 정한다).
// 요청 본문은 읽지 않는다 — 브라우저가 무엇을 어떻게 처리할지 정할 수 없다. 알맹이는 ../_shared/auto-core.mjs.
import { withSupabase } from "@supabase/server";
import { publicSummary } from "../_shared/auto-core.mjs";
import { runAutoDeno } from "../_shared/auto-deno.ts";

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" } });

export default {
  fetch: withSupabase({ auth: "user" }, async (req, ctx) => {
    if (req.method !== "POST") return json(405, { error: "method_not_allowed" });
    const userId = ctx.userClaims?.id;
    if (!userId) return json(401, { error: "unauthorized" });
    try {
      // 화면이 기다리는 호출이라 한 번에 쓰는 시간을 줄인다(남은 것은 다음 호출이나 다음 수신 때 이어서 처리된다)
      const env = { ORDERNOTE_AUTO_BUDGET_MS: "40000", ...Deno.env.toObject() };
      const out = await runAutoDeno({ admin: ctx.supabaseAdmin, by: { userId }, env });
      return json(200, publicSummary(out));
    } catch (e) {
      console.error("auto-process: 처리 실패", e instanceof Error ? e.name : "unknown");
      return json(500, { error: "server_error" });
    }
  }),
};
