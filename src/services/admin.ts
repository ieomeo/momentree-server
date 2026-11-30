import { CRISIS_GROUPS } from '../lib/crisis';
import { HttpError } from '../lib/errors';
import { hashPassword } from '../lib/security';
import { assertEmailAvailable, assertNicknameAvailable, assertPassword } from './auth';
import {
  type Ctx, EMAIL_PATTERN, REPORT_ACTIONS, RESTRICT_DAYS, type Row, type UserRow,
  check, isSuperAdmin, isUniqueViolation, iso, newId, nicknameKey, normEmail, pushNotifications,
  requireAdmin, requireSuperAdmin, str,
} from './common';

const STATUSES = ['pending', 'reviewing', 'done'];

// Stable ordering and paging avoid silently dropping older completed items.
async function moderationRows(ctx: Ctx, table: 'reports' | 'crisis_alerts') {
  const rows: Row[] = [];
  for (let from = 0; ; from += 200) {
    const batch = check(await ctx.db.from(table).select('*').order('created_at', { ascending: false })
      .order('id', { ascending: false }).range(from, from + 199)) as Row[];
    rows.push(...batch);
    if (batch.length < 200) return rows;
  }
}

// ---------- 신고 ----------
export async function reports(ctx: Ctx) {
  requireAdmin(ctx);
  const rows = await moderationRows(ctx, 'reports');
  return rows.map((r) => ({
    memo: String(r.operator_memo ?? ''), id: r.id as string, targetType: r.target_type as string, targetId: r.target_id as string,
    targetPreview: r.target_preview as string, reason: r.reason as string, detail: (r.detail as string | null) ?? undefined,
    reporterId: (r.reporter_id as string | null) ?? '', status: r.status as string,
    targetDeleted: r.moderation_deleted === true, stopped: r.moderation_stopped === true, days: r.moderation_days as number | null,
    action: (r.action as string | null) ?? undefined, createdAt: r.created_at as string,
  }));
}

export async function setReportStatus(ctx: Ctx, idArg: unknown, statusArg: unknown): Promise<void> {
  requireAdmin(ctx);
  const status = str(statusArg, 20);
  if (!STATUSES.includes(status)) throw new HttpError(400, '상태 값이 올바르지 않아요.');
  check(await ctx.db.from('reports').update({ status }).eq('id', str(idArg, 60)));
}

// 조치·복구·회수·감사 기록은 DB에서 한 트랜잭션으로 적용합니다.
export async function resolveReport(ctx: Ctx, idArg: unknown, actionArg: unknown, daysArg?: unknown, stopArg?: unknown): Promise<void> {
  const admin = requireAdmin(ctx);
  const requestedAction = str(actionArg, 30);
  const action = requestedAction === '경고 및 삭제' ? '경고 및 게시 중단' : requestedAction;
  const id = str(idArg, 60);
  if (action === '경고' || action === '게시 중단') {
    throw new HttpError(409, '이전 화면이에요. 새로고침해 경고 및 게시 중단 버튼을 사용해주세요.');
  }
  if (!REPORT_ACTIONS.includes(action)) throw new HttpError(400, '처리 방법이 올바르지 않아요.');
  const days = action === '이용 제한' ? daysArg : null;
  if (action === '이용 제한' && (typeof days !== 'number' || !RESTRICT_DAYS.includes(days))) {
    throw new HttpError(400, '이용 제한 기간을 선택해주세요.');
  }
  if (action === '문제 없음') {
    // 처음 처리하는 신고는 조치를 되돌릴 것도, 알림을 보낼 것도 없어요.
    // 조건부 갱신으로 다른 운영자가 방금 적용한 조치를 덮어쓰지 않아요.
    const closed = check(await ctx.db.from('reports').update({ status: 'done', action })
      .eq('id', id).is('action', null).select('id').maybeSingle());
    if (closed) return;
    const current = check(await ctx.db.from('reports').select('status,action').eq('id', id).maybeSingle()) as Row | null;
    if (!current) throw new HttpError(404, '신고를 찾을 수 없어요.');
    if (current.action === action && current.status === 'done') return;
  }
  const result = await ctx.db.rpc('resolve_moderation', {
    p_report: id, p_actor: admin.id, p_action: action, p_days: days, p_stop: stopArg === true,
  });
  if (result.error?.code === 'PGRST202' || result.error?.code === '42883') throw new HttpError(503, '기존 조치 변경에 필요한 Supabase 마이그레이션을 먼저 적용해주세요.');
  if (result.error?.code === 'P0001') throw new HttpError(400, result.error.message);
  check(result);
}

