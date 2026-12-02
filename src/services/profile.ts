import { HttpError } from '../lib/errors';
import { assertNotRestricted, check, hiddenAuthorIds, isSuperAdmin, isUniqueViolation, newId, requireUser, str, usersByIds } from './common';
import type { Ctx, Row } from './common';

function uuid(arg: unknown) {
  const id = str(arg, 36);
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(id)) throw new HttpError(400, '올바르지 않은 주소예요.');
  return id.toLowerCase();
}
function offset(arg: unknown) { return typeof arg === 'number' && Number.isSafeInteger(arg) && arg >= 0 && arg <= 1000000 ? arg : 0; }
export async function profile(ctx: Ctx, arg: unknown, startArg: unknown) {
  const me = requireUser(ctx), id = uuid(arg), start = offset(startArg);
  if ((await hiddenAuthorIds(ctx, me.id)).has(id)) throw new HttpError(404, '프로필을 볼 수 없어요.');
  const user = check(await ctx.db.from('users').select('nickname,avatar,bio,email,role').eq('id', id).maybeSingle());
  if (!user) throw new HttpError(404, '프로필을 볼 수 없어요.');
  const rows = check(await ctx.db.from('posts').select('id,title,category,created_at').eq('author_id', id)
    .eq('hidden', false).eq('moderation_hidden', false).eq('is_private', false)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).range(start, start + 20)) as Row[];
  const growthTotal = Number(check(await ctx.db.rpc('garden_total',{p_user:id})));
  return { nickname:user.nickname, avatar:user.avatar, bio:user.bio, growthStep:[0,3,20,50,100,170,270,400,580,800,1100,1500,2100,3000,4000].filter(min=>growthTotal>=min).length, fixedGrowth:user.role==='admin' && String(user.email).trim().toLowerCase()===ctx.env.superAdminEmail, own: me.id === id, more: rows.length > 20, posts: rows.slice(0, 20) };
}
export async function garden(ctx: Ctx) {
  const me = requireUser(ctx);
  const [user, total] = await Promise.all([ctx.db.from('users').select('bio,garden_season,garden_sky').eq('id', me.id).single(), ctx.db.rpc('garden_total', { p_user: me.id })]);
  const settings = check(user);
  const s = settings as Row | null; return { bio: typeof s?.bio === 'string' ? s.bio : '', total: Number(check(total)), mood: { season: s?.garden_season ?? null, sky: s?.garden_sky ?? null } };
}
export async function saveBio(ctx: Ctx, arg: unknown) {
  const me = requireUser(ctx);
  assertNotRestricted(ctx, me);
  const bio = typeof arg === 'string' ? arg.trim() : '';
  if (Array.from(bio).length > 500) throw new HttpError(400, '자기소개는 500자까지 쓸 수 있어요.');
  check(await ctx.db.from('users').update({ bio }).eq('id', me.id));
}
export async function send(ctx: Ctx, recipient: unknown, arg: unknown) {
  const me = requireUser(ctx);
  const body = typeof arg === 'string' ? arg.trim() : '';
  if (!body || Array.from(body).length > 1000) throw new HttpError(400, '쪽지를 1~1,000자로 입력해주세요.');
  const result = check(await ctx.db.rpc('send_direct_note', { p_sender: me.id, p_recipient: uuid(recipient), p_body: body, p_unlimited: isSuperAdmin(ctx, me) }));
  if (result === 'insufficient') throw new HttpError(400, '나뭇잎이 30개 필요해요.');
  if (result !== 'sent') throw new HttpError(403, '이 계정에 쪽지를 보낼 수 없어요.');
}
export async function inbox(ctx: Ctx, arg: unknown, folder?: unknown) {
  const me = requireUser(ctx), start = offset(arg);
  const sent = folder === 'sent';
  const peer = sent ? 'recipient_id' : 'sender_id';
  const rows = check(await ctx.db.from('direct_notes').select('id,sender_id,recipient_id').eq(sent ? 'sender_id' : 'recipient_id', me.id).eq('hidden', false)
    .order('created_at', { ascending: false }).order('id', { ascending: false }).range(start, start + 20)) as Row[];
  const names = await usersByIds(ctx, rows.map(r => r[peer] as string));
  return { more: rows.length > 20, notes: rows.slice(0,20).map(r => ({ id: r.id, nickname: names.get(r[peer] as string)?.nickname ?? '알 수 없음' })) };
}
export async function noteDetail(ctx: Ctx, arg: unknown, folder?: unknown) {
  const me = requireUser(ctx), id = uuid(arg);
  const sent = folder === 'sent';
  const note = check(await ctx.db.from('direct_notes').select('id,sender_id,recipient_id,body,created_at').eq('id', id).eq(sent ? 'sender_id' : 'recipient_id', me.id).eq('hidden', false).maybeSingle());
  if (!note) throw new HttpError(404, '이 쪽지를 볼 수 없어요.');
  const [names, reports] = await Promise.all([
    usersByIds(ctx, [sent ? note.recipient_id : note.sender_id]),
    ctx.db.from('reports').select('id').eq('target_type', 'note').eq('target_id', id).eq('reporter_id', me.id).limit(1),
  ]);
  return { ...note, nickname: names.get(sent ? note.recipient_id : note.sender_id)?.nickname ?? '알 수 없음', reported: (check(reports) as Row[]).length > 0 };
}
export async function report(ctx: Ctx, arg: unknown, reasonArg: unknown) {
  const me = requireUser(ctx), id = uuid(arg), reason = str(reasonArg, 250);
  if (!reason) throw new HttpError(400, '신고 이유를 입력해주세요.');
  const note = check(await ctx.db.from('direct_notes').select('body').eq('id', id).eq('recipient_id', me.id).maybeSingle());
  if (!note) throw new HttpError(404, '받은 쪽지만 신고할 수 있어요.');
  const result = await ctx.db.from('reports').insert({ id: newId(), target_type: 'note', target_id: id, target_preview: note.body, reason: '쪽지 신고', detail: reason, reporter_id: me.id });
  if (!isUniqueViolation(result.error)) check(result);
}

