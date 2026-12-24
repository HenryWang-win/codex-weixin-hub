import { join, isAbsolute } from 'node:path';
import { realpathSync, statSync } from 'node:fs';
import { createDispatcher } from './turns.mjs';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { catalog, checkTarget, inheritedTurn, label, localInfo, matches as matchesQuery, Notice, ownerKey, pick, recentPage, short, when } from './catalog.mjs';

const help = `直接发消息即可连续聊天，不必新建。
我的对话 · 查找对话 关键词 · 切换到 编号 · 返回主对话
关注 编号 · 我的关注 · 取消关注 编号
/all 全部主对话（含归档） · /all 2 第2页
/pc 电脑 · /wx 微信 · /busy 执行中 · /archived 归档
/find 关键词 搜标题、首问或目录，可空格分词 · /more 下一页
/peek 编号 查看最近一轮；末尾加 2 看上一轮
/ask 编号 要求 只发一轮，不切换
/use 编号 切换，下一条消息才发送
/fork [编号] 复制上下文到微信分支，不重发\n/home 回最初的微信对话 · /here 查看当前
/resume 原微信会话列表 · /new 另开对话
忙碌、归档、目录失效时不追加。状态来自本机上次记录。`;
const lists = {all:'全部', pc:'电脑', wx:'微信', busy:'执行中', archived:'已归档', find:'搜索',pins:'我的关注'};
const aliases = new Map(Object.entries({'全部':'all','对话':'all','电脑':'pc','微信':'wx','搜索':'find','查看':'peek','切换':'use','派单':'ask','返回':'home','当前':'here','帮助':'chats','下一页':'more','进度':'busy','分支':'fork','归档':'archived','search':'find','list':'all'}));
const notice = error => error instanceof Notice ? error.message : '本机对话接口暂不可用，请稍后重试。没有自动改发其他对话。';
const pageSize = 8;
const heading = row => `${row.current ? '★' : ''}${row.code}${row.pinned?' ♥':''} ${row.wx ? '微信' : '电脑'} · ${label(row)} · ${short(row.title,42)}`;

export function routeText(text) {
  const trimmed = text.trim();
  const shortcuts = new Map([
    ['我的对话','/all'],['全部对话','/all'],['我的关注','/pins'],['当前对话','/here'],
    ['返回主对话','/home'],['回到主对话','/home'],['查看进度','/busy'],['下一页','/more'],['对话帮助','/chats']
  ]);
  if (shortcuts.has(trimmed)) return shortcuts.get(trimmed);
  const query = /^(?:查找|搜索)对话[：:\s]+(.+)$/.exec(trimmed);
  if (query) return '/find '+query[1];
  const action = /^(切换到|切换对话|查看对话|关注|取消关注)\s*([0-9a-f]{5,64})$/i.exec(trimmed);
  if (!action) return text;
  const commands = {'切换到':'use','切换对话':'use','查看对话':'peek','关注':'pin','取消关注':'unpin'};
  return '/'+commands[action[1]]+' '+action[2];
}

function listPage(rows, state) {
  const {kind, query, page} = state;
  const matches = rows.filter(row => {
    if (kind === 'pins' && !row.pinned) return false;
    if (kind === 'pc' && row.wx || kind === 'wx' && !row.wx || kind === 'busy' && row.status !== 'inProgress' || kind === 'archived' && !row.archived) return false;
    return matchesQuery(row,query);
  });
  const pages = Math.max(1, Math.ceil(matches.length / pageSize));
  if (!Number.isSafeInteger(page) || page < 1 || page > pages) throw new Notice(`页码范围：1 至 ${pages}。`);
  const items = matches.slice((page-1)*pageSize,page*pageSize);
  const lines = [`${lists[kind]} · ${matches.length} 条 · 第 ${page}/${pages} 页 · ★当前`];
  for (const row of items) lines.push(`${heading(row)}\n  ${when(row.time)}${row.wx && row.session?.lastPromptPreview ? ' ' + short(row.session.lastPromptPreview,28) : ''}`);
  lines.push(`${page < pages ? '/more 下一页 · ' : ''}/peek 编号 查看 · /use 编号 切换 · /chats 帮助`);
  return lines.join('\n');
}