export async function reportHistory(ctx: Ctx, idArg: unknown) {
  requireAdmin(ctx);
  const rows = check(await ctx.db.from('moderation_history').select('*').eq('report_id', str(idArg, 60))
    .order('created_at', { ascending: false }).limit(100)) as Row[];
  return rows.map((r) => ({ id: r.id, action: r.action, stopped: r.stopped, days: r.restriction_days,
    leafDelta: r.leaf_delta, createdAt: r.created_at }));
}

// 구버전 클라이언트가 호출하더라도 이 신고의 제한만 해제합니다.
export async function liftRestriction(ctx: Ctx, idArg: unknown) {
  requireAdmin(ctx);
  const row = check(await ctx.db.from('reports').select('moderation_stopped, moderation_until').eq('id', str(idArg, 60)).maybeSingle()) as Row | null;
  if (!row?.moderation_until) throw new HttpError(400, '이 신고에 새 방식으로 적용된 이용 제한이 없어요.');
  return resolveReport(ctx, idArg, row.moderation_stopped ? '경고 및 게시 중단' : '문제 없음');
}

// ---------- 위기 알림 ----------
export async function alerts(ctx: Ctx) {
  requireAdmin(ctx);
  const rows = await moderationRows(ctx, 'crisis_alerts');
  return rows.map((a) => ({
    memo: String(a.operator_memo ?? ''), id: a.id as string, postId: (a.post_id as string | null) ?? '', keywordCount: a.keyword_count as number,
    status: a.status as string, createdAt: a.created_at as string, careSent: a.care_sent as boolean,
  }));
}

export async function setAlertStatus(ctx: Ctx, idArg: unknown, statusArg: unknown): Promise<void> {
  requireAdmin(ctx);
  const status = str(statusArg, 20);
  if (!STATUSES.includes(status)) throw new HttpError(400, '상태 값이 올바르지 않아요.');
  check(await ctx.db.from('crisis_alerts').update({ status }).eq('id', str(idArg, 60)));
}

// 위기 알림이 걸린 글의 작성자에게 도움 안내를 보냅니다.
export async function sendCareNotice(ctx: Ctx, alertIdArg: unknown): Promise<void> {
  requireAdmin(ctx);
  const alert = check(await ctx.db.from('crisis_alerts').select('*').eq('id', str(alertIdArg, 60)).maybeSingle()) as Row | null;
  if (!alert) throw new HttpError(404, '위기 알림을 찾을 수 없어요.');
  if (alert.care_sent) throw new HttpError(409, '이미 도움 안내를 보냈어요.');
  const post = alert.post_id
    ? (check(await ctx.db.from('posts').select('id,author_id').eq('id', alert.post_id as string).maybeSingle()) as Row | null)
    : null;
  if (!post?.author_id) throw new HttpError(404, '글이 삭제되어 작성자를 찾을 수 없어요.');
  await pushNotifications(ctx, [
    {
      userId: post.author_id as string,
      type: 'care',
      text: '지금 마음이 많이 힘드신 것 같아요. 혼자가 아니에요. 자살예방 상담전화 109(24시간), 정신건강 위기상담 1577-0199, 청소년 상담전화 1388에서 이야기를 나눌 수 있어요.',
    },
  ]);
  check(await ctx.db.from('crisis_alerts').update({ care_sent: true }).eq('id', alert.id as string));
}

// ---------- 개인정보 열람 (열람할 때마다 기록이 남아요) ----------
async function readIdentity(ctx: Ctx, admin: UserRow, userId: string, reason: 'crisis-alert' | 'super-admin') {
  const target = check(await ctx.db.from('users').select('id,email,nickname').eq('id', userId).maybeSingle()) as Row | null;
  if (!target) throw new HttpError(404, '사용자를 찾을 수 없어요.');
  const found = check(await ctx.db.from('identities').select('name,birth_date,phone').eq('user_id', userId).maybeSingle()) as Row | null;
  check(
    await ctx.db.from('identity_logs').insert({
      id: newId(), admin_id: admin.id, admin_nickname: admin.nickname, target_nickname: target.nickname, reason, at: iso(ctx),
    }),
  );
  return {
    userId: target.id as string,
    nickname: target.nickname as string,
    email: target.email as string,
    identity: found ? { name: found.name as string, birthDate: found.birth_date as string, phone: found.phone as string } : null,
  };
}

