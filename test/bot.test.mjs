import test from 'node:test';
import assert from 'node:assert/strict';
import {createPrivateKey, sign, verify, createPublicKey} from 'node:crypto';
import {setImmediate as nextTurn} from 'node:timers/promises';
import {spawnSync} from 'node:child_process';
import {copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {delimiter, join, resolve} from 'node:path';
import {readConfig, readStartupConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';
import {GroupReplyQueue} from '../src/group-reply-queue.ts';
import {createCompletion} from '../src/llm.ts';
import {createGroupConversation} from '../src/conversation.ts';
import {downloadQuestionImage} from '../src/qq-images.ts';
import {formatSystemPrompt, markdownToText} from '../src/qq-reply-format.ts';
import {markdownBasicProbe, markdownProbe} from '../src/qq-markdown-probe.ts';

const env = {BOT_APPID: 'qq-app', BOT_SECRET: 'fixture!', BOT_SANDBOX: 'true',
  LLM_CHAT_URL: 'https://example.invalid/chat', LLM_API_KEY: 'fixture', LLM_MODEL: 'test-model'};
const config = readConfig(env);
const visionEnv = {...env, LLM_IMAGE_INPUT: 'true', LLM_MODEL: 'deepseek-flash',
  LLM_CHAT_URL: 'https://api.deepseek.com/chat/completions'};
const imagePng = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aWnUAAAAASUVORK5CYII=';
const qqImage = {content_type: 'image/png', url: 'multimedia.nt.qq.com.cn/download?fileid=fixture-image'};

test('probe reads project .env while release relies on the service environment', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qq-bot-probe-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const path = join(directory, '.env');
  const settings = {...env, LLM_SYSTEM_PROMPT_FILE: 'ignored-legacy-value', CONTEXT_MAX_MESSAGES: 'invalid'};
  writeFileSync(join(directory, 'init.config'), 'LLM_SYSTEM_PROMPT_FILE=missing-prompt\n');
  writeFileSync(path, Object.entries(settings).map(([key, value]) => key + '=' + value).join('\n'));
  const entry = join(process.cwd(), 'src/index.ts');
  const args = ['--import', import.meta.resolve('tsx'), entry];
  const run = (argv, variables) => spawnSync(process.execPath, argv, {
    cwd: directory, env: {PATH: process.env.PATH, ...variables}, encoding: 'utf8'
  });
  const probe = run(['--env-file=.env', ...args, '--console-probe'], {});
  assert.equal(probe.status, 78);
  assert.match(probe.stderr, /无法读取 LLM_SYSTEM_PROMPT_FILE/);
  const release = run(args, {NODE_ENV: 'production'});
  assert.equal(release.status, 78);
  assert.match(release.stderr, /缺少 BOT_APPID/);
});

test('config validation and restart with a changed model', () => {
  assert.equal(config.llm.timeoutMs, 60_000);
  assert.throws(() => readConfig({...env, LLM_REQUEST_TIMEOUT_SECONDS: '0'}), /LLM_REQUEST_TIMEOUT_SECONDS/);
  assert.equal(config.eventProbe, false);
  assert.throws(() => readConfig({...env, QQBOT_EVENT_PROBE: '1'}), /QQBOT_EVENT_PROBE/);
  const failed = spawnSync(process.execPath, ['--import','tsx','src/index.ts'], {env: {PATH: process.env.PATH, NODE_ENV: 'test'}, encoding: 'utf8'});
  assert.equal(failed.status, 78);
  assert.match(failed.stderr, /BOT_APPID/);
  assert.ok(readConfig({...env, NODE_ENV: 'production'}).configDir.endsWith('qq-bot'));
  assert.throws(() => readConfig({...env, NODE_ENV: 'production', QQBOT_CONFIG_DIR: './config'}), /QQBOT_CONFIG_DIR/);
  assert.throws(() => readConfig({...env,BOT_SANDBOX:'0'}), /BOT_SANDBOX/);
  assert.throws(() => readConfig({...env,LLM_CHAT_URL:'http://example.org'}), /LLM_CHAT_URL/);
  assert.equal(readConfig({...env,BOT_SANDBOX:'false',LLM_MODEL:'another'}).llm.model,'another');
  assert.equal(config.llm.imageInput, false);
  assert.throws(() => readConfig({...visionEnv, LLM_IMAGE_INPUT: 'yes'}), /LLM_IMAGE_INPUT/);
  assert.throws(() => readConfig({...env, LLM_IMAGE_INPUT: 'true'}), /DeepSeek/);
  assert.throws(() => readConfig({...visionEnv, LLM_MODEL: 'test-model'}), /deepseek-flash/);
  assert.equal(readConfig(visionEnv).llm.imageInput, true);
});

test('startup copies the example only when the local config is missing', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qq-bot-init-config-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const local = join(directory, 'init.config');
  const example = join(directory, 'init.config.example');
  const production = {...visionEnv, NODE_ENV: 'production'};
  assert.throws(() => readStartupConfig(production, directory), /init.config.example/);
  copyFileSync('init.config.example', example);
  const release = readStartupConfig(production, directory);
  assert.equal(release.configDir, resolve('/etc/qq-bot'));
  assert.deepEqual(readFileSync(local), readFileSync(example));

  const customized = 'CONTEXT_MAX_MESSAGES=7\n';
  writeFileSync(local, customized);
  writeFileSync(example, 'CONTEXT_MAX_MESSAGES=999\n');
  assert.equal(readStartupConfig(production, directory).window.messages, 7);
  assert.equal(readFileSync(local, 'utf8'), customized);
  rmSync(example);
  assert.equal(readStartupConfig(production, directory).window.messages, 7);
  writeFileSync(local, 'CONTEXT_MAX_MESSAGES=invalid\n');
  assert.throws(() => readStartupConfig(production, directory), /CONTEXT_MAX_MESSAGES/);
});