export async function saveMood(ctx:Ctx, season:unknown, sky:unknown) {
  const me = requireUser(ctx);
  if(typeof season!=='string' || !['auto','spring','summer','autumn','winter'].includes(season) || typeof sky!=='string' || !['auto','dawn','breeze','sunset','shower','rain','mist','cloud','firefly','stars','rainbow'].includes(sky)) throw new HttpError(400,'정원 분위기를 다시 골라주세요.');
  check(await ctx.db.from('users').update({garden_season:season,garden_sky:sky}).eq('id',me.id));
}

export async function subscriptions(ctx: Ctx) {
  const me = requireUser(ctx);
  const hidden = await hiddenAuthorIds(ctx, me.id);
  const ids: string[] = [];
  for (let start = 0;; start += 200) {
    const rows = check(await ctx.db.from('subscriptions').select('author_id').eq('subscriber_id', me.id).order('author_id').range(start,start+199));
    if (!rows || !rows.length) break;
    ids.push(...rows.map(r=>String(r.author_id)).filter(id=>!hidden.has(id)));
    if (rows.length < 200) break;
  }
  const users = await usersByIds(ctx, ids);
  return ids.flatMap(id=>{const u=users.get(id);return u ? [{id,nickname:u.nickname,avatar:u.avatar}] : [];});
}

