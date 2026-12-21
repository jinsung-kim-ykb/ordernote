// web/ 의 core.js · store.js · kakao.js · inbound.js · ecount.js · confirm.js 를 서버 함수 쪽(supabase/functions/_shared/)으로 복사한다.
// 서버 함수는 프롬프트·스키마·검증, 받은 메시지를 주문으로 묶는 일(3단계 자동 처리), 이카운트 서식의 줄 만들기(4단계),
// 저장된 오늘 작업에서 확인서를 다시 만드는 일(5단계 알림톡)을 화면과 "같은 파일"로 해야 하는데, 배포할 때는 supabase/functions 안의 파일만 올라가기 때문이다.
//   node scripts/sync-shared.mjs          복사
//   node scripts/sync-shared.mjs --check  다르면 실패(테스트·배포 전 확인용)
// web/ 의 이 파일들 중 하나를 고쳤으면 이 스크립트를 돌린 뒤 함수를 다시 배포한다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SHARED_FILES = ["core.js", "store.js", "kakao.js", "inbound.js", "ecount.js", "confirm.js"];

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (import.meta.url === `file://${process.argv[1]}`) {
  const check = process.argv.includes("--check");
  let stale = 0;
  for (const name of SHARED_FILES) {
    const src = path.join(root, "web", name);
    const dst = path.join(root, "supabase/functions/_shared", name);
    const same = fs.existsSync(dst) && fs.readFileSync(src).equals(fs.readFileSync(dst));
    if (same) continue;
    if (check) { console.error(`다름: supabase/functions/_shared/${name}  (node scripts/sync-shared.mjs 로 맞추세요)`); stale++; }
    else { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); console.log(`복사: web/${name} → supabase/functions/_shared/${name}`); }
  }
  if (stale) process.exit(1);
  if (check) console.log(`서버 함수의 ${SHARED_FILES.join(" · ")} 가 web/ 과 같습니다.`);
}