test('release preparation uses the unit working directory when invoked from a debug checkout', t => {
  const directory = mkdtempSync(join(tmpdir(), 'qq-bot-release-config-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const debugDir = join(directory, 'debug');
  const releaseDir = join(directory, 'release');
  const bin = join(directory, 'bin');
  for (const dir of [debugDir, releaseDir, bin]) mkdirSync(dir);
  const debugConfig = join(debugDir, 'init.config');
  const releaseConfig = join(releaseDir, 'init.config');
  writeFileSync(join(debugDir, 'init.config.example'), 'CONTEXT_MAX_MESSAGES=17\n');
  writeFileSync(join(releaseDir, 'init.config.example'), 'CONTEXT_MAX_MESSAGES=27\n');
  writeFileSync(join(bin, 'systemctl'),
    '#!/bin/sh\ntest "$*" = "show --property=WorkingDirectory --value qq-bot.service" || exit 1\nprintf "%s\\n" "$QQBOT_TEST_RELEASE_DIR"\n',
    {mode: 0o700});
  writeFileSync(join(bin, 'sudo'), '#!/bin/sh\ntest "$*" = "-n systemctl restart qq-bot"\n', {mode: 0o700});
  const restart = resolve('deploy/start.sh');
  const run = workDir => spawnSync('sh', [restart, 'restart'], {
    cwd: debugDir, env: {...process.env, PATH: bin + delimiter + process.env.PATH, QQBOT_TEST_RELEASE_DIR: workDir},
    encoding: 'utf8'
  });

  assert.equal(run('').status, 1);
  assert.equal(existsSync(debugConfig), false);
  const started = run(releaseDir);
  assert.equal(started.status, 0, started.stderr);
  assert.equal(existsSync(debugConfig), false);
  assert.equal(readStartupConfig({...env, NODE_ENV: 'production'}, releaseDir).window.messages, 27);

  const debug = readStartupConfig({...env, NODE_ENV: 'development'}, debugDir);
  assert.equal(debug.window.messages, 17);
  const custom = 'CONTEXT_MAX_MESSAGES=7\n';
  writeFileSync(releaseConfig, custom);
  assert.equal(run(releaseDir).status, 0);
  assert.equal(readFileSync(releaseConfig, 'utf8'), custom);
  assert.equal(readFileSync(debugConfig, 'utf8'), 'CONTEXT_MAX_MESSAGES=17\n');
});

test('a configured prompt file becomes a system message before the current question', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'qq-bot-prompt-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const prompt = '请直接回答问题。\n需要时注明来源。';
  const filename = 'system-prompt.txt';
  const path = join(directory, filename);
  const settings = {...env, QQBOT_CONFIG_DIR: directory, LLM_SYSTEM_PROMPT_FILE: filename, LLM_REQUEST_TIMEOUT_SECONDS: '120'};
  assert.throws(() => readConfig(settings), /无法读取 LLM_SYSTEM_PROMPT_FILE/);
  writeFileSync(path, '  \n', 'utf8');
  assert.throws(() => readConfig(settings), /文件为空/);
  writeFileSync(path, prompt + '\n', 'utf8');
  const {llm} = readConfig(settings);
  const timeout = t.mock.method(AbortSignal, 'timeout');
  assert.equal(readConfig({...settings, LLM_SYSTEM_PROMPT_FILE: path}).llm.systemPrompt, prompt);
  const complete = createCompletion(llm, async (_url, options) => {
    assert.deepEqual(JSON.parse(options.body).messages, [
      {role: 'system', content: prompt},
      {role: 'user', content: '你好'}
    ]);
    return Response.json({choices: [{message: {content: '你好！'}}]});
  });
  assert.deepEqual(await createGroupConversation(complete, llm.systemPrompt)('你好'), {ok: true, text: '你好！'});
  assert.deepEqual(timeout.mock.calls[0].arguments, [120_000]);
});

test('signed webhook, independent questions, slow responses, redelivery and send failures', async t => {
  const requests = [], sends = [], logs = [];
  const downloads = [];
  const snapshots = new Map();
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  const slow = Promise.withResolvers();
  const visionConfig = readConfig(visionEnv);
  const complete = createCompletion(visionConfig.llm, async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const question = body.messages[0].content;
    if (Array.isArray(question)) return Response.json({choices: [{message: {content: '图片回答'}}]});
    if (question === 'slow') await slow.promise;
    if (question === 'timeout') throw new DOMException('timeout', 'TimeoutError');
    if (question === 'error') return new Response(null, {status: 503});
    return Response.json({choices: [{message: {content: question === 'empty' ? '  ' : '<image> '+question}}]});
  });
  const answer = createGroupConversation(complete, undefined, url => downloadQuestionImage(url, async source => {
    downloads.push(source.href);
    if (source.searchParams.get('fileid') === 'expired') return new Response(null, {status: 403});
    return new Response(Buffer.from(imagePng, 'base64'));
  }));
  const bot = createGroupBot({...visionConfig, replyFormat: 'text', consoleProbe: true, imageInput: visionConfig.llm.imageInput}, (question, snapshot, images) => {
    snapshots.set(question, snapshot);
    return answer(question, snapshot, images);
  });
  bot.self_id = 'self';
  bot.request.defaults.adapter = async req => {
    sends.push({url:req.url, data: JSON.parse(req.data)});
    if (sends.at(-1).data.content.endsWith('sendfail')) {
      throw Object.assign(new Error('send failed'), {config: req, response: {
        data: JSON.stringify({code: 11292, message: 'permission denied (sensitive diagnostic text)'}),
        status: 403, headers: {'x-tps-trace-id': 'test-trace'}, config: req
      }});
    }
    const {msg_id: id, msg_seq: sequence} = sends.at(-1).data;
    let data = {id:`sent-${id}-${sequence}`};
    if (id === 'queued') data = {};
    if (id === 'softfail' && sequence === 2) data = {code: 304023};
    return {data, status:200, statusText:'OK', headers:{}, config:req};
  };
  const server = bot.receiver.handler.server;
  const listen = server.listen;
  t.mock.method(server, 'listen', function() { return listen.call(this, 0, '127.0.0.1'); });
  await bot.receiver.start(bot.sessionManager);
  t.after(() => bot.receiver.stop(bot.sessionManager));
  const key = createPrivateKey({format:'der', type:'pkcs8', key:Buffer.concat([
    Buffer.from('302e020100300506032b657004220420','hex'), Buffer.from(env.BOT_SECRET.repeat(4))])});
  const post = async (packet, valid = true) => {
    const body = JSON.stringify(packet);
    const signature = sign(null, Buffer.from('123'+(valid ? body : 'other')), key).toString('hex');
    return fetch('http://127.0.0.1:'+server.address().port+'/qq/callback', {method:'POST', body,
      headers:{'x-signature-timestamp':'123','x-signature-ed25519':signature},signal:AbortSignal.timeout(3000)});
  };
  const at = (id,content,extra={}) => ({op:0,t:'GROUP_AT_MESSAGE_CREATE',d:{id,group_openid:'A',
    author:{member_openid:'member'},content,...extra}});
  const challenge=await post({op:13,d:{plain_token:'check',event_ts:'123'}});
  const result=await challenge.json();
  assert.equal(result.plain_token,'check');
  assert.ok(verify(null,Buffer.from('123check'),createPublicKey(key),Buffer.from(result.signature,'hex')));
  assert.equal((await post(at('bad','bad'),false)).status,401);
  for(const packet of [
    {...at('normal','M0-001'),t:'GROUP_MESSAGE_CREATE'},
    {...at('other','<@!other> hi',{mentions:[{id:'other',is_you:false}]}),t:'GROUP_MESSAGE_CREATE'},
    {...at('unmarked','<@!self> ignored',{mentions:[{id:'self'}]}),t:'GROUP_MESSAGE_CREATE'},
    {...at('dm','dm'),t:'C2C_MESSAGE_CREATE'},at('self','self',{author:{id:'self'}}),
    at('blank','<@!self>  ',{attachments:[{content_type:'image/jpeg'}]})]) {
    assert.equal((await post(packet)).status,200);
  }
  assert.equal(requests.length,0);
  assert.equal(sends.length,0);
  const inbound = logs.filter(log => log.stage === 'qq_inbound_event');
  assert.deepEqual(inbound.map(log => log.event_type), [
    'GROUP_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE', 'GROUP_MESSAGE_CREATE',
    'C2C_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE', 'GROUP_AT_MESSAGE_CREATE'
  ]);
  assert.deepEqual(inbound.flatMap(log => log.test_message ?? []), ['M0-001']);
  assert.equal(inbound.at(-1).attachment_count, 1);
  assert.doesNotMatch(JSON.stringify(inbound), /<@!|member_openid|slow/);
  const observations = () => logs.filter(log => log.stage === 'qq_group_event_probe');
  const ordinary = observations().filter(log => log.event_type === 'GROUP_MESSAGE_CREATE');
  assert.deepEqual(ordinary.map(log => [log.has_mentions,log.mentions_self_by_id]), [
    [false,false], [true,false], [true,true]
  ]);
  assert.deepEqual(ordinary.map(log => log.mention_is_you), [[], [false], [null]]);
  assert.equal(observations().length,5);
  assert.equal(bot.groupMessages.snapshot('A').find(message => message.id === 'blank').content, '[图片]');
  await post({...at('same','slow'),t:'GROUP_MESSAGE_CREATE'});
  const first = {...at('same','<@group-scoped> slow',{
    mentions:[{id:'group-scoped',is_you:true}], message_reference:{content:'history',message_id:'normal'},
    message_scene:{ext:['msg_idx=100', 'ref_msg_idx=90', 'auth_token=secret-test']}, attachments:[{filename:'ignore'}]
  }),t:'GROUP_MESSAGE_CREATE'};
  assert.equal((await post(first)).status,200);
  await post(first);
  await post(at('same','<@!self> duplicate'));
  assert.equal(requests.length,1);
  assert.equal(sends.length,1);
  await post(at('same','second',{group_openid:'B',author:{member_openid:'another'}}));
  await post({...first,d:{...first.d,group_openid:'B'}});
  const events = observations().slice(-5);
  assert.match(events[0].message_tag, /^[a-f0-9]{24}$/);
  assert.equal(events[1].message_tag, events[0].message_tag);
  assert.equal(events[2].message_tag, events[0].message_tag);
  assert.notEqual(events[3].message_tag, events[0].message_tag);
  assert.equal(events[4].message_tag, events[3].message_tag);
  assert.deepEqual(events[0].mention_is_you, [true]);
  assert.equal(events[0].mentions_self_by_id, false);
  assert.ok(events[0].has_reference && events[0].has_attachments);
  assert.doesNotMatch(JSON.stringify(observations()), /机器人昵称|<@!|history|member_openid|slow/);
  await post(at('queued','queued'));
  await post({...at('later','later'),t:'GROUP_MESSAGE_CREATE'});
  assert.deepEqual(requests.map(request => request.messages[0].content), ['slow', 'second']);
  assert.equal(sends.length,3);
  const firstSnapshot = snapshots.get('slow');
  assert.ok(Object.isFrozen(firstSnapshot) && firstSnapshot.every(Object.isFrozen));
  assert.equal(firstSnapshot.filter(message => message.id === 'same').length, 1);
  const trigger = firstSnapshot.find(message => message.id === 'same');
  assert.equal(trigger.mentionsBot, true);
  assert.equal(trigger.replyTo, 'normal');
  assert.equal(trigger.messageIndex, '100');
  assert.equal(trigger.replyToIndex, '90');
  assert.ok(firstSnapshot.some(message => message.id === 'normal'));
  assert.ok(!firstSnapshot.some(message => message.id === 'queued'));
  assert.doesNotMatch(JSON.stringify(firstSnapshot), /secret-test|history/);
  assert.deepEqual(snapshots.get('second').map(message => message.groupId), ['B']);
  slow.resolve();
  await Promise.all(bot.pendingReplies);
  const queuedSnapshot = snapshots.get('queued');
  assert.ok(queuedSnapshot.some(message => message.id === 'queued'));
  assert.ok(!queuedSnapshot.some(message => message.id === 'later' || message.isBot));
  const feedback = sends.filter(s => s.data.msg_seq === 1);
  assert.deepEqual(feedback.map(s => s.data.content), [
    '正在烧脑中，请稍后...',
    '正在烧脑中，请稍后...',
    '正在烧脑中，请稍后...'
  ]);
  assert.deepEqual(sends.filter(s => s.data.msg_seq === 2).map(s=>[s.url,s.data.msg_id,s.data.content]),[
    ['/v2/groups/B/messages','same','<image> second'],['/v2/groups/A/messages','same','<image> slow'],
    ['/v2/groups/A/messages','queued','<image> queued']]);
  for(const q of ['timeout','empty','error','sendfail','softfail','next']) {
    await post(at(q,q)); await post(at(q,q));
  }
  await Promise.all(bot.pendingReplies);
  assert.equal(sends.length,18);
  assert.ok(sends.every(s => s.data.msg_type === 0));
  const {timestamp, ...apiError} = logs.find(log => log.stage === 'qq_reply_api_error');
  assert.ok(Number.isFinite(Date.parse(timestamp)));
  assert.deepEqual(apiError, {
    stage: 'qq_reply_api_error', http_status: 403, qq_code: 11292,
    trace_id: 'test-trace', hint: 'permission', sandbox: true
  });
  const requestId = logs.find(log => log.stage === 'group_at_received').request_id;
  const tracked = logs.filter(log => log.request_id === requestId);
  assert.deepEqual(tracked.map(log => log.stage), [
    'group_at_received', 'qq_reply_sending', 'qq_ack_sent', 'model_answered', 'qq_reply_sending', 'qq_reply_receipt_probe', 'qq_replied'
  ]);
  assert.equal(tracked.find(log => log.stage === 'qq_reply_receipt_probe').has_message_id, true);
  assert.deepEqual(tracked.filter(log => log.stage === 'qq_reply_sending').map(log => log.msg_seq), [1, 2]);
  assert.ok(tracked.filter(log => log.stage === 'qq_reply_sending').every(log => !log.has_mention_markup));
  assert.ok(sends.filter(s => s.data.msg_seq === 2).slice(3,6).every(s=>s.data.content==='暂时无法回答，请稍后重新 @ 我。'));
  assert.deepEqual(snapshots.get('next').filter(message => message.isBot).map(message => message.replyTo), ['same','queued']);
  assert.ok(logs.some(log => log.stage === 'qq_reply_failed' && log.qq_code === 304023));
  assert.equal(snapshots.get('next').find(message => message.replyTo === 'same').id, 'sent-same-2');
  assert.match(snapshots.get('next').find(message => message.replyTo === 'queued').id, /^local:/);
  const questions=['slow','second','queued','timeout','empty','error','sendfail','softfail','next'];
  assert.deepEqual(requests,questions.map(content=>({model:visionEnv.LLM_MODEL,stream:false,messages:[{role:'user',content}]})));

  const prompt = '这是什么？https://example.invalid/page';
  await post({...at('photo-only', '', {attachments: [qqImage]}), t: 'GROUP_MESSAGE_CREATE'});
  await post(at('photo-emoji', '<@!self> 😂', {attachments: [qqImage]}));
  assert.deepEqual(downloads, []);
  assert.equal(sends.length, 18);
  const mixed = {...at('photo-question', '<@!self> ' + prompt, {
    mentions: [{is_you: true}], attachments: [qqImage], msg_elements: [{attachments: [qqImage]}]
  }), t: 'GROUP_MESSAGE_CREATE'};
  assert.equal((await post(mixed)).status, 200);
  await post(mixed);
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(downloads, ['https://' + qqImage.url]);
  assert.deepEqual(requests.slice(questions.length), [{model: visionEnv.LLM_MODEL, stream: false, messages: [
    {role: 'user', content: [{type: 'text', text: prompt}, {type: 'image_url', image_url: {url: 'data:image/png;base64,' + imagePng}}]}
  ]}]);
  assert.equal(snapshots.get(prompt).find(message => message.id === 'photo-question').content, prompt + ' [图片]');

  await post(at('expired-photo', '识别图片', {attachments: [{...qqImage, url: qqImage.url.replace('fixture-image', 'expired')}]}));
  await post(at('after-photo', '普通文字'));
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(requests.slice(questions.length + 1).map(request => request.messages), [[{role: 'user', content: '普通文字'}]]);
  assert.match(sends.find(send => send.data.msg_id === 'expired-photo' && send.data.msg_seq === 2).data.content, /无法读取/);
  assert.doesNotMatch(JSON.stringify([...snapshots]), /fixture-image|data:image|multimedia\.nt\.qq\.com\.cn/);
  assert.doesNotMatch(JSON.stringify(logs), /fixture-image|data:image|multimedia\.nt\.qq\.com\.cn/);
});

