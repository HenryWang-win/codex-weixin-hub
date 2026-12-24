import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { openSync, readSync, closeSync, fstatSync, realpathSync, statSync } from 'node:fs';
import { join, relative, isAbsolute, resolve } from 'node:path';

export class Notice extends Error {}
export const short = (value, size = 50) => {
  const text = String(value ?? '').replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
  return text.length > size ? text.slice(0, size) + '…' : text;
};
export const cleanDir = value => (value || '').replace(/^\\\\\?\\(?=[a-z]:\\)/i, '');
const key = value => createHash('sha256').update(value).digest('hex').toUpperCase();
export const ownerKey = (account, sender) => key(JSON.stringify([account, sender]));
const terminal = new Set(['completed', 'failed', 'interrupted', 'aborted']);
const display = { inProgress: '执行中', completed: '已完成', failed: '失败', interrupted: '中断', aborted: '中断', empty: '未开始' };
export const label = item => item.archived ? '归档' : display[item.status] || '待核实';
export const when = seconds => new Date(seconds * 1000).toLocaleString('sv-SE', {timeZone:'Asia/Shanghai'}).slice(0, 16);

function legacyStatus(home, entry) {
  let descriptor;
  try {
    const path = realpathSync(cleanDir(entry.rollout_path));
    const rel = relative(realpathSync(home), path);
    if (isAbsolute(rel) || !/^(sessions|archived_sessions)[\\/]/i.test(rel) || !path.endsWith(entry.id + '.jsonl')) return;
    descriptor = openSync(path, 'r');
    const end = fstatSync(descriptor).size;
    const buffer = Buffer.alloc(Math.min(end, 4 * 1024 * 1024));
    readSync(descriptor, buffer, 0, buffer.length, end - buffer.length);
    const lines = buffer.toString().trimEnd().split('\n');
    if (end > buffer.length) lines.shift();
    for (const line of lines.reverse()) {
      if (!line.includes('event_msg')) continue;
      const event = JSON.parse(line);
      if (event.type !== 'event_msg') continue;
      const status = {task_started:'inProgress', task_complete:'completed', turn_aborted:'interrupted', task_failed:'failed'}[event.payload?.type];
      if (status) return status;
    }
  } catch { return; } finally { if (descriptor !== undefined) closeSync(descriptor); }
}

function openDb(home, name) {
  return new DatabaseSync(join(home, name), {readOnly:true, timeout:1200});
}

export function localInfo(home, ids) {
  const state = openDb(home, 'state_5.sqlite');
  let history;
  try {
    const hasOrigin = state.prepare('PRAGMA table_info(threads)').all().some(field => field.name === 'originator');
    const get = state.prepare(`SELECT id,cwd,archived,history_mode,rollout_path,updated_at,substr(title,1,180) AS title, substr(first_user_message,1,350) AS firstMessage,
      first_user_message LIKE 'WeChat bridge rule:%' ${hasOrigin ? "OR originator='codex-weixin'" : ''} AS weixin,
      json_extract(sandbox_policy,'$.type') AS policy FROM threads WHERE id=? AND source NOT LIKE '{%'`);
    const result = new Map();
    let last;
    for (const id of ids) {
      const entry = get.get(id);
      if (!entry) continue;
      if (entry.history_mode === 'paginated') {
        history ??= openDb(home, 'thread_history_1.sqlite');
        last ??= history.prepare('SELECT status FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1');
        entry.status = last.get(id)?.status;
      } else if (entry.history_mode === 'legacy') entry.status = legacyStatus(home, entry);
      entry.cwd = cleanDir(entry.cwd);
      result.set(id, entry);
    }
    return result;
  } finally { history?.close(); state.close(); }
}

async function visibleThreads(client, archived) {
  const result = [];
  const seen = new Set();
  let cursor;
  do {
    const page = await client.request('thread/list', {archived, limit:100, modelProviders:[], sortKey:'updated_at', ...(cursor ? {cursor} : {})}, 20000);
    for (const thread of page.data) {
      if (!thread.ephemeral && !thread.agentRole && !thread.agentNickname && typeof thread.source === 'string') result.push({...thread, archived});
    }
    cursor = page.nextCursor;
    if (cursor && seen.has(cursor)) throw new Notice('索引分页异常，请稍后再试。');
    seen.add(cursor);
  } while (cursor);
  return result;
}

export async function inheritedTurn(client, id, offset = 0) {
  let cursor;
  let remaining = offset;
  const seen = new Set();
  do {
    const page = await client.request('thread/turns/list',{
      threadId:id, sortDirection:'desc', limit:Math.min(remaining+1,25), ...(cursor ? {cursor} : {})
    },20000);
    const turn = page.data?.[remaining];
    if (turn) return {time:turn.startedAt, status:turn.status, messages:turn.items || []};
    remaining -= page.data?.length || 0;
    cursor = page.nextCursor;
    if (!page.data?.length || seen.has(cursor)) break;
    seen.add(cursor);
  } while (cursor);
}

