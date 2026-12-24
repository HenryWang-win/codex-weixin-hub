import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, parse, relative, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { spawnSync } from 'node:child_process';
import QRCode from 'qrcode';
import { createQrLoginSession } from 'codex-weixin/dist/weixin/login.js';
import { listAccounts, saveScannedAccount } from 'codex-weixin/dist/weixin/accounts.js';
import { resolveStatePaths, accountStatePaths } from 'codex-weixin/dist/state/paths.js';
import { RuntimeStateStore } from 'codex-weixin/dist/state/runtime-state.js';
import { defaultConfig, loadConfig, saveConfig } from 'codex-weixin/dist/state/config.js';
import { readJsonFile, writeJsonFile } from 'codex-weixin/dist/state/json-store.js';
import { AccountManager } from 'codex-weixin/dist/server/account-manager.js';
import { acquireServiceProcessLock } from 'codex-weixin/dist/server/process-lock.js';
import { HybridCodexRunner } from 'codex-weixin/dist/codex/runner.js';
import { ownerKey, Notice } from './catalog.mjs';
import { install } from './hub.mjs';

const base = fileURLToPath(new URL('../node_modules/codex-weixin/dist/',import.meta.url));
const cli = fileURLToPath(new URL('../node_modules/@openai/codex/bin/codex.js',import.meta.url));
const home = process.env.CODEX_HOME || join(homedir(),'.codex');
const paths = resolveStatePaths(join(homedir(),'.codex-weixin-hub'));
const ownerFile = join(paths.root,'owner.json');
const command = process.argv[2];
const workspace = join(homedir(),'Codex-Weixin-Work');

function checkDir(directory) {
  if (!directory || !isAbsolute(directory) || !existsSync(directory) || !statSync(directory).isDirectory()) throw new Notice('请输入已存在的工作目录绝对路径。');
  const folder = realpathSync(directory);
  const contains = (root,target) => {
    const path = relative(root,target);
    return !isAbsolute(path) && !path.startsWith('..');
  };
  const privatePaths = [home,paths.root,join(homedir(),'.ssh'),join(homedir(),'.codex-weixin')];
  if (folder === parse(folder).root || privatePaths.some(path => contains(path,folder) || contains(folder,path))) throw new Notice('请选独立的项目子目录，不要授权整个磁盘、个人主目录或配置目录。');
  return folder;
}

function checkCli() {
  const result = spawnSync(process.execPath,[cli,'login','status'],{windowsHide:true,encoding:'utf8',timeout:20000});
  if (result.status !== 0) throw new Notice('请先执行 npm run login 登录 Codex，再重试。');
}

async function setup() {
  checkCli();
  const accounts = listAccounts(paths);
  const owner = readJsonFile(ownerFile,{});
  if (accounts.length > 1) throw new Notice('此版本只支持一位扫码用户。');
  const session = await createQrLoginSession();
  console.log('请用自己的微信扫码确认。不要截图或转发此二维码。');
  console.log(await QRCode.toString(session.qrContent,{type:'terminal',small:true}));
  while (Date.now() < Date.parse(session.expiresAt)) {
    await delay(1800);
    const update = await session.poll();
    if (update.status === 'expired') break;
    if (update.status !== 'confirmed') continue;
    const scanned = update.account;
    if (!scanned?.userId || !scanned.accountId || (accounts.length && accounts[0].userId !== scanned.userId)) throw new Notice('扫码身份不匹配，未授权。');
    const key = ownerKey(accounts[0]?.accountId || scanned.accountId,scanned.userId);
    if (owner.pinnedOwner && owner.pinnedOwner !== key) throw new Notice('当前用户并非原绑定本人。');
    mkdirSync(workspace,{recursive:true});
    const directory = checkDir(workspace);
    const account = saveScannedAccount(paths,scanned).account;
    const store = new RuntimeStateStore(accountStatePaths(paths,account.accountId));
    store.setPairedSenderIds([account.userId]);
    const sessionId = (store.getActiveSession(account.userId) || store.createSession(account.userId,directory,'微信主对话')).id;
    writeJsonFile(ownerFile,{pinnedOwner:key,homeSession:owner.homeSession || sessionId});
    if (!existsSync(paths.configPath)) saveConfig(paths,{...defaultConfig(directory),codexBackend:'app-server',codexBin:cli,codexExecSandbox:'read-only',allowMedia:false});
    console.log('绑定完成，正在启动。请直接在微信发送第一条消息。');
    return;
  }
  throw new Notice('二维码已过期，请再运行 npm run setup。');
}

