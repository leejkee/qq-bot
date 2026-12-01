import assert from 'node:assert/strict';
import {createPrivateKey, sign} from 'node:crypto';
import test from 'node:test';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';

const env={BOT_APPID:'app',BOT_SECRET:'fixture!',BOT_SANDBOX:'false',
  LLM_CHAT_URL:'https://model.example/chat',LLM_API_KEY:'fixture',LLM_MODEL:'model'};

test('the news command defaults to /sgn and can be overridden', () => {
  assert.equal(readConfig(env).newsCommand, '/sgn');
  assert.equal(readConfig({...env, NEWSBRIEF_COMMAND: '/新闻'}).newsCommand, '/新闻');
  assert.throws(() => readConfig({...env, NEWSBRIEF_COMMAND: 'news more'}), /NEWSBRIEF_COMMAND/);
});

test('signed group news commands send one plain text reply without calling the model', async t => {
  const sent=[], asked=[], logs=[];
  t.mock.method(console,'info',line=>logs.push(JSON.parse(line)));
  const config=readConfig(env);
  const bot=createGroupBot(config,async question=>{
    asked.push(question);
    return {ok:true,text:'正常问答'};
  });
  bot.self_id='self';
  bot.request.defaults.adapter=async request=>{
    const body=JSON.parse(request.data);
    sent.push([request.url,body]);
    return {data:{id:'reply-'+body.msg_id+'-'+body.msg_seq},status:200,headers:{},config:request};
  };
  const server=bot.receiver.handler.server;
  const listen=server.listen;
  t.mock.method(server,'listen',function(){return listen.call(this,0,'127.0.0.1');});
  await bot.receiver.start(bot.sessionManager);
  t.after(()=>bot.receiver.stop(bot.sessionManager));
  const key=createPrivateKey({format:'der',type:'pkcs8',key:Buffer.concat([
    Buffer.from('302e020100300506032b657004220420','hex'),Buffer.from(env.BOT_SECRET.repeat(4))
  ])});
  async function post(id,content,type='GROUP_MESSAGE_CREATE',valid=true) {
    const body=JSON.stringify({op:0,t:type,d:{id,group_openid:'group',author:{member_openid:'member'},content}});
    const signature=sign(null,Buffer.from('123'+(valid ? body : 'invalid')),key).toString('hex');
    const reply=await fetch('http://127.0.0.1:'+server.address().port+'/qq/callback',{
      method:'POST',body,headers:{'x-signature-timestamp':'123','x-signature-ed25519':signature}
    });
    await reply.text();
    assert.equal(reply.status,valid ? 200 : 401);
  }
  await post('bad','/sgn','GROUP_AT_MESSAGE_CREATE',false);
  await post('private','/sgn','C2C_MESSAGE_CREATE');
  await post('other-mention','<@!other> /sgn');
  await post('prefix','/sgn extra');
  assert.equal(sent.length, 0);
  await post('one','/sgn');
  await post('one','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await post('two','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent, [
    ['/v2/groups/group/messages', {msg_id: 'one', msg_seq: 1, msg_type: 0, content: 'no news'}],
    ['/v2/groups/group/messages', {msg_id: 'two', msg_seq: 1, msg_type: 0, content: 'no news'}]
  ]);
  assert.equal(asked.length, 0);
  assert.ok(!bot.groupMessages.snapshot('group').some(message => ['one', 'two'].includes(message.id) || message.isBot));
  assert.equal(logs.filter(log => log.stage === 'qq_news_replied').length, 2);

  await post('prompt','<@!self> 普通问答','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(asked,['普通问答']);
});
