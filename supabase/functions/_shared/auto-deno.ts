// 서버 자동 처리(auto-core.mjs)를 Supabase Edge Function 안에서 돌리기 위한 연결부.
// kakao-in(받은 직후, 답장을 보낸 뒤 백그라운드로)과 auto-process(화면이 깨울 때) 두 함수가 같이 쓴다.
//
// admin 은 RLS 를 거치지 않는 서버 전용 클라이언트다. 여기서는 자동 처리용 DB 함수만 부른다.
// 유통사는 DB 가 정한다(수신 토큰의 해시 또는 로그인한 사용자 ID) — 이 파일은 유통사 번호를 밖에서 받지 않는다.
// 로그에는 사유 이름만 남긴다. 받은 글·토큰·키는 남기지 않는다.
import { runAuto } from "./auto-core.mjs";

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
    plan: (org: string, lease: string, rows: unknown[]) => rpc("auto_plan", { p_org: org, p_lease: lease, p_orders: rows }),
    saveOrder: (org: string, lease: string, row: unknown) => rpc("auto_save_order", { p_org: org, p_lease: lease, p_row: row }),
    finish: (org: string, lease: string, cont: boolean) => rpc("auto_finish", { p_org: org, p_lease: lease, p_continue: cont }),
  };
}

/** 한 유통사의 받아 둔 글을 처리한다. by = { tokenHash } 또는 { userId }. 돌려주는 값은 숫자와 사유 이름뿐이다. */
export function runAutoDeno({ admin, by, env }: { admin: Admin; by: { tokenHash?: string; userId?: string }; env: Record<string, string> }) {
  return runAuto({ db: autoDb(admin), by, env, log: (code: string) => console.error("auto:", code) });
}