async function showTurn(client, home, row, number, parsePrompt) {
  if (!row.id || row.status === 'unavailable') throw new Notice('该会话暂无可读历史。');
  if (!Number.isSafeInteger(number) || number < 1) throw new Notice('用法：/peek 编号 [倒数轮次]');
  const info = localInfo(home,[row.id]).get(row.id);
  if (!info) throw new Notice('会话已不可见。');
  let turn;
  if (info.history_mode === 'paginated') turn = recentPage(home,row.id,number-1) ?? await inheritedTurn(client,row.id,number-1);
  else {
    const {thread} = await client.request('thread/read',{threadId:row.id,includeTurns:true},20000);
    if (thread?.id !== row.id) throw new Notice('返回的对话不匹配。');
    const selected = thread.turns?.at(-number);
    if (selected) turn = {time:selected.startedAt,status:selected.status,messages:selected.items || []};
  }
  if (!turn) throw new Notice('没有这一轮记录。');
  const user = turn.messages.find(item => item.type === 'userMessage');
  const reply = turn.messages.findLast(item => item.type === 'agentMessage' && item.text?.trim());
  const question = parsePrompt((user?.content || []).filter(item => item.type === 'text').map(item=>item.text).join('\n')).text;
  const answer = reply?.text?.replace(/```codex-weixin(?:-server)?-actions[\s\S]*?(?:```|$)/g,'[附件]');
  return [heading(row), `目录：${short(row.cwd,150)}`, `倒数第 ${number} 轮 · ${turn.time ? when(turn.time) : ''} · ${label(turn)}`,
    `提问：${short(question,270) || '（附件或无文字）'}`, `最近回复：${short(answer,820) || '暂未记录文字回复'}`,
    `上一轮：/peek ${row.code} ${number+1}`].join('\n');
}

