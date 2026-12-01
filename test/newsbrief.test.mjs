import assert from 'node:assert/strict';
import {createPrivateKey, sign} from 'node:crypto';
import {createServer} from 'node:http';
import test from 'node:test';
import {readConfig} from '../src/config.ts';
import {createGroupBot} from '../src/groups.ts';
import {latestNews, newsMessages} from '../src/newsbrief.ts';

const topic='a'.repeat(64);
const env={BOT_APPID:'app',BOT_SECRET:'fixture!',BOT_SANDBOX:'false',
  LLM_CHAT_URL:'https://model.example/chat',LLM_API_KEY:'fixture',LLM_MODEL:'model'};
const issue={topic_id:topic,issue_no:3,generated_on:'2026-12-01',body_md:'- **Game**：五折'};

test('news configuration is opt-in and HTTP outcomes are kept distinct', async () => {
  assert.equal(readConfig(env).news,undefined);
  assert.equal(readConfig({...env,NEWSBRIEF_TOPIC_ID:topic}).news.command,'/sgn');
  assert.equal(readConfig({...env,NEWSBRIEF_TOPIC_ID:topic,NEWSBRIEF_COMMAND:'news'}).news.command,'/news');
  const config=readConfig({...env,NEWSBRIEF_TOPIC_ID:topic,NEWSBRIEF_COMMAND:'新闻'}).news;
  assert.deepEqual(config,{baseUrl:'http://127.0.0.1:8080/',topicId:topic,command:'/新闻'});
  for (const [key,value] of [['NEWSBRIEF_TOPIC_ID','../other'],['NEWSBRIEF_BASE_URL','file:///etc/'],
    ['NEWSBRIEF_COMMAND','news more']]) {
    assert.throws(()=>readConfig({...env,NEWSBRIEF_TOPIC_ID:topic,[key]:value}),new RegExp(key));
  }
  const reply=async (response)=>latestNews(config,async (url,options)=>{
    assert.equal(url,`http://127.0.0.1:8080/v1/topics/${topic}/issues/latest`);
    assert.equal(options.redirect,'error');
    return response;
  });
  assert.equal((await reply(Response.json({error:'no_issue'},{status:404}))).kind,'empty');
  assert.equal((await reply(Response.json({error:'topic_not_found'},{status:404}))).kind,'missing_topic');
  assert.equal((await reply(Response.json({...issue,topic_id:'wrong'}))).kind,'unavailable');
  assert.equal((await reply(new Response(null,{status:503}))).status,503);
  assert.equal((await latestNews(config,async()=>{throw new DOMException('timeout','TimeoutError');})).kind,'unavailable');
  const parts=newsMessages({kind:'issue',issueNo:3,generatedOn:issue.generated_on,body:'🎮'.repeat(8000)});
  assert.equal(parts.length,4);
  assert.ok(parts.every(part=>Array.from(part).length<=1600 && !part.includes('\uFFFD')));
  assert.match(parts.at(-1),/余下内容/);
});

test('signed group news commands read the published brief and use the original QQ message for replies', async t => {
  const requests=[], sent=[], asked=[], logs=[];
  let response=issue, status=200;
  t.mock.method(console,'info',line=>logs.push(JSON.parse(line)));
  const reader=createServer((request,res)=>{
    requests.push([request.method,request.url]);
    res.writeHead(status,{'content-type':'application/json'}).end(JSON.stringify(response));
  });
  await new Promise((resolve,reject)=>{
    reader.once('error',reject);
    reader.listen(0,'127.0.0.1',resolve);
  });
  t.after(()=>new Promise(resolve=>reader.close(resolve)));
  const NEWSBRIEF_BASE_URL='http://127.0.0.1:'+reader.address().port;
  const config=readConfig({...env,NEWSBRIEF_TOPIC_ID:topic,NEWSBRIEF_BASE_URL});
  const bot=createGroupBot(config,async question=>{
    asked.push(question);
    return {ok:true,text:'正常问答'};
  });
  bot.self_id='self';
  bot.request.defaults.adapter=async request=>{
    const body=JSON.parse(request.data);
    sent.push([request.url,body]);
    if (body.msg_id==='long' && body.msg_type===2) {
      throw Object.assign(new Error('format rejected'),{config:request,response:{
        status:400,data:JSON.stringify({code:50056}),headers:{},config:request
      }});
    }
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
  assert.equal(requests.length,0);
  await post('one','/sgn');
  await post('one','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(sent[0],['/v2/groups/group/messages',{
    msg_id:'one',msg_seq:1,msg_type:2,markdown:{content:'## 新闻简报 · 第 3 期（2026-12-01）\n\n'+issue.body_md}
  }]);
  assert.equal(requests.length,1);
  assert.equal(sent.length,1);
  assert.equal(asked.length,0);
  assert.ok(!bot.groupMessages.snapshot('group').some(message=>message.id==='one' || message.isBot));

  response={...issue,body_md:('- **Game**：五折\n').repeat(260)};
  await post('long','<@!self> /sgn','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  const long=sent.filter(([,body])=>body.msg_id==='long').map(([,body])=>body);
  assert.equal(long[0].msg_type,2);
  assert.equal(long[1].msg_seq,1);
  assert.ok(long.slice(1).every(body=>body.msg_type===0));
  assert.ok(long.length>=3 && long.length<=5);
  assert.ok(long[1].content.includes('Game') && !long[1].content.includes('**'));

  response={error:'no_issue'};
  status=404;
  await post('empty','/sgn');
  await Promise.all(bot.pendingReplies);
  assert.equal(sent.at(-1)[1].content,'这个主题还没有发布简报。');
  response={error:'internal_error'};
  status=503;
  await post('offline','/sgn');
  await Promise.all(bot.pendingReplies);
  assert.equal(sent.at(-1)[1].content,'暂时无法读取新闻，请稍后再试。');
  assert.equal(asked.length,0);
  assert.deepEqual(requests,Array(4).fill(['GET',`/v1/topics/${topic}/issues/latest`]));
  assert.ok(logs.some(log=>log.stage==='qq_news_replied' && log.issue_no===3));

  await post('prompt','<@!self> 普通问答','GROUP_AT_MESSAGE_CREATE');
  await Promise.all(bot.pendingReplies);
  assert.deepEqual(asked,['普通问答']);
  assert.equal(requests.length,4);
});
