// web/core.js · web/store.js 를 서버 함수 쪽(supabase/functions/_shared/)으로 복사한다.
// 서버 함수는 프롬프트·스키마·검증을 화면과 "같은 파일"로 써야 하는데, 배포할 때는 supabase/functions 안의 파일만 올라가기 때문이다.
//   node scripts/sync-shared.mjs          복사
//   node scripts/sync-shared.mjs --check  다르면 실패(테스트·배포 전 확인용)
// web/core.js 나 web/store.js 를 고쳤으면 이 스크립트를 돌린 뒤 함수를 다시 배포한다.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const check = process.argv.includes("--check");
let stale = 0;
for (const name of ["core.js", "store.js"]) {
  const src = path.join(root, "web", name);
  const dst = path.join(root, "supabase/functions/_shared", name);
  const same = fs.existsSync(dst) && fs.readFileSync(src).equals(fs.readFileSync(dst));
  if (same) continue;
  if (check) { console.error(`다름: supabase/functions/_shared/${name}  (node scripts/sync-shared.mjs 로 맞추세요)`); stale++; }
  else { fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.copyFileSync(src, dst); console.log(`복사: web/${name} → supabase/functions/_shared/${name}`); }
}
if (stale) process.exit(1);
if (check) console.log("서버 함수의 core.js · store.js 가 web/ 과 같습니다.");
