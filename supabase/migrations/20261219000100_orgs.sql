-- 오더노트 1단계 (1/3): 유통사(orgs) · 직원(members) · 초대(invites)
--
-- 원칙
--  * 모든 테이블에 RLS 를 켠다. 다른 유통사의 행은 읽지도 쓰지도 못한다.
--  * 브라우저(authenticated)는 테이블에 직접 쓰지 못한다. 쓰기는 전부 아래 함수(RPC)로만 한다.
--  * 함수는 security definer + search_path 고정. 호출자는 auth.uid() 로만 식별한다(인자로 받은 사용자 ID 를 믿지 않는다).
--  * 한 사람은 유통사 한 곳에만 속한다(members.user_id 가 기본 키).

create schema if not exists app_private;
revoke all on schema app_private from public;
grant usage on schema app_private to authenticated, service_role;

-- ------------------------------------------------------------ 테이블
create table public.orgs (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 40),
  created_by uuid,
  created_at timestamptz not null default now()
);

create table public.members (
  user_id uuid primary key references auth.users (id) on delete cascade,
  org_id uuid not null references public.orgs (id) on delete cascade,
  role text not null check (role in ('owner', 'member')),
  display_name text not null default '' check (char_length(display_name) <= 40),
  email text not null default '',
  joined_at timestamptz not null default now()
);
create index members_org_idx on public.members (org_id);
create unique index members_one_owner on public.members (org_id) where role = 'owner';

create table public.invites (
  code text primary key,
  org_id uuid not null references public.orgs (id) on delete cascade,
  created_by uuid not null,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null default now() + interval '7 days',
  used_by uuid,
  used_at timestamptz
);
create index invites_org_idx on public.invites (org_id);

-- ------------------------------------------------------------ 도우미 (API 로 노출되지 않는 스키마)
create function app_private.current_org() returns uuid
language sql stable security definer set search_path = '' as $$
  select org_id from public.members where user_id = (select auth.uid())
$$;

create function app_private.is_owner() returns boolean
language sql stable security definer set search_path = '' as $$
  select exists (select 1 from public.members where user_id = (select auth.uid()) and role = 'owner')
$$;

create function app_private.require_user() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := (select auth.uid());
begin
  if v_uid is null then raise exception 'not_authenticated' using errcode = '28000'; end if;
  return v_uid;
end $$;

create function app_private.require_org() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid;
begin
  perform app_private.require_user();
  v_org := app_private.current_org();
  if v_org is null then raise exception 'no_org' using errcode = 'P0001'; end if;
  return v_org;
end $$;

create function app_private.require_owner() returns uuid
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org();
begin
  if not app_private.is_owner() then raise exception 'owner_only' using errcode = '42501'; end if;
  return v_org;
end $$;

create function app_private.clean_name(p text, p_max int) returns text
language sql immutable set search_path = '' as $$
  select left(btrim(regexp_replace(coalesce(p, ''), '[[:cntrl:]]', '', 'g')), p_max)
$$;

revoke all on all functions in schema app_private from public;
grant execute on all functions in schema app_private to authenticated, service_role;

-- ------------------------------------------------------------ RLS
alter table public.orgs enable row level security;
alter table public.members enable row level security;
alter table public.invites enable row level security;

-- 읽기만 허용한다. insert/update/delete 정책이 없으므로 직접 쓰기는 전부 거부된다.
create policy orgs_select_own on public.orgs for select to authenticated
  using (id = (select app_private.current_org()));
create policy members_select_own_org on public.members for select to authenticated
  using (org_id = (select app_private.current_org()));
create policy invites_select_owner on public.invites for select to authenticated
  using (org_id = (select app_private.current_org()) and (select app_private.is_owner()));

revoke all on public.orgs, public.members, public.invites from anon, authenticated;
grant select on public.orgs, public.members, public.invites to authenticated;
grant all on public.orgs, public.members, public.invites to service_role;