test('current-question image download only accepts bounded image bytes from the QQ media endpoint', async () => {
  const request = async (url, options) => {
    assert.equal(url.origin, 'https://multimedia.nt.qq.com.cn');
    assert.equal(options.redirect, 'error');
    assert.ok(options.signal instanceof AbortSignal);
    return new Response(Buffer.from(imagePng, 'base64'));
  };
  assert.equal(await downloadQuestionImage(qqImage.url, request), 'data:image/png;base64,' + imagePng);
  let untrustedRequests = 0;
  for (const url of ['https://example.invalid/download', 'http://' + qqImage.url,
    'https://multimedia.nt.qq.com.cn.example.invalid/download', 'https://multimedia.nt.qq.com.cn/other']) {
    assert.equal(await downloadQuestionImage(url, async () => { untrustedRequests++; return new Response(); }), undefined);
  }
  assert.equal(untrustedRequests, 0);
  assert.equal(await downloadQuestionImage(qqImage.url, async () => new Response('not an image')), undefined);
  const tooLarge = 4 * 1024 * 1024 + 1;
  assert.equal(await downloadQuestionImage(qqImage.url, async () => new Response(new Uint8Array(tooLarge))), undefined);
});

test('reply queue limits active groups, per-group jobs and total outstanding jobs', async () => {
  const queue = new GroupReplyQueue();
  const firstGroup = Promise.withResolvers();
  const otherGroups = Promise.withResolvers();
  const started = [];
  const jobs = ['A','B','C','D','E'].map(groupId => queue.enqueue(groupId, async () => {
    started.push(groupId);
    await (groupId === 'A' ? firstGroup.promise : otherGroups.promise);
  }));
  for (let index = 0; index < 3; index++) {
    jobs.push(queue.enqueue('A', async () => { started.push('A' + index); }));
  }
  assert.equal(queue.enqueue('A', async () => {}), undefined);
  for (let index = 0; index < 24; index++) {
    jobs.push(queue.enqueue('later-' + index, async () => {}));
  }
  assert.ok(jobs.every(Boolean));
  assert.equal(queue.enqueue('overflow', async () => {}), undefined);
  await nextTurn();
  assert.deepEqual(started, ['A','B','C','D']);
  firstGroup.resolve();
  await nextTurn();
  assert.deepEqual(started, ['A','B','C','D','E']);
  otherGroups.resolve();
  await Promise.all(jobs);
  assert.deepEqual(started.slice(-3), ['A0','A1','A2']);
});

