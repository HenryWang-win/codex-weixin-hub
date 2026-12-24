import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AppServerCodexRunner } from 'codex-weixin/dist/codex/app-server-runner.js';
import { RuntimeStateStore } from 'codex-weixin/dist/state/runtime-state.js';
import { resolveStatePaths,accountStatePaths } from 'codex-weixin/dist/state/paths.js';
import { defaultConfig,saveConfig } from 'codex-weixin/dist/state/config.js';
import { ownerKey, pick, checkTarget } from '../src/catalog.mjs';
import { install } from '../src/hub.mjs';
import { createDispatcher } from '../src/turns.mjs';

const root = mkdtempSync(join(tmpdir(),'weixin-routing-'));
const cwd = join(root,'workspace');
mkdirSync(cwd);
const paths = resolveStatePaths(root);
const accountId = 'account';
const senderId = 'owner';
const config = {...defaultConfig(cwd),codexExecSandbox:'read-only',codexBackend:'app-server'};
saveConfig(paths,config);
const store = new RuntimeStateStore(accountStatePaths(paths,accountId));
store.setPairedSenderIds([senderId]);
const homeSession = store.createSession(senderId,cwd,'Home').id;
store.setSessionThread(homeSession,'home');
const entries = [
  ['home','WeChat bridge rule: ...','completed'],
  ['target','识别政府人工智能采购合同','completed'],
  ['busy','其他项目','inProgress'],
  ['archive','归档项目','completed'],
  ['outside','不应显示','completed'],
  ['branch','分支','completed']
];
const state = new DatabaseSync(join(root,'state_5.sqlite'));
const history = new DatabaseSync(join(root,'thread_history_1.sqlite'));
state.exec('CREATE TABLE threads(id TEXT, cwd TEXT, archived INTEGER, history_mode TEXT, rollout_path TEXT, updated_at INTEGER, title TEXT, first_user_message TEXT, sandbox_policy TEXT, source TEXT)');
history.exec('CREATE TABLE thread_turns(thread_id TEXT,turn_id TEXT,rollout_ordinal INTEGER,status TEXT,started_at INTEGER);CREATE TABLE thread_items(thread_id TEXT,turn_id TEXT,rollout_ordinal INTEGER,item_type TEXT,item_json TEXT)');
for (const [id,title,status] of entries) {
  state.prepare('INSERT INTO threads VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,id==='outside'?root:cwd,Number(id==='archive'),'paginated','',1000,title,title,'{"type":"disabled"}','vscode');
  history.prepare('INSERT INTO thread_turns VALUES(?,?,?,?,?)').run(id,'first',1,status,1000);
}
history.prepare('INSERT INTO thread_items VALUES(?,?,?,?,?)').run('target','first',1,'userMessage',JSON.stringify({type:'userMessage',content:[{type:'text',text:'查看这个项目'}]}));
state.close();
history.close();

const base = fileURLToPath(new URL('../node_modules/codex-weixin/dist/',import.meta.url));
const setup = {root,base,accountId,senderId,home:root,homeSession,pinnedOwner:ownerKey(accountId,senderId),allowMedia:false};
const sent = [];
const requests = [];
const fake = {
  ensureConnected:async()=>{},
  request:async (method,params) => {
    if (method === 'thread/list') return {data:entries.filter(([id])=>(id==='archive')===params.archived).map(([id])=>({id,source:'vscode'}))};
    requests.push([method, params]);
    if (method==='thread/fork') return {thread:{id:'branch'}};
    if (method==='thread/resume') return {thread:{id:params.threadId}};
    if (method==='turn/start') return {turn:{id:'turn'}};
    throw Error('unexpected method');
  }
};
Object.assign(AppServerCodexRunner.prototype,fake,{
  waitForTurn:async threadId=>({threadId,text:'OK'})
});
const { BridgeService,rowsFor } = await install(setup);
const bridge = new BridgeService({stateStore:store,config,runner:{appServer:fake},weixin:{sendText:async message=>sent.push(message.text),sendTyping:async()=>{}}});
async function send(text,sender=senderId) {
  await bridge.handleMessage({senderId:sender,text,attachments:[]});
  return sent.at(-1);
}
const rows = await rowsFor(bridge);
const code = id => rows.find(row=>row.id===id).code;

test('unpaired sender and changed identity fail closed',async()=>{
  const count = sent.length;
  await send('/all','stranger');
  assert.equal(sent.length,count);
  await assert.rejects(install({...setup,senderId:'other'}),/owner changed/);
});

test('catalog is scoped, deduplicated and supports multiword search',async()=>{
  assert.equal(rows.length,5);
  assert.equal(rows.some(row=>row.id==='outside'),false);
  assert.match(await send('/find 政府 AI 采购'),new RegExp(code('target')));
  assert.equal(pick(rows,code('target').toLowerCase()).id,'target');
  assert.throws(()=>pick(rows,'0000000'),/编号/);
});

test('peek and rejected writes cannot change the active session',async()=>{
  assert.match(await send('/peek '+code('target')),/查看这个项目/);
  assert.match(await send('/use '+code('archive')),/归档/);
  assert.match(await send('/ask '+code('busy')+' hello'),/执行中/);
  assert.equal(store.getThread(senderId),'home');
  assert.equal(requests.length,0);
});

test('single dispatch preserves selection, never starts another thread, stays read-only',async()=>{
  assert.equal(await send('/ask '+code('target')+' continue'),'OK');
  assert.equal(store.getThread(senderId),'home');
  assert.deepEqual(requests.map(([method])=>method),['thread/resume','turn/start']);
  assert.equal(requests[0][1].sandbox,'read-only');
  assert.ok(requests.every(([,params])=>params.threadId==='target'));
});

test('branch is explicit, creates no turn, returns home, and supports switching',async()=>{
  await send('/prompt start');
  assert.match(await send('/fork'),/正在合并/);
  await send('/cancelbuf');
  const before = requests.length;
  assert.match(await send('/fork'),/新分支/);
  assert.equal(store.getThread(senderId),'branch');
  assert.deepEqual(requests.slice(before).map(([method])=>method),['thread/fork']);
  await send('/home');
  assert.equal(store.getThread(senderId),'home');
  await send('/use '+code('target'));
  assert.equal(store.getThread(senderId),'target');
  assert.equal(await send('普通续聊'),'OK');
  assert.equal(requests.at(-1)[1].threadId,'target');
  await send('/home');
});

test('unknown status, unapproved and moved directories are blocked',()=>{
  assert.throws(()=>checkTarget({id:'a',cwd},()=>true),/空闲/);
  assert.throws(()=>checkTarget({id:'a',status:'completed',cwd},()=>false),/范围/);
  assert.throws(()=>checkTarget({id:'a',status:'completed',cwd},()=>true,root),/变化/);
});

test('no replay after transport failure; stage-specific messages hide private errors',async()=>{
  for (const [phase,expected] of [['thread/resume',/占用/],['turn/start',/未确认/],['result',/已提交/]]) {
    let starts = 0;
    const runner = new AppServerCodexRunner();
    runner.request = async (method,params) => {
      if (method==='turn/start') starts++;
      if (method===phase) throw Error('secret active writer');
      return fake.request(method,params);
    };
    runner.waitForTurn = async()=>{throw Error('secret')};
    const dispatcher = createDispatcher({makeClient:()=>runner,home:root,options:()=>({sandbox:'read-only',allowed:()=>true})});
    await assert.rejects(dispatcher.run({threadId:'home',cwd,prompt:'hello'}),error=>expected.test(error.message)&&!error.message.includes('secret'));
    assert.equal(starts,phase==='thread/resume'?0:1);
  }
});

test('same-target concurrent dispatch is refused',async()=>{
  let finish;
  const runner = new AppServerCodexRunner();
  runner.ensureConnected = ()=>new Promise(resolve=>{finish=resolve});
  const dispatcher = createDispatcher({makeClient:()=>runner,home:root,options:()=>({sandbox:'read-only',allowed:()=>true})});
  const pending = dispatcher.fork({threadId:'home',cwd});
  await assert.rejects(dispatcher.run({threadId:'home',cwd}),/未重复/);
  finish();
  assert.equal((await pending).threadId,'branch');
});