// 모든 운영자: 처리가 끝나지 않은 위기 알림의 글 작성자만 열람할 수 있어요.
export async function identityForAlert(ctx: Ctx, alertIdArg: unknown) {
  const admin = requireAdmin(ctx);
  const alert = check(await ctx.db.from('crisis_alerts').select('*').eq('id', str(alertIdArg, 60)).maybeSingle()) as Row | null;
  if (!alert) throw new HttpError(404, '위기 알림을 찾을 수 없어요.');
  if (alert.status === 'done') throw new HttpError(403, '처리가 끝난 위기 알림이라 개인정보를 볼 수 없어요.');
  const post = alert.post_id
    ? (check(await ctx.db.from('posts').select('id,author_id').eq('id', alert.post_id as string).maybeSingle()) as Row | null)
    : null;
  if (!post?.author_id) throw new HttpError(404, '글이 삭제되어 작성자를 찾을 수 없어요.');
  return readIdentity(ctx, admin, post.author_id as string, 'crisis-alert');
}

// 총괄 운영자 전용: 모든 회원 목록(개인정보는 포함하지 않아요)
export async function listMembers(ctx: Ctx) {
  requireSuperAdmin(ctx);
  const users = check(await ctx.db.from('users').select('id,nickname,email,role,created_at').order('created_at', { ascending: true })) as Row[];
  const ids = new Set((check(await ctx.db.from('identities').select('user_id')) as Row[]).map((r) => r.user_id as string));
  return users.map((u) => ({
    id: u.id as string, nickname: u.nickname as string, email: u.email as string, role: u.role as string,
    createdAt: u.created_at as string, hasIdentity: ids.has(u.id as string),
  }));
}

export async function viewIdentity(ctx: Ctx, userIdArg: unknown) {
  const admin = requireSuperAdmin(ctx);
  return readIdentity(ctx, admin, str(userIdArg, 60), 'super-admin');
}

export async function identityLogs(ctx: Ctx) {
  requireSuperAdmin(ctx);
  const rows = check(await ctx.db.from('identity_logs').select('*').order('at', { ascending: false }).limit(50)) as Row[];
  return rows.map((l) => ({
    id: l.id as string, adminId: (l.admin_id as string | null) ?? '', adminNickname: l.admin_nickname as string,
    targetNickname: l.target_nickname as string, reason: l.reason as string, at: l.at as string,
  }));
}

// ---------- 운영자 계정 관리 ----------
// 운영자 계정을 만드는 유일한 경로. 운영자만 호출할 수 있어요.
export async function createAdmin(ctx: Ctx, inputArg: unknown): Promise<void> {
  requireAdmin(ctx);
  const input = (inputArg ?? {}) as Row;
  const email = normEmail(str(input.email, 200));
  const nickname = str(input.nickname, 100).trim();
  const password = str(input.password, 200);
  if (!EMAIL_PATTERN.test(email)) throw new HttpError(400, '올바른 이메일 형식이 아니에요.');
  await assertEmailAvailable(ctx, email);
  await assertNicknameAvailable(ctx, nickname);
  assertPassword(password);
  const created = await ctx.db.from('users').insert({
    id: newId(), email, password_hash: await hashPassword(password), nickname, nickname_key: nicknameKey(nickname),
    role: 'admin', leaves: 0, earned_today: 0, earned_date: null, created_at: iso(ctx),
  });
  if (isUniqueViolation(created.error)) throw new HttpError(409, '이미 사용 중인 이메일 또는 닉네임이에요.');
  check(created);
}

export async function listAdmins(ctx: Ctx) {
  const me = requireSuperAdmin(ctx);
  const rows = check(await ctx.db.from('users').select('id,email,nickname,role,created_at').eq('role', 'admin').order('created_at', { ascending: true })) as Row[];
  return rows
    .filter((u) => u.id !== me.id && !isSuperAdmin(ctx, u as UserRow))
    .map((u) => ({ id: u.id as string, email: u.email as string, nickname: u.nickname as string, createdAt: u.created_at as string }));
}

// 운영자 계정을 삭제하고, 그 이메일의 로그인·가입을 막아요. (글은 "탈퇴한 사용자"로 남고 고정은 풀려요)
export async function removeAdmin(ctx: Ctx, userIdArg: unknown): Promise<void> {
  requireSuperAdmin(ctx);
  const userId = str(userIdArg, 60);
  const target = check(await ctx.db.from('users').select('*').eq('id', userId).maybeSingle()) as UserRow | null;
  if (!target || target.role !== 'admin') throw new HttpError(404, '운영자 계정을 찾을 수 없어요.');
  if (isSuperAdmin(ctx, target)) throw new HttpError(403, '총괄 운영자 계정은 삭제할 수 없어요.');
  check(await ctx.db.from('blocked_emails').upsert({ email: normEmail(target.email), at: iso(ctx) }, { onConflict: 'email' }));
  check(await ctx.db.from('posts').update({ pinned: false }).eq('author_id', userId));
  check(await ctx.db.from('users').delete().eq('id', userId));
  if (target.auth_user_id) {
    const { error } = await ctx.db.auth.admin.deleteUser(target.auth_user_id);
    if (error) console.error('[Auth] removed admin identity cleanup failed:', error.code);
  }
}