test('DeepSeek deep search is opt-in and the provider runs it in a single request', async t => {
  assert.throws(() => readConfig({...env, LLM_WEB_SEARCH: 'yes'}), /LLM_WEB_SEARCH/);
  assert.throws(() => readConfig({...env, LLM_WEB_SEARCH: 'true'}), /DeepSeek/);
  assert.equal(readConfig(env).llm.webSearch, false);
  const settings = readConfig({...env, LLM_WEB_SEARCH: 'true', LLM_MODEL: 'deepseek-flash',
    LLM_CHAT_URL: 'https://api.deepseek.com/chat/completions'}).llm;
  const logs = [];
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  let requests = 0;
  const complete = createCompletion(settings, async (url, options) => {
    requests++;
    assert.equal(url, settings.url);
    assert.deepEqual(JSON.parse(options.body), {
      model: 'deepseek-flash', stream: false, messages: [{role: 'user', content: '最近更新了什么？'}],
      tools: [{type: 'deepseek_web_search'}], thinking: {type: 'enabled'}
    });
    return Response.json({choices: [{message: {content: '更新摘要', server_tool_calls: [
      {calls: [{type: 'deepseek_web_search', status: 'completed'}]}
    ]}}]});
  });
  assert.equal(await complete([{role: 'user', content: '最近更新了什么？'}]), '更新摘要');
  assert.equal(requests, 1);
  assert.deepEqual(logs, [{stage: 'llm_web_search_completed'}]);
});