export async function install({base, root, accountId, senderId, pinnedOwner, homeSession, allowMedia=true, separateHome=false, home=join(homedir(),'.codex')}) {
  if (!senderId || ownerKey(accountId,senderId) !== pinnedOwner) throw new Error('Chat manager owner changed');
  const load = file => import(pathToFileURL(join(base,file+'.js')));
  const {BridgeService} = await load('bridge/service');
  const {HybridCodexRunner} = await load('codex/runner');
  const {AppServerCodexRunner} = await load('codex/app-server-runner');
  const {isWorkspaceAllowed} = await load('state/config');
  const {parsePrompt} = await load('bridge/format');
  const {accountStatePaths,resolveStatePaths} = await load('state/paths');
  const {readJsonFile,writeJsonFile} = await load('state/json-store');
  const ownerPath = accountStatePaths(resolveStatePaths(root),accountId).statePath;
  const navPath = join(root,'navigation.json');
  const nav = readJsonFile(navPath,{pins:[]});
  if (nav.owner && nav.owner !== pinnedOwner) throw Error('Owner mismatch');
  function ensureHome(service) {
    const store = service.options.stateStore;
    const saved = store.getSession(nav.home || homeSession);
    if (saved?.senderId === senderId && (nav.home || !separateHome || !saved.threadId)) return saved;
    const old = store.getActiveSession(senderId);
    const created = store.createSession(senderId,service.options.config.defaultCwd,'微信主对话');
    nav.home = created.id;
    nav.owner = pinnedOwner;
    writeJsonFile(navPath,nav);
    if (old && old.id !== homeSession) store.activateSession(old.id);
    return created;
  }
  const proto = BridgeService.prototype;
  const {handleMessage,handleCommand,runCodexTurn} = proto;
  const {run,stop} = HybridCodexRunner.prototype;
  const {loadConfig} = await load('state/config');
  const config = () => loadConfig(resolveStatePaths(root));
  if (![run, stop, handleMessage, handleCommand, runCodexTurn, AppServerCodexRunner.prototype.request].every(fn => typeof fn === 'function')) throw Error('Incompatible bridge');
  const dispatch = createDispatcher({
    home,
    options: () => {
      const cfg = config();
      return {
        allowed:path => isWorkspaceAllowed(path,cfg.allowedWorkspaces),
        sandbox:cfg.codexExecSandbox ?? 'read-only'
      };
    },
    makeClient: () => new AppServerCodexRunner({codexBin:config().codexBin})
  });
  let previous;
  const allowed = (service, path) => isWorkspaceAllowed(path,service.options.config.allowedWorkspaces);
  const owned = (service,sender) => sender === senderId && service.options.stateStore.paths.statePath === ownerPath && service.options.stateStore.listPairedSenderIds().includes(sender) && service.access.isAllowed(sender);
  const rowsFor = async service => {
    const rows = await catalog(service.runner.appServer,home,service.options.stateStore,senderId,path => allowed(service,path));
    for (const row of rows) row.pinned = Boolean(row.id && nav.pins.includes(row.id));
    return rows;
  };
  const rawRun = async (service, message, text, attachments, session, transient) => {
    const store = service.options.stateStore;
    const bound = Object.create(store);
    bound.ensureActiveSession = () => session;
    bound.getActiveSession = () => session;
    let nextPreview;
    bound.setSessionPromptPreview = (id, preview) => { nextPreview = preview; };
    bound.setThread = (sender,id) => {
      if (!id || (session.threadId && session.threadId !== id)) throw new Notice('会话编号变化，已阻止改绑。');
      if (!transient && store.getSession(session.id)?.threadId === session.threadId) {
        store.setSessionThread(session.id,id);
        if (nextPreview) store.setSessionPromptPreview(session.id,nextPreview);
        session.threadId = id;
      }
    };
    const view = Object.create(service);
    view.options = {...service.options,stateStore:bound};
    view.runner = Object.create(service.runner);
    view.runner.run = input => dispatch.run({...input,code:session.code,onCreated:id=>bound.setThread(senderId,id)});
    try { return await runCodexTurn.call(view,message,text,attachments); }
    catch (error) {
      if (error instanceof Notice) return service.reply(senderId,error.message);
      throw error;
    }
  };

  HybridCodexRunner.prototype.run = input => dispatch.run(input);
  HybridCodexRunner.prototype.stop = id => dispatch.stop(id);
  const sendFile = proto.sendLocalMedia;
  proto.sendLocalMedia = async function(sender,action) {
    if (!allowMedia) return this.reply(sender,'文件回传未开启，请在电脑上查看结果。');
    let file;
    try {
      file = realpathSync(action.path);
      if (!statSync(file).isFile() || !allowed(this,file)) throw Error();
    } catch {
      return this.reply(sender,'文件不在允许的工作目录内，或文件不可用，未回传。');
    }
    return sendFile.call(this,sender,{...action,path:file});
  };
  proto.handleMessage = async function(message) {
    if (!owned(this,message.senderId)) return;
    ensureHome(this);
    const text = message.attachments?.length || this.buffers.isActive(senderId) ? message.text : routeText(message.text);
    return handleMessage.call(this,{...message,text});
  };
  proto.runCodexTurn = async function(message,text,attachments=[]) {
    const session = this.options.stateStore.ensureActiveSession(senderId,this.options.config.defaultCwd);
    return rawRun(this,message,text,attachments,session,false);
  };
  proto.handleCommand = async function(message,command) {
    if (!owned(this,message.senderId)) return;
    const store = this.options.stateStore;
    const reply = text => this.reply(senderId,text);
    const name = aliases.get(command.name) || command.name;
    const arg = message.text.trim().replace(/^\/\S+\s*/u,'').trim();
    try {
      if (name === 'chats') return await reply(help);
      if (name === 'help' || name === 'h') {
        await reply(help);
        return handleCommand.call(this,message,command);
      }
      if (this.buffers.isActive(senderId) && (['use','home','new','bind','ask','fork'].includes(name) || (name === 'resume' && arg))) return await reply('正在合并多条消息。请先 /prompt done 提交，或 /cancelbuf 放弃缓存。');
      if (name === 'cancelbuf') return await reply(this.buffers.cancel(senderId) ? '已放弃本次缓存。' : '当前无缓存。');
      if (name === 'home') {
        const session = ensureHome(this);
        if (session?.senderId !== senderId) throw new Notice('原入口已不存在，请用 /wx 选择。');
        store.activateSession(session.id);
        return await reply(`已回到主对话：${short(session.title)}。直接发消息即可。`);
      }
      if (name === 'new') {
        const created = store.createSession(senderId,this.options.config.defaultCwd);
        return await reply(`已打开空白对话：${created.title}。原对话保留，可用 /resume 返回。`);
      }
      if (name === 'bind') {
        if (!isValidDirectory(arg,this)) return await reply('请提供允许范围内、已存在的绝对目录。');
        const session = store.createSession(senderId,arg);
        return await reply(`已在 ${short(session.workspace,180)} 新开 ${session.title}，原对话保留。`);
      }
      if (Object.hasOwn(lists,name) || name === 'more') {
        if (name === 'more' && !previous) throw new Notice('请先发 /all。');
        const numeric = name !== 'find' && /^\d+$/.test(arg);
        const state = name === 'more' ? {...previous,page:previous.page+1} : {kind:name,query:numeric?'':arg,page:numeric?Number(arg):1};
        const text = listPage(await rowsFor(this),state);
        previous = state;
        return await reply(text);
      }
      if (!['peek','use','ask','here','fork','pin','unpin'].includes(name)) return handleCommand.call(this,message,command);
      const rows = await rowsFor(this);
      const [,code='',rest=''] = /^(\S+)?(?:\s+([\s\S]*))?$/.exec(arg) || [];
      const row = name === 'here' || (['peek','fork'].includes(name) && !code) ? rows.find(item=>item.current) : pick(rows,code);
      if (!row) throw new Notice('没有选中对话。请发 /all 查看。');
      if (name === 'pin' || name === 'unpin') {
        if (rest || !row.id) throw new Notice('请先选择已有内容的对话编号。');
        nav.pins = nav.pins.filter(id=>id!==row.id);
        if (name === 'pin') nav.pins.push(row.id);
        nav.owner = pinnedOwner;
        writeJsonFile(navPath,nav);
        return await reply(`${name==='pin'?'已关注':'已取消关注'}：${row.code}。发送“我的关注”查看。`);
      }
      if (name === 'here') return await reply(`${heading(row)}\n目录：${short(row.cwd,160)}\n/peek 查看最近一轮 · /home 返回微信`);
      if (name === 'peek') return await reply(await showTurn(this.runner.appServer,home,row,Number(rest || 1),parsePrompt));
      checkTarget(row, path=>allowed(this,path),row.session?.workspace);
      if (name === 'fork') {
        if (rest || !row.id || message.attachments?.length) throw new Notice('请单独发送 /fork 或 /fork 编号，不要同时发任务。');
        const branch = await dispatch.fork({threadId:row.id,cwd:row.cwd,code:row.code});
        attach(store,senderId,row.cwd,`微信分支 ${row.code} · ${short(row.title,32)}`,branch.threadId);
        return await reply(`已复制 ${row.code} 的历史并切到新分支。原对话不变，不会同步后续消息。请现在发送新要求；/use ${row.code} 可返回。`);
      }
      if (name === 'ask') {
        if (!rest || !row.id || message.attachments?.length) throw new Notice('用法：/ask 编号 一轮文字要求。要传附件请先 /use 切换。');
        const session = row.session || {id:'once-'+row.id,threadId:row.id,senderId,workspace:row.cwd,title:row.title};
        await reply(`本轮目标：${heading(row)}。当前选择保持不变。`);
        return await rawRun(this,message,rest,[],{...session,code:row.code},true);
      }
      if (rest) throw new Notice('切换只需 /use 编号。单次派单用 /ask 编号 要求。');
      if (row.session) store.activateSession(row.session.id);
      else attach(store,senderId,row.cwd,`电脑 ${row.code} · ${short(row.title,40)}`,row.id);
      const restricted = config().codexExecSandbox === 'read-only' || row.id && !row.wx && !['disabled','danger-full-access'].includes(row.policy);
      return await reply(`已切换：${heading(row)}\n目录：${short(row.cwd,160)}\n${restricted ? '权限受限，本轮按只读处理。' : ''}下一条普通消息将发到此对话。/home 返回微信入口。`);
    } catch (error) {
      if (!(error instanceof Notice)) console.error('[chats] command failed',error?.code || error?.name || 'Error');
      return reply(notice(error));
    }
  };
  function isValidDirectory(path,service) {
    if (!isAbsolute(path)) return false;
    try { checkTarget({cwd:path,status:'empty'},value=>allowed(service,value)); return true; } catch { return false; }
  }
  return {rowsFor,BridgeService};
}

function attach(store,sender,cwd,title,threadId) {
  const old = store.getActiveSession(sender);
  const created = store.createSession(sender,cwd,title);
  try { store.setSessionThread(created.id,threadId); }
  catch (error) {
    store.deleteSession(created.id);
    if (old) store.activateSession(old.id);
    throw error;
  }
}