async function main() {
  if (command === 'setup' || (command === 'start' && !existsSync(ownerFile))) await setup();
  if (command === 'doctor') {
    checkCli();
    console.log('Codex 登录正常。微信配置：' + (existsSync(ownerFile) ? '已保存（不代表在线）' : '尚未绑定'));
    console.log('本地索引：' + (existsSync(join(home,'state_5.sqlite')) ? '已找到' : '未找到，建议先在本机完成一次 Codex 对话'));
    return;
  }
  if (!existsSync(paths.configPath) || !existsSync(ownerFile)) throw new Notice('请先运行 npm run setup。');
  const config = loadConfig(paths);
  if (command === 'allow') {
    const directory = checkDir(process.argv[3]);
    config.allowedWorkspaces = [...new Set([...config.allowedWorkspaces,directory])];
    saveConfig(paths,config);
    console.log('已允许查询和选择该项目。重启后生效。');
    return;
  }
  if (!['start','setup'].includes(command)) throw new Notice('可用命令：setup / allow / doctor / start');
  checkCli();
  const accounts = listAccounts(paths);
  const account = accounts[0];
  if (accounts.length !== 1 || !account.userId || !account.enabled || config.allowedSenderIds.length) throw new Notice('异常授权设置，拒绝启动。');
  const store = new RuntimeStateStore(accountStatePaths(paths,account.accountId));
  const paired = store.listPairedSenderIds();
  if (paired.length !== 1 || paired[0] !== account.userId) throw new Notice('只允许扫码本人使用。');
  if (!['read-only','workspace-write'].includes(config.codexExecSandbox)) throw new Notice('仅支持只读或工作区写入模式。');
  config.allowedWorkspaces = config.allowedWorkspaces.map(checkDir);
  config.defaultCwd = checkDir(config.defaultCwd);
  if (!config.allowedWorkspaces.includes(config.defaultCwd)) throw new Notice('默认目录未授权。');
  config.codexBin = cli;
  config.codexBackend = 'app-server';
  saveConfig(paths,config);
  const owner = readJsonFile(ownerFile,{});
  await install({base,root:paths.root,accountId:account.accountId,senderId:account.userId,pinnedOwner:owner.pinnedOwner,homeSession:owner.homeSession,home,allowMedia:config.allowMedia === true});
  const manager = new AccountManager({paths,runnerFactory:() => new HybridCodexRunner({backend:'app-server',codexBin:cli,isolateMcp:false})});
  const stop = () => manager.stopAll();
  process.once('SIGINT',stop);
  process.once('SIGTERM',stop);
  await manager.startAll();
  console.log('已启动。微信直接发消息即可，发送“我的对话”查看列表。退出请按 Ctrl+C。');
  await manager.entries.get(account.accountId).task;
  if (manager.listAccounts()[0].status === 'error') throw new Notice('微信连接失败，请检查网络或重新绑定。');
}

for (const name of ['CODEX_THREAD_ID','CODEX_SESSION_ID','CHAT_CODEX_BIN']) delete process.env[name];
process.umask(0o077);
mkdirSync(paths.root,{recursive:true,mode:0o700});
let lock;
try {
  if (command !== 'doctor') lock = acquireServiceProcessLock(paths.root);
  await main();
} catch (error) {
  console.error(error instanceof Notice ? error.message : '启动或配置失败。请检查是否已启动、账号绑定、网络与依赖，或运行 npm run doctor。');
  process.exitCode = 1;
} finally { lock?.release(); }