test('DeepSeek enables link reading only for requests with a link in the current question', async () => {
  const settings = {
    ...config.llm, model: 'deepseek-flash', url: 'https://api.deepseek.com/chat/completions', webSearch: true
  };
  const bodies = [];
  const request = async (_url, options) => {
    bodies.push(JSON.parse(options.body));
    return Response.json({choices: [{message: {content: '回答'}}]});
  };
  const complete = createCompletion(settings, request);
  const link = {role: 'user', content: '请总结这个网页：HTTPS://example.com/article。'};
  const question = {role: 'user', content: 'HTTP 和 HTTPS 有什么区别？'};
  await complete([link]);
  await complete([link, {role: 'assistant', content: '网页摘要'}, question]);
  await createCompletion({...settings, webSearch: false}, request)([link]);
  await createCompletion({...settings, url: config.llm.url, webSearch: false}, request)([link]);

  const search = {type: 'deepseek_web_search'};
  const readUrl = {type: 'deepseek_read_url'};
  assert.deepEqual(bodies.map(({tools, thinking}) => [tools, thinking?.type]), [
    [[search, readUrl], 'disabled'],
    [[search], 'enabled'],
    [[readUrl], 'disabled'],
    [undefined, undefined]
  ]);
  assert.deepEqual(bodies[0].messages, [link]);
});

