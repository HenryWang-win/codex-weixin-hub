import { checkTarget, inheritedTurn, localInfo, Notice } from './catalog.mjs';
import { setTimeout as delay } from 'node:timers/promises';

export async function release(client) {
  const child = client?.child;
  if (child?.stdin?.writable && child.exitCode === null) {
    await new Promise(resolve => {
      const timer = setTimeout(resolve,1500);
      child.once('exit',()=>{ clearTimeout(timer); resolve(); });
      child.stdin.end();
    });
  }
  client?.close();
  child?.stdout?.destroy();
  child?.stderr?.destroy();
  child?.stdin?.destroy();
}

function explain(error, phase, code) {
  if (error instanceof Notice) return error;
  const detail = String(error?.message ?? '');
  const busy = /active writer|already being written|another writer|thread.*locked by/i.test(detail);
  const auth = /unauthorized|authentication|login required|sign in|401\b/i.test(detail);
  const model = /model.*(?:not supported|not found|unavailable)|modelProviderMismatch|provider mismatch/i.test(detail);
  const timeout = /timed out|timeout/i.test(detail);
  const reason = busy ? 'writer' : auth ? 'login' : model ? 'model' : timeout ? 'timeout' : 'other';
  const errno = Number.isInteger(error?.errcode) ? ' sqlite='+error.errcode : '';
  console.error(`[chats] stage=${phase} reason=${reason}${errno}`);
  const suffix = code ? ' ' + code : '';
  if (phase === 'submit' || phase === 'waiting') {
    const state = phase === 'waiting' ? '任务已提交，但没有取得最终结果。' : '提交时连接异常，未确认是否送达。';
    const hint = auth ? '请检查本机 Codex 登录。' : model ? '请检查 /model。' : '';
    return new Notice(`${state}${hint}先用 /peek${suffix} 核对，勿重复发送。`);
  }
  if (phase === 'fork') return new Notice('未确认分支是否创建。原选择未切换，请先 /all 核对。');
  if (busy) return new Notice(`这条对话正由电脑版或其他进程占用，本次要求未发送。可先关闭占用它的客户端，或发 /fork${suffix} 保留上下文另开分支，再发要求。/new 则从空白开始。`);
  if (auth) return new Notice('本次未发送，请先在电脑上重新登录 Codex。');
  if (model) return new Notice('模型或服务商不匹配，本次未发送。请在电脑检查配置或用 /model 选择可用模型。');
  if (phase === 'inspect') return new Notice('本机对话索引不可用，本次未发送。请检查 Codex 版本和数据目录。');
  return new Notice(`本次未发送：${timeout ? '连接超时' : '无法连接或恢复 Codex 对话'}。请检查电脑上的 Codex 登录和版本，或使用 /new。`);
}

function policyFor(target, configured) {
  if (configured === 'read-only') return 'read-only';
  if (!target || ['disabled', 'danger-full-access'].includes(target.policy)) return configured;
  return 'read-only';
}

function checkThread(thread, id) {
  if (!thread?.id || (id && id !== thread.id)) throw new Notice('目标编号不匹配，未发送。');
  if (thread.canAcceptDirectInput === false || thread.status?.type === 'active' || thread.turns?.at(-1)?.status === 'inProgress') {
    throw new Notice('原对话仍在执行或不允许直接输入，未发送。稍后用 /peek 核对。');
  }
}

export function createDispatcher({makeClient, home, options, inspect = id => localInfo(home,[id]).get(id)}) {
  const active = new Map();
  async function dispatch(input, fork = false) {
    const id = input.threadId;
    const key = id || 'new';
    if (active.has(key)) throw new Notice('此对话已有微信任务，未重复提交。');
    const state = {phase:'inspect'};
    active.set(key,state);
    let client;
    try {
      const {allowed, sandbox} = options();
      let inherited;
      const verify = () => {
        const target = id ? inspect(id) : {cwd:input.cwd, status:'empty'};
        if (target && !target.status && target.history_mode === 'paginated') target.status = inherited;
        checkTarget(target,allowed,input.cwd);
        return target;
      };
      let initial;
      for (let attempt=0; id && attempt<4; attempt++) {
        try {
          initial = inspect(id);
          if (initial?.status || initial?.archived) break;
        } catch (error) {
          if (attempt===3 || ![5,6,10,14].includes(error?.errcode)) throw error;
        }
        if (attempt<3) await delay(100*(attempt+1));
      }
      if (initial && !initial.status && !initial.archived && initial.history_mode === 'paginated' && allowed(initial.cwd)) {
        client = makeClient();
        await client.ensureConnected();
        const {thread} = await client.request('thread/read',{threadId:id,includeTurns:false},20000);
        checkThread(thread,id);
        if (thread.forkedFromId) inherited = (await inheritedTurn(client,id))?.status;
      }
      const target = verify();
      const mode = policyFor(id && target,sandbox);
      state.phase = 'connect';
      client ??= makeClient();
      state.client = client;
      await client.ensureConnected();
      if (fork) {
        if (!id) throw new Notice('空白对话不能创建分支。');
        verify();
        state.phase = 'fork';
        const result = await client.request('thread/fork',{threadId:id,cwd:input.cwd,sandbox:mode,approvalPolicy:'never'},60000);
        if (!result.thread?.id || result.thread.id === id) throw new Notice('未返回有效分支，未切换对话。');
        return {threadId:result.thread.id};
      }
      const request = client.request.bind(client);
      let destination = id;
      client.request = async (method,params,timeout) => {
        if (method === 'thread/resume' || method === 'thread/start') {
          if ((id && method !== 'thread/resume') || params.threadId !== id) throw new Notice('目标编号变化，已阻止改发。');
          state.phase = 'resume';
          verify();
          const result = await request(method,{...params,sandbox:mode},timeout);
          checkThread(result.thread,id);
          destination = result.thread.id;
          if (!id) input.onCreated?.(destination);
          return result;
        }
        if (method !== 'turn/start') return request(method,params,timeout);
        if (!destination || params.threadId !== destination || state.phase !== 'resume') throw new Notice('已阻止重复或错发。');
        verify();
        state.phase = 'submit';
        const response = await request(method,params,timeout);
        state.phase = 'waiting';
        return response;
      };
      return await client.run(input);
    } catch (error) {
      throw explain(error,state.phase,input.code);
    } finally {
      try { await release(client); }
      finally { active.delete(key); }
    }
  }
  return {
    run: input => dispatch(input),
    fork: input => dispatch(input,true),
    stop: id => active.get(id || 'new')?.client?.stop(id)
  };
}