-- ------------------------------------------------------------ RPC: 내 상태
create function public.my_context() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_uid uuid := app_private.require_user(); v jsonb;
begin
  select jsonb_build_object(
      'user_id', m.user_id, 'role', m.role, 'display_name', m.display_name, 'email', m.email,
      'org', jsonb_build_object('id', o.id, 'name', o.name))
    into v
    from public.members m join public.orgs o on o.id = m.org_id
   where m.user_id = v_uid;
  return coalesce(v, jsonb_build_object('user_id', v_uid, 'org', null));
end $$;

-- ------------------------------------------------------------ RPC: 유통사 만들기 / 이름 바꾸기
create function public.create_org(p_name text, p_display_name text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := app_private.require_user();
  v_name text := app_private.clean_name(p_name, 40);
  v_org uuid;
  v_email text;
begin
  if v_name = '' then raise exception 'invalid_name' using errcode = '22023'; end if;
  if exists (select 1 from public.members where user_id = v_uid) then
    raise exception 'already_member' using errcode = 'P0001';
  end if;
  select coalesce(email, '') into v_email from auth.users where id = v_uid;
  insert into public.orgs (name, created_by) values (v_name, v_uid) returning id into v_org;
  insert into public.members (user_id, org_id, role, display_name, email)
    values (v_uid, v_org, 'owner', app_private.clean_name(p_display_name, 40), coalesce(v_email, ''));
  return public.my_context();
end $$;

create function public.rename_org(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner(); v_name text := app_private.clean_name(p_name, 40);
begin
  if v_name = '' then raise exception 'invalid_name' using errcode = '22023'; end if;
  update public.orgs set name = v_name where id = v_org;
  return public.my_context();
end $$;

create function public.set_display_name(p_name text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := app_private.require_user();
begin
  update public.members set display_name = app_private.clean_name(p_name, 40) where user_id = v_uid;
  return public.my_context();
end $$;

-- ------------------------------------------------------------ RPC: 초대 코드 (대표만, 7일, 1회용)
create function public.create_invite() returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := app_private.require_owner();
  v_raw text;
  v_code text;
  v_exp timestamptz;
begin
  if (select count(*) from public.invites where org_id = v_org and used_at is null and expires_at > now()) >= 20 then
    raise exception 'too_many_invites' using errcode = 'P0001';
  end if;
  -- uuid v4 의 앞 12자리(무작위 48비트)를 4자리씩 끊어 쓴다. 1회용 · 7일 만료.
  v_raw := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
  v_code := substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4) || '-' || substr(v_raw, 9, 4);
  insert into public.invites (code, org_id, created_by) values (v_code, v_org, (select auth.uid()))
    returning expires_at into v_exp;
  return jsonb_build_object('code', v_code, 'expires_at', v_exp);
end $$;

create function public.list_invites() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  return coalesce((
    select jsonb_agg(jsonb_build_object('code', code, 'created_at', created_at, 'expires_at', expires_at) order by created_at desc)
      from public.invites where org_id = v_org and used_at is null and expires_at > now()), '[]'::jsonb);
end $$;

create function public.revoke_invite(p_code text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  delete from public.invites where code = p_code and org_id = v_org and used_at is null;
end $$;

create function public.join_org(p_code text, p_display_name text default '') returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_uid uuid := app_private.require_user();
  v_raw text := upper(regexp_replace(coalesce(p_code, ''), '[^0-9A-Za-z]', '', 'g'));
  v_code text;
  v_inv public.invites;
  v_email text;
begin
  if exists (select 1 from public.members where user_id = v_uid) then
    raise exception 'already_member' using errcode = 'P0001';
  end if;
  if char_length(v_raw) <> 12 then raise exception 'invite_not_found' using errcode = 'P0001'; end if;
  v_code := substr(v_raw, 1, 4) || '-' || substr(v_raw, 5, 4) || '-' || substr(v_raw, 9, 4);
  select * into v_inv from public.invites where code = v_code for update;
  if not found then raise exception 'invite_not_found' using errcode = 'P0001'; end if;
  if v_inv.used_at is not null then raise exception 'invite_used' using errcode = 'P0001'; end if;
  if v_inv.expires_at <= now() then raise exception 'invite_expired' using errcode = 'P0001'; end if;
  select coalesce(email, '') into v_email from auth.users where id = v_uid;
  insert into public.members (user_id, org_id, role, display_name, email)
    values (v_uid, v_inv.org_id, 'member', app_private.clean_name(p_display_name, 40), coalesce(v_email, ''));
  update public.invites set used_by = v_uid, used_at = now() where code = v_code;
  return public.my_context();
end $$;

-- ------------------------------------------------------------ RPC: 직원 목록 / 내보내기 / 나가기
create function public.list_members() returns jsonb
language plpgsql stable security definer set search_path = '' as $$
declare v_org uuid := app_private.require_org(); v_owner boolean := app_private.is_owner();
begin
  -- 이메일은 대표에게만 보인다(직원끼리는 이름과 역할만).
  return coalesce((
    select jsonb_agg(jsonb_build_object(
        'user_id', user_id, 'display_name', display_name, 'role', role, 'joined_at', joined_at,
        'email', case when v_owner or user_id = (select auth.uid()) then email else '' end)
      order by (role = 'owner') desc, joined_at)
      from public.members where org_id = v_org), '[]'::jsonb);
end $$;

create function public.remove_member(p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner();
begin
  if p_user = (select auth.uid()) then raise exception 'cannot_remove_self' using errcode = 'P0001'; end if;
  delete from public.members where user_id = p_user and org_id = v_org and role = 'member';
  if not found then raise exception 'member_not_found' using errcode = 'P0001'; end if;
end $$;

create function public.leave_org() returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := app_private.require_user();
begin
  perform app_private.require_org();
  if app_private.is_owner() then raise exception 'owner_cannot_leave' using errcode = 'P0001'; end if;
  delete from public.members where user_id = v_uid;
end $$;

-- ------------------------------------------------------------ RPC: 유통사 삭제 / 계정 삭제
-- 대표가 유통사 데이터를 전부 지운다. 확인용으로 유통사 이름을 그대로 받아 비교한다.
-- orgs 를 지우면 직원·초대·작업공간·오늘 작업·AI 호출 기록이 on delete cascade 로 함께 지워진다.
create function public.delete_org(p_confirm text) returns void
language plpgsql security definer set search_path = '' as $$
declare v_org uuid := app_private.require_owner(); v_name text;
begin
  select name into v_name from public.orgs where id = v_org;
  if btrim(coalesce(p_confirm, '')) is distinct from v_name then
    raise exception 'confirm_mismatch' using errcode = 'P0001';
  end if;
  delete from public.orgs where id = v_org;
end $$;

-- 로그인 계정 자체를 지운다. 대표는 유통사를 먼저 지워야 한다(대표 없는 유통사가 남지 않게).
create function public.delete_account() returns void
language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := app_private.require_user();
begin
  if app_private.is_owner() then raise exception 'owner_must_delete_org' using errcode = 'P0001'; end if;
  delete from auth.users where id = v_uid;
end $$;

-- ------------------------------------------------------------ 실행 권한: 로그인한 사용자만
revoke all on function
  public.my_context(), public.create_org(text, text), public.rename_org(text), public.set_display_name(text),
  public.create_invite(), public.list_invites(), public.revoke_invite(text), public.join_org(text, text),
  public.list_members(), public.remove_member(uuid), public.leave_org(), public.delete_org(text), public.delete_account()
  from public, anon;
grant execute on function
  public.my_context(), public.create_org(text, text), public.rename_org(text), public.set_display_name(text),
  public.create_invite(), public.list_invites(), public.revoke_invite(text), public.join_org(text, text),
  public.list_members(), public.remove_member(uuid), public.leave_org(), public.delete_org(text), public.delete_account()
  to authenticated;