test('Markdown configuration appends the formatting instruction to an existing system prompt', () => {
  assert.equal(config.replyFormat, 'markdown');
  assert.equal(readConfig({...env, QQBOT_REPLY_FORMAT: 'text'}).replyFormat, 'text');
  assert.throws(() => readConfig({...env, QQBOT_REPLY_FORMAT: 'other'}), /QQBOT_REPLY_FORMAT/);
  assert.match(formatSystemPrompt('原有提示。', 'markdown'), /^原有提示。\n\n你的回答将在 QQ/);
  assert.equal(formatSystemPrompt('原有提示。', 'text'), '原有提示。');
  assert.equal(formatSystemPrompt(undefined, 'text'), undefined);
});

test('plain text conversion preserves technical content and removes common display markers', () => {
  const formula = String.raw`\[\frac{di_L}{dt}=\frac{V_L}{L}\]`;
  const source = [
    '## 结论', '', '- **加粗**、*斜体*、~~旧值~~', '- [示例](https://example.com/page)',
    '---', '`x * y`、a*b + c*d、x_1 + x_2', formula, '```js', '  const a = "**literal**";', '```'
  ].join('\n');
  assert.equal(markdownToText(source), [
    '结论', '', '• 加粗、斜体、〔划除：旧值〕', '• 示例 (https://example.com/page)',
    '────────', 'x * y、a*b + c*d、x_1 + x_2', formula, '  const a = "**literal**";'
  ].join('\n'));
});

