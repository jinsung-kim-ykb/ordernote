// 테스트용 PostgreSQL 도우미. 의존 패키지 없이 psql 만 쓴다.
//   TEST_DATABASE_URL  관리자 접속 주소(데이터베이스를 만들 수 있어야 함). 기본: postgresql://ordernote_test:test@127.0.0.1:5432/postgres
// 테스트마다 새 데이터베이스를 만들고, (Supabase 가 아니면) tests/db/stub_supabase.sql 을 먼저 넣은 뒤
// supabase/migrations/*.sql 을 이름순으로 적용한다.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
export const ADMIN_URL = process.env.TEST_DATABASE_URL || "postgresql://ordernote_test:test@127.0.0.1:5432/postgres";

export class PgError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

let tmpDir = null;
let tmpSeq = 0;
function run(url, sql, vars = {}) {
  const args = [url, "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-v", "VERBOSITY=verbose", "-f", "-"];
  // 값은 임시 파일에 써서 psql 변수로 읽는다(명령줄 인자는 길이 제한이 있고, SQL 에 직접 끼워 넣지 않기 위해).
  const files = [];
  let head = "";
  for (const [k, v] of Object.entries(vars)) {
    if (!/^[a-z_]+$/.test(k)) throw new Error(`변수 이름 오류: ${k}`);
    tmpDir = tmpDir || fs.mkdtempSync(path.join(os.tmpdir(), "ordernote-pg-"));
    const f = path.join(tmpDir, `v${process.pid}_${++tmpSeq}`);
    fs.writeFileSync(f, String(v));
    files.push(f);
    head += `\\set ${k} \`cat ${f}\`\n`;
  }
  const r = spawnSync("psql", args, { input: head + sql, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  for (const f of files) fs.rmSync(f, { force: true });
  if (r.error) throw new Error(`psql 을 실행하지 못했습니다: ${r.error.message}`);
  if (r.status !== 0) {
    const m = /ERROR:\s+(\w{5}):\s+(.*)/.exec(r.stderr || "");
    throw new PgError(m ? m[1] : "?????", m ? m[2].trim() : (r.stderr || "psql 실패").trim());
  }
  return r.stdout.replace(/\n$/, "");
}

/** 새 데이터베이스를 만들고 마이그레이션을 적용한다. */
export function createTestDb(name = `ordernote_t_${process.pid}_${Date.now().toString(36)}`) {
  run(ADMIN_URL, `drop database if exists ${name}; create database ${name};`);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${name}`;
  const url = u.toString();
  const hasAuth = run(url, "select exists (select from pg_namespace where nspname = 'auth')") === "t";
  if (!hasAuth) run(url, fs.readFileSync(path.join(ROOT, "tests/db/stub_supabase.sql"), "utf8"));
  const dir = path.join(ROOT, "supabase/migrations");
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".sql")).sort()) run(url, fs.readFileSync(path.join(dir, f), "utf8"));
  return new TestDb(url, name);
}

export class TestDb {
  constructor(url, name) { this.url = url; this.name = name; this._sigs = null; }

  /** 관리자(슈퍼유저)로 실행. RLS 를 거치지 않는다 — 준비·검증용. */
  admin(sql, vars) { return run(this.url, sql, vars); }

  /** 로그인한 사용자(authenticated 역할 + JWT 의 sub)로 실행. RLS 가 적용된다. */
  asUser(userId, sql, vars = {}) {
    const claims = JSON.stringify({ sub: userId, role: "authenticated" });
    return run(this.url, `begin;\nselect set_config('request.jwt.claims', :'claims', true) as _c \\gset\nset local role authenticated;\n${sql};\ncommit;`, { ...vars, claims });
  }
  asAnon(sql, vars = {}) {
    return run(this.url, `begin;\nselect set_config('request.jwt.claims', '{"role":"anon"}', true) as _c \\gset\nset local role anon;\n${sql};\ncommit;`, vars);
  }
  asService(sql, vars = {}) {
    return run(this.url, `begin;\nset local role service_role;\n${sql};\ncommit;`, vars);
  }

  signatures() {
    if (!this._sigs) {
      const rows = run(this.url, `select p.proname || '|' || coalesce(array_to_string(p.proargnames, ','), '') || '|' ||
          coalesce((select string_agg(format_type(t, null), ',' order by ord) from unnest(p.proargtypes) with ordinality x(t, ord)), '')
        from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public'`);
      this._sigs = new Map(rows.split("\n").filter(Boolean).map((l) => {
        const [name, names, types] = l.split("|");
        return [name, { names: names ? names.split(",") : [], types: types ? types.split(",") : [] }];
      }));
    }
    return this._sigs;
  }

  /** PostgREST 의 /rpc/<fn> 처럼: 이름 붙은 JSON 인자로 public 함수를 부른다. 결과는 JSON 으로 파싱해 돌려준다. */
  rpcSql(fn, args = {}) {
    const sig = this.signatures().get(fn);
    if (!sig || !/^[a-z_][a-z0-9_]*$/.test(fn)) throw new PgError("42883", `function public.${fn} does not exist`);
    const parts = [];
    for (const k of Object.keys(args)) {
      const i = sig.names.indexOf(k);
      if (i < 0) throw new PgError("42883", `function public.${fn}(${k}) does not exist`);
      const type = sig.types[i];
      // 배열 인자(bigint[] 등)는 PostgREST 처럼 JSON 배열로 받는다
      parts.push(type === "jsonb" || type === "json" ? `${k} => (:'args'::jsonb -> '${k}')`
        : type.endsWith("[]") ? `${k} => array(select x::${type.slice(0, -2)} from jsonb_array_elements_text(coalesce(:'args'::jsonb -> '${k}', '[]'::jsonb)) x)`
        : `${k} => (:'args'::jsonb ->> '${k}')::${type}`);
    }
    return `select public.${fn}(${parts.join(", ")})::text`;
  }
  _parse(out) { return out === "" ? null : JSON.parse(out); }
  rpc(userId, fn, args = {}) { return this._parse(this.asUser(userId, this.rpcSql(fn, args), { args: JSON.stringify(args) })); }
  rpcAnon(fn, args = {}) { return this._parse(this.asAnon(this.rpcSql(fn, args), { args: JSON.stringify(args) })); }
  rpcService(fn, args = {}) { return this._parse(this.asService(this.rpcSql(fn, args), { args: JSON.stringify(args) })); }

  /** 가입한 사용자 한 명을 만든다(auth.users 에 직접). */
  addUser(email) {
    return run(this.url, "insert into auth.users (email) values (:'email') returning id", { email });
  }

  drop() { try { run(ADMIN_URL, `drop database if exists ${this.name} with (force);`); } catch { /* 남아도 무방 */ } }
}

/** assert.throws 의 SQL 판: 오류 메시지(또는 SQLSTATE)가 기대와 맞는지 본다. */
export function expectPgError(fn, expected) {
  try { fn(); } catch (e) {
    if (!(e instanceof PgError)) throw e;
    if (expected instanceof RegExp ? expected.test(`${e.code} ${e.message}`) : e.message === expected || e.code === expected) return e;
    throw new Error(`기대한 오류(${expected})가 아님: ${e.code} ${e.message}`);
  }
  throw new Error(`오류가 나야 하는데 성공함 (기대: ${expected})`);
}