export async function catalog(client, home, store, sender, visible = () => true) {
  await client.ensureConnected();
  const threads = [...await visibleThreads(client, false), ...await visibleThreads(client, true)];
  const sessions = store.listSessions();
  const foreign = new Set(sessions.filter(row => row.senderId !== sender).map(row => row.threadId).filter(Boolean));
  const ours = sessions.filter(row => row.senderId === sender);
  const active = store.getActiveSession(sender)?.id;
  const local = localInfo(home, threads.map(row => row.id));
  const merged = new Map();
  for (const thread of threads) {
    const info = local.get(thread.id);
    if (!info || foreign.has(thread.id) || !visible(info.cwd)) continue;
    const session = ours.find(row => row.threadId === thread.id && row.id === active) || ours.find(row => row.threadId === thread.id);
    const wx = Boolean(info.weixin || session?.title?.startsWith('微信分支 '));
    if (!info.status && thread.forkedFromId) {
      const inherited = await inheritedTurn(client,thread.id).catch(()=>undefined);
      info.status = inherited?.status;
    }
    const title = wx ? session?.title || '微信对话' : thread.name || info.title || thread.preview;
    const row = {id:thread.id, session, wx, title:short(title || '未命名',100), cwd:info.cwd,
      time:Math.max(thread.updatedAt || 0, info.updated_at), status:thread.status?.type === 'active' ? 'inProgress' : info.status,
      archived:Boolean(thread.archived || info.archived), direct:thread.canAcceptDirectInput !== false,
      searchText: [info.title,info.firstMessage,thread.preview].filter(Boolean).join(' '),
      policy:info.policy, current:session?.id === active && Boolean(session)};
    merged.set(row.id, row);
  }
  for (const session of ours) {
    if (!visible(session.workspace) || (session.threadId && (foreign.has(session.threadId) || merged.has(session.threadId)))) continue;
    const row = {id:session.threadId, session, wx:true, title:short(session.title), cwd:session.workspace,
      time:Date.parse(session.updatedAt)/1000, status:session.threadId ? 'unavailable' : 'empty', current:session.id === active,
      direct:!session.threadId, archived:false};
    merged.set(row.id || session.id, row);
  }
  const rows = [...merged.values()];
  for (const row of rows) row.hash = key(row.id || row.session.id);
  for (const row of rows) {
    let length = 5;
    while (length < 64 && rows.some(other => row !== other && other.hash.startsWith(row.hash.slice(0,length)))) length++;
    row.code = row.hash.slice(0,length);
  }
  return rows.sort((left,right) => right.time - left.time || left.code.localeCompare(right.code));
}

const normalize = value => value.normalize('NFKC').toLowerCase().replace(/人工智能/g,'ai').replace(/[\s·_—-]+/g,'');

export function matches(row, query) {
  if (!query) return true;
  const fields = normalize([row.title,row.cwd,row.code,row.searchText,row.session?.lastPromptPreview].filter(Boolean).join(' '));
  return query.trim().split(/\s+/).every(word => fields.includes(normalize(word)));
}

export function pick(rows, input) {
  const code = input.toUpperCase().trim();
  const result = rows.filter(row => row.code === code || (row.id && row.id.toUpperCase() === code));
  if (result.length !== 1) throw new Notice('编号无效或已变化，请发 /all 获取当前编号。');
  return result[0];
}

export function checkTarget(row, allowed, expectedCwd) {
  if (!row || row.archived) throw new Notice('已归档或不可见。仅支持查看，请先在电脑上恢复。');
  if (row.direct === false) throw new Notice('Codex 暂不允许向此对话直接发送，请在电脑版核实。');
  if (row.status === 'inProgress') throw new Notice('该对话显示执行中，未追加任务。请稍后用 /peek 查看。');
  if (row.id && !terminal.has(row.status)) throw new Notice('无法确认对话是否空闲，未发送。请在电脑上确认。');
  let directory;
  try { directory = realpathSync(row.cwd); if (!statSync(directory).isDirectory()) throw Error(); }
  catch { throw new Notice('原工作目录已不可用，未发送。请先在电脑上检查目录。'); }
  if (!isAbsolute(row.cwd) || !allowed(row.cwd) || !allowed(directory)) throw new Notice('工作目录不在允许范围内，未发送。');
  if (expectedCwd && resolve(cleanDir(expectedCwd)).toLowerCase() !== resolve(row.cwd).toLowerCase()) throw new Notice('工作目录已变化，请重新选择对话。');
}

export function recentPage(home, id, offset) {
  const db = openDb(home, 'thread_history_1.sqlite');
  try {
    const turns = db.prepare('SELECT turn_id,status,started_at FROM thread_turns WHERE thread_id=? ORDER BY rollout_ordinal DESC LIMIT 1 OFFSET ?').get(id,offset);
    if (!turns) return;
    const messages = db.prepare(`SELECT item_type, item_json FROM thread_items WHERE thread_id=? AND turn_id=? AND item_type IN ('userMessage','agentMessage') ORDER BY rollout_ordinal DESC LIMIT 40`).all(id,turns.turn_id);
    return {time:turns.started_at, status:turns.status, messages:messages.reverse().map(row => JSON.parse(row.item_json))};
  } finally { db.close(); }
}