function calendarDay(zone: unknown, date = new Date()) {
  if (typeof zone !== 'string' || zone.length > 80) throw new HttpError(400,'시간대를 확인해주세요.');
  try {
    const parts = new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(date);
    return ['year','month','day'].map(k=>parts.find(p=>p.type===k)?.value).join('-');
  } catch { throw new HttpError(400,'시간대를 확인해주세요.'); }
}
export async function calendarVisit(ctx: Ctx, zone: unknown) {
  const me = requireUser(ctx);
  check(await ctx.db.from('mind_calendar').upsert({user_id:me.id,day:calendarDay(zone)},{onConflict:'user_id,day',ignoreDuplicates:true}));
}
export async function calendarSave(ctx: Ctx, zone: unknown, day: unknown, note: unknown) {
  const me = requireUser(ctx);
  if (day !== calendarDay(zone) || typeof note !== 'string' || note.length > 120 || /[\r\n]/.test(note)) throw new HttpError(400,'오늘의 말을 한 줄, 120자 이내로 적어주세요.');
  check(await ctx.db.from('mind_calendar').upsert({user_id:me.id,day,note:note.trim()},{onConflict:'user_id,day'}));
}
export async function calendarMonth(ctx: Ctx, zone: unknown, month: unknown) {
  const me = requireUser(ctx);
  const today = calendarDay(zone);
  if (typeof month !== 'string' || !/^20\d\d-(0[1-9]|1[0-2])$/.test(month)) throw new HttpError(400,'달을 다시 선택해주세요.');
  const notes = check(await ctx.db.from('mind_calendar').select('day,note').eq('user_id',me.id).gte('day',`${month}-01`).lte('day',`${month}-31`.replace(/-31$/,`-${new Date(Date.UTC(+month.slice(0,4),+month.slice(5),0)).getUTCDate()}`)));
  const [y,m] = month.split('-').map(Number);
  const from = new Date(Date.UTC(y,m-1,0)).toISOString(), to = new Date(Date.UTC(y,m,2)).toISOString();
  const stamps = new Set((notes ?? []).map(n=>String(n.day)));
  for(let start=0;;start+=200) {
    const rows = check(await ctx.db.from('posts').select('created_at').eq('author_id',me.id).gte('created_at',from).lt('created_at',to).order('created_at').order('id').range(start,start+199));
    for(const row of rows ?? []) { const day = calendarDay(zone,new Date(String(row.created_at))); if(day.startsWith(month+'-')) stamps.add(day); }
    if (!rows || rows.length<200) break;
  }
  return {today, stamps:[...stamps], notes:notes ?? []};
}

const letterZone = 'Asia/Seoul';
export async function sealLetter(ctx: Ctx, title: unknown, body: unknown, period: unknown) {
  const me = requireUser(ctx);
  assertNotRestricted(ctx,me);
  if(typeof title!=='string' || typeof body!=='string' || !title.trim() || !body.trim() || title.length>60 || body.length>1000) throw new HttpError(400,'제목과 편지 내용을 확인해주세요.');
  const [y,m,d] = calendarDay(letterZone).split('-').map(Number);
  let date: Date;
  if(period==='week') date=new Date(Date.UTC(y,m-1,d+7));
  else {
    const months = period==='month' ? 1 : period==='threeMonths' ? 3 : period==='sixMonths' ? 6 : period==='year' ? 12 : 0;
    if (!months) throw new HttpError(400,'편지를 열 시점을 골라주세요.');
    const targetMonth = m-1+months;
    date = new Date(Date.UTC(y,targetMonth,Math.min(d,new Date(Date.UTC(y,targetMonth+1,0)).getUTCDate())));
  }
  const opensOn=date.toISOString().slice(0,10);
  check(await ctx.db.from('time_letters').insert({user_id:me.id,title:title.trim(),body:body.trim(),opens_on:opensOn}));
  return {opensOn};
}
export async function letters(ctx: Ctx) {
  const me=requireUser(ctx);
  const today=calendarDay(letterZone);
  const items: {id:string;opensOn:string;ready:boolean;opened:boolean}[]=[];
  for(let offset=0;;offset+=200) {
    const rows=check(await ctx.db.from('time_letters').select('id,opens_on,opened_at').eq('user_id',me.id).order('opens_on').order('id').range(offset,offset+199));
    for(const r of rows??[]) items.push({id:String(r.id),opensOn:String(r.opens_on),ready:String(r.opens_on)<=today,opened:!!r.opened_at});
    if(!rows || rows.length<200) return items;
  }
}
export async function openLetter(ctx: Ctx, arg: unknown) {
  const me=requireUser(ctx), id=uuid(arg), today=calendarDay(letterZone);
  const row=check(await ctx.db.from('time_letters').select('title,body,opened_at').eq('id',id).eq('user_id',me.id).lte('opens_on',today).maybeSingle());
  if(!row) throw new HttpError(404,'아직 열 수 없거나 찾을 수 없는 편지예요.');
  if(!row.opened_at) check(await ctx.db.from('time_letters').update({opened_at:new Date().toISOString()}).eq('id',id).eq('user_id',me.id).is('opened_at',null));
  return {title:String(row.title),body:String(row.body)};
}
