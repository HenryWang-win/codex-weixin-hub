import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { AppServerCodexRunner } from 'codex-weixin/dist/codex/app-server-runner.js';
import { RuntimeStateStore } from 'codex-weixin/dist/state/runtime-state.js';
import { resolveStatePaths,accountStatePaths } from 'codex-weixin/dist/state/paths.js';
import { defaultConfig,isWorkspaceAllowed,saveConfig } from 'codex-weixin/dist/state/config.js';
import { install } from '../src/hub.mjs';
import { createDispatcher,release } from '../src/turns.mjs';
import { localInfo,ownerKey } from '../src/catalog.mjs';

function stub(request,response) {
  const body = [];
  request.on('data',chunk => body.push(chunk));
  request.on('end',() => {
    if (!request.url.endsWith('/responses')) return response.writeHead(404).end();
    const prompt = Buffer.concat(body).toString();
    const text = prompt.includes('WX-ALPHA') ? 'test-ok' : 'test-missing';
    const item = {type:'message',id:'msg_test',role:'assistant',status:'completed',content:[{type:'output_text',text,annotations:[]}]};
    const events = [
      {type:'response.created',response:{id:'resp_test',status:'in_progress',output:[]}},
      {type:'response.output_item.added',output_index:0,item:{...item,status:'in_progress',content:[]}},
      {type:'response.output_text.delta',item_id:item.id,output_index:0,content_index:0,delta:text},
      {type:'response.output_item.done',output_index:0,item},
      {type:'response.completed',response:{id:'resp_test',status:'completed',output:[item]}}
    ];
    response.writeHead(200,{'Content-Type':'text/event-stream','Connection':'close'});
    for (const event of events) response.write('event: '+event.type+'\ndata: '+JSON.stringify(event)+'\n\n');
    response.end();
  });
}

test('real CLI: exclusive writer, explicit fork, resume after release', {timeout:150000},async context => {
  const server = createServer(stub);
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  context.after(()=>server.close());
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(),'weixin-hub-test-')));
  const home = join(temp,'home');
  const cwd = join(temp,'project');
  mkdirSync(home);
  mkdirSync(cwd);
  writeFileSync(join(home,'config.toml'),[
    'model = "gpt-5.4"',
    'model_provider = "loopback"',
    'approval_policy = "never"',
    'sandbox_mode = "read-only"',
    '[model_providers.loopback]',
    'name = "loopback"',
    'base_url = "http://127.0.0.1:'+server.address().port+'/v1"',
    'wire_api = "responses"',
    'supports_websockets = false',
    'requires_openai_auth = false'
  ].join('\n'));
  const codexBin = process.env.TEST_CLIENT_CLI || fileURLToPath(new URL('../node_modules/@openai/codex/bin/codex.js',import.meta.url));
  const makeClient = () => new AppServerCodexRunner({codexHome:home,codexBin,requestTimeoutMs:30000});
  const dispatcher = createDispatcher({makeClient,home,options:()=>({allowed:path=>isWorkspaceAllowed(path,[cwd]),sandbox:'read-only'})});
  const writer = process.env.TEST_DESKTOP_CLI
    ? new AppServerCodexRunner({codexHome:home,codexBin:process.env.TEST_DESKTOP_CLI,requestTimeoutMs:30000})
    : makeClient();
  context.after(()=>release(writer));
  const first = await writer.run({cwd,prompt:'WX-ALPHA'});
  assert.equal(first.text,'test-ok');
  const threadId = first.threadId;
  const original = {cwd,threadId,prompt:'continue'};
  await delay(800);
  assert.equal(localInfo(home,[threadId]).get(threadId)?.status,'completed');
  await assert.rejects(dispatcher.run(original),/占用/);
  const branch = await dispatcher.fork(original);
  assert.notEqual(branch.threadId,threadId);
  await delay(700);
  const forked = await dispatcher.run({...original,threadId:branch.threadId});
  assert.equal(forked.text,'test-ok');
  assert.equal(forked.threadId,branch.threadId);
  await release(writer);
  await delay(700);
  const resumed = await dispatcher.run(original);
  assert.equal(resumed.threadId,threadId);
  assert.equal(resumed.text,'test-ok');
  await delay(700);
  const next = await dispatcher.run({cwd,prompt:'WX-ALPHA'});
  assert.equal(next.text,'test-ok');
  assert.notEqual(next.threadId,threadId);
  await context.test('first ordinary message binds a home, restart and routing preserve context',async()=>{
    process.env.CODEX_HOME = home;
    const root = join(temp,'bridge');
    const base = fileURLToPath(new URL('../node_modules/codex-weixin/dist/',import.meta.url));
    const paths = resolveStatePaths(root);
    const accountId = 'owner-account';
    const senderId = 'myself';
    const accountPaths = accountStatePaths(paths,accountId);
    const config = {...defaultConfig(cwd),codexBackend:'app-server',codexBin,codexExecSandbox:'read-only'};
    saveConfig(paths,config);
    const initial = new RuntimeStateStore(accountPaths);
    initial.setPairedSenderIds([senderId]);
    const old = initial.createSession(senderId,cwd,'Old');
    initial.setSessionThread(old.id,threadId);
    const { BridgeService,rowsFor } = await install({base,root,home,accountId,senderId,homeSession:old.id,separateHome:true,pinnedOwner:ownerKey(accountId,senderId)});
    const replies = [];
    const reader = makeClient();
    context.after(()=>release(reader));
    const create = () => new BridgeService({
      stateStore:new RuntimeStateStore(accountPaths),config,runner:{appServer:reader},
      weixin:{sendTyping:async()=>{},sendText:async msg=>replies.push(msg.text)}
    });
    let service = create();
    async function receive(text) {
      await service.handleMessage({senderId,text,attachments:[]});
      return replies.at(-1);
    }
    assert.equal(await receive('WX-ALPHA'),'test-ok');
    const getId = () => service.options.stateStore.getThread(senderId);
    const homeThread = getId();
    assert.ok(homeThread && homeThread !== threadId);
    service = create();
    assert.equal(getId(),homeThread);
    assert.equal(await receive('continue'),'test-ok');
    assert.equal(getId(),homeThread);
    const originalRow = (await rowsFor(service)).find(row=>row.id===threadId);
    assert.ok(originalRow);
    assert.match(await receive('关注 '+originalRow.code),/已关注/);
    assert.match(await receive('我的关注'),new RegExp(originalRow.code));
    assert.match(await receive('切换到 '+originalRow.code),/已切换/);
    assert.equal(getId(),threadId);
    await receive('返回主对话');
    assert.equal(getId(),homeThread);
    assert.match(await receive('/peek'),/test-ok/);
  });
});