export async function blockedEmails(ctx: Ctx) {
  requireSuperAdmin(ctx);
  const rows = check(await ctx.db.from('blocked_emails').select('*').order('at', { ascending: false })) as Row[];
  return rows.map((r) => ({ email: r.email as string, at: r.at as string }));
}

export async function unblockEmail(ctx: Ctx, emailArg: unknown): Promise<void> {
  requireSuperAdmin(ctx);
  check(await ctx.db.from('blocked_emails').delete().eq('email', normEmail(str(emailArg, 200))));
}

export function crisisKeywords(ctx: Ctx) { requireAdmin(ctx); return CRISIS_GROUPS; }

export async function saveMemo(ctx: Ctx, kind: unknown, id: unknown, memo: unknown) {
  requireAdmin(ctx);
  if ((kind !== 'alert' && kind !== 'report') || typeof memo !== 'string' || memo.length > 2000) throw new HttpError(400, '메모는 2,000자까지 입력할 수 있어요.');
  check(await ctx.db.from(kind === 'alert' ? 'crisis_alerts' : 'reports').update({operator_memo: memo}).eq('id', str(id, 60)).select('id').single());
}

export async function restrictionHistory(ctx: Ctx, idArg: unknown) {
  requireAdmin(ctx);
  const report = check(await ctx.db.from('reports').select('target_type,target_id,moderation_author').eq('id',str(idArg,60)).maybeSingle());
  if (!report) throw new HttpError(404,'신고를 찾을 수 없어요.');
  const table = report.target_type === 'post' ? 'posts' : report.target_type === 'comment' ? 'comments' : 'direct_notes';
  const author = table === 'direct_notes' ? 'sender_id' : 'author_id';
  const target = check(await ctx.db.from(table).select(author).eq('id',report.target_id).maybeSingle()) as Row | null;
  const uid = target?.[author] ?? report.moderation_author;
  const entries: {id:string;days:number;createdAt:string}[] = [];
  if (typeof uid !== 'string') return {known:false,entries};
  for (let offset=0;;offset+=200) {
    const rows = check(await ctx.db.from('moderation_history').select('id,restriction_days,created_at,reports!inner(moderation_author)').eq('reports.moderation_author',uid).eq('action','이용 제한').not('restriction_days','is',null).order('created_at',{ascending:false}).order('id',{ascending:false}).range(offset,offset+199)) as Row[];
    entries.push(...rows.map(r=>({id:String(r.id),days:Number(r.restriction_days),createdAt:String(r.created_at)})));
    if (rows.length < 200) break;
  }
  return {known:true,entries};
}

export async function authorSanctions(ctx: Ctx, kind: unknown, idArg: unknown) {
  requireAdmin(ctx);
  const id = str(idArg,60);
  let uid: unknown;
  if (kind === 'alert') {
    const alert = check(await ctx.db.from('crisis_alerts').select('post_id').eq('id',id).maybeSingle());
    if (alert) uid = check(await ctx.db.from('posts').select('author_id').eq('id',alert.post_id).maybeSingle())?.author_id;
  } else if (kind === 'report') {
    const r = check(await ctx.db.from('reports').select('target_id,target_type,moderation_author').eq('id',id).maybeSingle());
    if (r) {
      const table = r.target_type==='note'?'direct_notes':r.target_type==='comment'?'comments':'posts';
      const field = table==='direct_notes'?'sender_id':'author_id';
      const target = check(await ctx.db.from(table).select(field).eq('id',r.target_id).maybeSingle()) as Row|null;
      uid = target?.[field] ?? r.moderation_author;
    }
  } else throw new HttpError(400,'알 수 없는 검토 유형이에요.');
  if(typeof uid!=='string') return null;
  const scope = () => ctx.db.from('moderation_history').select('id,action,restriction_days,created_at,reports!inner(moderation_author)',{count:'exact'}).eq('reports.moderation_author',uid);
  const [user,recent,warnings,restrictions] = await Promise.all([
    ctx.db.from('users').select('nickname').eq('id',uid).maybeSingle(),
    scope().in('action',['경고 및 게시 중단','이용 제한']).order('created_at',{ascending:false}).order('id',{ascending:false}).limit(8),
    scope().eq('action','경고 및 게시 중단').limit(1),scope().eq('action','이용 제한').limit(1),
  ]);
  check(warnings);check(restrictions);
  return {nickname:check(user)?.nickname ?? '알 수 없는 계정', warnings:warnings.count ?? 0, restrictions:restrictions.count ?? 0,
    recent:(check(recent) as Row[]).map(r=>({id:r.id,action:r.action,days:r.restriction_days,createdAt:r.created_at}))};
}