test('native Markdown replies and controlled fallbacks keep the passive reply identity and original answer', async t => {
  const sent = [], asked = [], logs = [];
  const original = '## 答案\n\n**结论** ' + String.raw`\(F=ma\)`;
  const plain = '答案\n\n结论 ' + String.raw`\(F=ma\)`;
  t.mock.method(console, 'info', line => logs.push(JSON.parse(line)));
  const bot = createGroupBot({...config, consoleProbe: true}, async question => {
    asked.push(question);
    return {ok: true, text: original};
  });
  const rejections = {
    fallback: [400, 50056], invalid: [400, 50055], mixed: [400, 50057],
    moderation: [400, 304080], limit: [429, 304049], unknown: [400, 12345], upstream: [503, 50055],
    pending: [400, 304024], 'fallback-fails': [403, 50056], 'probe-denied': [403, 50056]
  };
  bot.request.defaults.adapter = async req => {
    const body = JSON.parse(req.data);
    sent.push(body);
    const {msg_id, msg_type, msg_seq} = body;
    if (msg_seq === 2 && msg_id === 'timeout') throw new Error('timeout after send');
    const refusal = msg_type === 2 ? rejections[msg_id] : msg_seq === 2 && msg_id === 'fallback-fails' ? [400, 12345] : undefined;
    if (refusal) {
      throw Object.assign(new Error('rejected'), {config: req, response: {
        status: refusal[0], data: JSON.stringify({code: refusal[1]}), headers: {}, config: req
      }});
    }
    return {data: {id: 'receipt-' + msg_id + '-' + msg_seq}, status: 200, headers: {}, config: req};
  };
  function dispatch(id, content) {
    return bot.dispatchEvent('GROUP_AT_MESSAGE_CREATE', {op: 0, d: {
      id, group_openid: 'group', author: {member_openid: 'member'}, content
    }});
  }
  const regularIds = ['success', ...Object.keys(rejections).filter(id => id !== 'probe-denied'), 'timeout'];
  for (const id of regularIds) {
    dispatch(id, 'question-' + id);
    dispatch(id, 'question-' + id);
    await Promise.all(bot.pendingReplies);
  }
  for (const [id, question] of [['probe-basic', 'QQMD-0'], ['probe-rich', 'QQMD-1'],
    ['probe-text', 'QQMD-2'], ['probe-denied', 'QQMD-1']]) {
    dispatch(id, question);
    await Promise.all(bot.pendingReplies);
  }
  const byId = id => sent.filter(body => body.msg_id === id);
  assert.deepEqual(byId('success'), [
    {msg_id: 'success', msg_seq: 1, msg_type: 0, content: '正在烧脑中，请稍后...'},
    {msg_id: 'success', msg_seq: 2, msg_type: 2, markdown: {content: original}}
  ]);
  for (const id of ['fallback', 'invalid', 'mixed', 'fallback-fails']) {
    assert.deepEqual(byId(id).slice(1), [
      {msg_id: id, msg_seq: 2, msg_type: 2, markdown: {content: original}},
      {msg_id: id, msg_seq: 2, msg_type: 0, content: plain}
    ]);
  }
  for (const id of ['moderation', 'limit', 'unknown', 'upstream', 'pending', 'timeout']) {
    assert.equal(byId(id).length, 2);
  }
  assert.deepEqual(byId('probe-basic'), [
    {msg_id: 'probe-basic', msg_seq: 1, msg_type: 2, markdown: {content: markdownBasicProbe}}
  ]);
  assert.equal(byId('probe-rich')[0].markdown.content, markdownProbe);
  assert.equal(byId('probe-text')[0].content, markdownProbe);
  assert.equal(byId('probe-denied').length, 1);
  assert.deepEqual(asked, regularIds.map(id => 'question-' + id));
  assert.deepEqual(bot.groupMessages.snapshot('group').filter(message => message.isBot)
    .map(message => [message.replyTo, message.content]),
  ['success', 'fallback', 'invalid', 'mixed'].map(id => [id, original]));
  assert.equal(logs.filter(log => log.stage === 'qq_markdown_fallback').length, 4);
  assert.equal(logs.filter(log => log.stage === 'qq_markdown_probe_failed').at(-1).qq_code, 50056);
});
