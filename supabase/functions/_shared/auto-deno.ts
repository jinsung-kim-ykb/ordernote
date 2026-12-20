// 서버 자동 처리(auto-core.mjs)를 Supabase Edge Function 안에서 돌리기 위한 연결부.
// kakao-in(받은 직후, 답장을 보낸 뒤 백그라운드로)과 auto-process(화면이 깨울 때) 두 함수가 같이 쓴다.
//
// admin 은 RLS 를 거치지 않는 서버 전용 클라이언트다. 여기서는 자동 처리용 DB 함수만 부른다.
// 유통사는 DB 가 정한다(수신 토큰의 해시 또는 로그인한 사용자 ID) — 이 파일은 유통사 번호를 밖에서 받지 않는다.
// 로그에는 사유 이름만 남긴다. 받은 글·토큰·키는 남기지 않는다.
//
// AI: 유통사가 "AI 해석"을 골랐을 때만 부른다(ai-core.mjs). 키는 환경변수 ANTHROPIC_API_KEY 에서 SDK 가 읽는다.
// 키가 없으면 AI 대신 규칙 엔진으로 처리한다(주문은 처리된다).
import Anthropic from "@anthropic-ai/sdk";
import { runAuto } from "./auto-core.mjs";
import { createAiInterpreter } from "./ai-core.mjs";
import { makeCallModel } from "./anthropic-call.mjs";

// deno-lint-ignore no-explicit-any
type Admin = { rpc: (fn: string, args: Record<string, unknown>) => PromiseLike<{ data: any; error: { code?: string } | null }> };

function autoDb(admin: Admin) {
  const rpc = async (fn: string, args: Record<string, unknown>) => {
    const { data, error } = await admin.rpc(fn, args);
    if (error) { console.error(`auto: ${fn} 실패`, error.code); throw Object.assign(new Error("rpc"), { code: "db_error" }); }
    return data;
  };
  return {
    begin: (a: { tokenHash: string | null; userId: string | null; leaseSeconds: number }) =>
      rpc("auto_begin", { p_token_hash: a.tokenHash, p_user: a.userId, p_lease_seconds: a.leaseSeconds }),
    context: (org: string, lease: string) => rpc("auto_context", { p_org: org, p_lease: lease }),
    plan: (org: string, lease: string, rows: unknown[], limit: number) => rpc("auto_plan", { p_org: org, p_lease: lease, p_orders: rows, p_limit: limit }),
    hold: (org: string, lease: string) => rpc("auto_hold", { p_org: org, p_lease: lease }),
    saveOrder: (org: string, lease: string, row: unknown) => rpc("auto_save_order", { p_org: org, p_lease: lease, p_row: row }),
    finish: (org: string, lease: string, cont: boolean) => rpc("auto_finish", { p_org: org, p_lease: lease, p_continue: cont }),
    aiBegin: (org: string, limit: number, model: string) => rpc("ai_begin_auto", { p_org: org, p_limit: limit, p_model: model }),
    aiFinish: (id: number, ok: boolean, inputTokens: number | null, outputTokens: number | null, errorCode: string | null, meta: unknown) =>
      rpc("ai_finish_call2", { p_id: id, p_ok: ok, p_input_tokens: inputTokens, p_output_tokens: outputTokens, p_error: errorCode, p_meta: meta ?? null }),
  };
}

let anthropic: Anthropic | null = null;
// 자동 처리는 기다리는 사람이 없지만 한 실행에 쓰는 시간이 정해져 있다: 한 번의 요청은 20초, SDK 의 다시 시도는 한 번.
const client = () => (anthropic ??= new Anthropic({ maxRetries: 1, timeout: 20_000 }));

/** 한 유통사의 받아 둔 글을 처리한다. by = { tokenHash } 또는 { userId }. 돌려주는 값은 숫자와 사유 이름뿐이다. */
export function runAutoDeno({ admin, by, env }: { admin: Admin; by: { tokenHash?: string; userId?: string }; env: Record<string, string> }) {
  const db = autoDb(admin);
  // deno-lint-ignore no-explicit-any
  const callModel = env.ANTHROPIC_API_KEY ? makeCallModel((params: any) => client().messages.create(params), (code: string, status: number) => console.error("auto: Anthropic", code, status)) : null;
  return runAuto({ db, by, interpreter: createAiInterpreter({ db, callModel, env }), env, log: (code: string) => console.error("auto:", code) });
}
