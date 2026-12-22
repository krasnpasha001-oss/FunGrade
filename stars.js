'use strict';
const crypto=require('node:crypto');
const SHOP_TTL=24*60*60*1000;
const FC_PACKS=[10,25,50,100].map(value=>({id:'fc_pack_'+value,name:value+' FC',icon:'🪙',value,kind:'fc'}));
const FC_LIMIT_STARS=200;
const fcPack=id=>FC_PACKS.find(x=>x.id===id);
module.exports=function createStars({db,catalog,tx,log,fail,origin,config,callApi}){
 const cfg=config||{enabled:process.env.TELEGRAM_STARS_ENABLED==='1',token:process.env.TELEGRAM_BOT_TOKEN,secret:process.env.TELEGRAM_WEBHOOK_SECRET,username:process.env.TELEGRAM_BOT_USERNAME,notifyUsername:process.env.TELEGRAM_NOTIFY_USERNAME||'pashkoboss'};
 const configured=!!(cfg.enabled&&cfg.token&&/^[A-Za-z0-9_-]{32,256}$/.test(cfg.secret||'')&&cfg.username&&origin);
 let ready=false;
 db.exec(`CREATE TABLE IF NOT EXISTS collectible_orders(
 id TEXT PRIMARY KEY,user_id INTEGER NOT NULL REFERENCES users(id),item_id TEXT NOT NULL,item_name TEXT NOT NULL,icon TEXT NOT NULL,stars INTEGER NOT NULL CHECK(stars>0),status TEXT NOT NULL CHECK(status IN ('pending','approved','paid','refunding','refunded')),
 payer TEXT,query_id TEXT,charge_id TEXT UNIQUE,reason TEXT,admin_id INTEGER REFERENCES users(id),created_at INTEGER NOT NULL,updated_at INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS collectible_user ON collectible_orders(user_id,created_at);
 CREATE TABLE IF NOT EXISTS stars_notification_owner(singleton INTEGER PRIMARY KEY CHECK(singleton=1),chat_id TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS collectible_inventory_grants(order_id TEXT PRIMARY KEY REFERENCES collectible_orders(id),inventory_id INTEGER NOT NULL UNIQUE);
 CREATE TABLE IF NOT EXISTS collectible_payment_issues(charge_id TEXT PRIMARY KEY,payer TEXT,payload TEXT,stars INTEGER,created_at INTEGER NOT NULL);`);
 // A grant remains recorded even after sale or upgrade, so a restart cannot reissue it.
 if(!db.prepare('PRAGMA table_info(collectible_orders)').all().some(c=>c.name==='game_terms'))db.exec('ALTER TABLE collectible_orders ADD COLUMN game_terms INTEGER NOT NULL DEFAULT 0');
 function grantItem(r){
  if(db.prepare('SELECT 1 FROM collectible_inventory_grants WHERE order_id=?').get(r.id))return;
  const item=catalog.find(x=>x.id===(r.item_id==='kom_apple'?'golden_apple':r.item_id));
  if(!item){console.warn('Paid collectible requires manual catalog review');return;}
  const id=db.prepare('INSERT INTO inventory(user_id,item_id) VALUES(?,?)').run(r.user_id,item.id).lastInsertRowid;
  db.prepare('INSERT INTO collectible_inventory_grants VALUES(?,?)').run(r.id,id);
 }
 tx(()=>{
  for(const r of db.prepare("SELECT * FROM collectible_orders WHERE status='paid' AND item_id NOT LIKE 'fc_pack_%' AND NOT EXISTS(SELECT 1 FROM collectible_inventory_grants g WHERE g.order_id=collectible_orders.id)").all())grantItem(r);
 });
 const order=id=>db.prepare('SELECT * FROM collectible_orders WHERE id=?').get(id);
 const view=r=>({id:r.id,item_id:r.item_id,name:r.item_name,icon:r.icon,stars:r.stars,status:r.status,created_at:r.created_at,kind:fcPack(r.item_id)?'fc':'collectible'});
 const list=(uid,admin=false)=>db.prepare("SELECT * FROM collectible_orders WHERE user_id=? AND (status IN ('paid','refunding','refunded') OR (?=0 AND created_at>?)) ORDER BY created_at DESC LIMIT 200").all(uid,Number(admin),Date.now()-SHOP_TTL).map(view);
 const offers=()=>[...FC_PACKS,...catalog].map(x=>({id:x.id,name:x.name,icon:x.icon,stars:x.value*2,kind:x.kind||'collectible'}));
 const recentFC=(uid,payer=null)=>db.prepare("SELECT COALESCE(SUM(stars),0) n FROM collectible_orders WHERE status IN ('approved','paid','refunding','refunded') AND updated_at>? AND (user_id=? OR payer=?)").get(Date.now()-SHOP_TTL,uid,payer).n;
 async function api(method,args={}){
  if(callApi)return callApi(method,args);
  const resp=await fetch('https://api.telegram.org/bot'+cfg.token+'/'+method,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(args),signal:AbortSignal.timeout(8000)});
  const data=await resp.json();
  if(!resp.ok||!data.ok)throw Error('Telegram API request failed');
  return data.result;
 }
 async function configure(){
  if(!configured)return false;
  try{
   const bot=await api('getMe');
   if(bot.username?.toLowerCase()!==cfg.username.replace(/^@/,'').toLowerCase())throw Error('bot mismatch');
   const endpoint=origin+'/api/telegram/stars',info=await api('getWebhookInfo');
   if(info.url&&info.url!==endpoint)throw Error('other webhook configured');
   if(await api('setWebhook',{url:endpoint,secret_token:cfg.secret,allowed_updates:['pre_checkout_query','message']})!==true)throw Error('webhook failed');
   ready=true;console.log('Telegram Stars shop ready');return true;
  }catch{ready=false;console.warn('Telegram Stars shop unavailable; check token, bot and webhook configuration');return false}
 }
 const secure=(a,b)=>crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a||'')).digest(),crypto.createHash('sha256').update(String(b||'')).digest());
 const verify=header=>configured&&secure(header,cfg.secret);
 async function create(uid,itemId,accepted=false){
  if(!ready)throw fail(503,'Магазин звёзд пока недоступен.');
  const item=fcPack(itemId)||catalog.find(x=>x.id===itemId);if(!item)throw fail(400,'Предмет не найден.');
  if(accepted!==true)throw fail(400,'Подтверди, что тебе 18+ и FC и предметы не подлежат выводу.');
  if(recentFC(uid)+item.value*2>FC_LIMIT_STARS)throw fail(429,'Лимит покупок: 200 звёзд за 24 часа.');
  const id=crypto.randomBytes(20).toString('hex'),cost=item.value*2,now=Date.now();
  db.prepare("INSERT INTO collectible_orders(id,user_id,item_id,item_name,icon,stars,status,created_at,updated_at,game_terms) VALUES(?,?,?,?,?,?,'pending',?,?,1)").run(id,uid,item.id,item.name,item.icon,cost,now,now);
  let link;try{link=await api('createInvoiceLink',{title:Array.from(item.name).slice(0,32).join(''),description:item.kind==='fc'?'Виртуальные FC для симулятора 18+. Нельзя вывести, передать или обменять на деньги, Stars либо ресурсы других игр. Поддержка: @pashkoboss.':'Виртуальный предмет FunGrade 18+. Можно продать за FC или использовать в апгрейде. Без вывода и обмена на Stars. Поддержка: @pashkoboss.',payload:id,currency:'XTR',prices:[{label:item.kind==='fc'?'Игровые FC':'Коллекционный предмет',amount:cost}]})}catch{throw fail(503,'Telegram не создал счёт. Попробуй позже.')}
  if(typeof link!=='string'||!/^https:\/\/t\.me\/(?:\$|invoice\/)[A-Za-z0-9_+\-=]+$/.test(link))throw fail(503,'Некорректная ссылка Telegram.');
  return {order:view(order(id)),url:link};
 }
 function paymentIssue(p,payer){
  if(typeof p.telegram_payment_charge_id!=='string')return;
  db.prepare('INSERT OR IGNORE INTO collectible_payment_issues VALUES(?,?,?,?,?)').run(p.telegram_payment_charge_id,payer,String(p.invoice_payload||''),Number.isSafeInteger(p.total_amount)?p.total_amount:0,Date.now());
  console.warn('Telegram Stars unmatched receipt: review payment issues');
 }
 function applyRefund(r,adminId,reason){
  if(!r||r.status==='refunded')return;
  db.prepare("UPDATE collectible_orders SET status='refunded',updated_at=? WHERE id=?").run(Date.now(),r.id);
  const pack=fcPack(r.item_id);
  if(pack){const balance=db.prepare('SELECT coins FROM users WHERE id=?').get(r.user_id).coins;const removed=Math.min(balance,pack.value);db.prepare('UPDATE users SET coins=coins-? WHERE id=?').run(removed,r.user_id);log(r.user_id,'Коррекция FC при возврате','−'+removed+' FC');}
  if(!pack){
   const grant=db.prepare('SELECT inventory_id FROM collectible_inventory_grants WHERE order_id=?').get(r.id);
   if(grant){
    const removed=db.prepare('DELETE FROM inventory WHERE id=? AND user_id=?').run(grant.inventory_id,r.user_id).changes;
    if(!removed)log(r.user_id,'Возврат использованного предмета','Исходный предмет уже использован; другие награды не изымаются.');
   }
  }
  log(r.user_id,'Возврат Stars',r.item_name+' · '+r.stars+' ⭐');
  if(adminId)log(adminId,'Отзыв покупки',r.item_name+' · '+r.stars+' ⭐ · '+(reason||''));
 }
 async function update(u){
  const q=u.pre_checkout_query;
  if(q){
   const payer=String(q.from?.id??''),r=order(String(q.invoice_payload||''));
   let ok=false;
   if(r&&q.currency==='XTR'&&q.total_amount===r.stars&&/^\d+$/.test(payer)&&typeof q.id==='string'){
    if(r.status==='pending'&&Date.now()-r.created_at<SHOP_TTL&&(r.game_terms===1&&recentFC(r.user_id,payer)+r.stars<=FC_LIMIT_STARS)){
     ok=!!db.prepare("UPDATE collectible_orders SET status='approved',payer=?,query_id=?,updated_at=? WHERE id=? AND status='pending'").run(payer,q.id,Date.now(),r.id).changes;
    }else if(r.status==='approved'&&r.payer===payer&&r.query_id===q.id)ok=true;
   }
   await api('answerPreCheckoutQuery',ok?{pre_checkout_query_id:q.id,ok:true}:{pre_checkout_query_id:q.id,ok:false,error_message:'Счёт недоступен. Создай новый в FunGrade.'});return;
  }
  const msg=u.message;if(!msg)return;
  const p=msg.successful_payment;
  if(p){
   const payer=String(msg.from?.id??''),charge=p.telegram_payment_charge_id;
   const paid=tx(()=>{
    const duplicate=typeof charge==='string'&&db.prepare('SELECT id FROM collectible_orders WHERE charge_id=?').get(charge);if(duplicate)return;
    const r=order(String(p.invoice_payload||''));
    if(!r||r.status!=='approved'||r.payer!==payer||p.currency!=='XTR'||p.total_amount!==r.stars||typeof charge!=='string'||!charge){paymentIssue(p,payer);return;}
    db.prepare("UPDATE collectible_orders SET status='paid',charge_id=?,updated_at=? WHERE id=?").run(charge,Date.now(),r.id);
    const pack=fcPack(r.item_id);
    if(pack){db.prepare('UPDATE users SET coins=coins+? WHERE id=?').run(pack.value,r.user_id);log(r.user_id,'Пополнение Stars','+'+pack.value+' FC · '+r.stars+' ⭐');}
    else {grantItem(r);log(r.user_id,'Коллекция Stars',r.item_name+' · '+r.stars+' ⭐');}
    return r;
   });
   if(paid){
    const owner=db.prepare('SELECT chat_id FROM stars_notification_owner WHERE singleton=1').get();
    if(owner)try{await api('sendMessage',{chat_id:owner.chat_id,text:'✅ FunGrade: получена оплата\nПокупка: '+paid.item_name+'\nСумма: '+paid.stars+' ⭐'});}catch{console.warn('Stars owner notification failed; payment remains confirmed');}
   }
   return;
  }
  const refund=msg.refunded_payment;
  if(refund){
   tx(()=>{const r=db.prepare('SELECT * FROM collectible_orders WHERE charge_id=?').get(String(refund.telegram_payment_charge_id||''));
    if(r&&refund.currency==='XTR'&&refund.total_amount===r.stars)applyRefund(r,r.admin_id,r.reason);
   });return;
  }
  // Bind once from a Telegram-authenticated private chat. No buyer information is sent.
  if(typeof msg.text==='string'&&/^\/notify(?:@\w+)?(?:\s|$)/.test(msg.text)&&msg.chat?.type==='private'&&String(msg.chat.id)===String(msg.from?.id)){
   const username=String(msg.from?.username||'').toLowerCase();
   const expected=String(cfg.notifyUsername||'').replace(/^@/,'').toLowerCase();
   if(!expected||username!==expected)return;
   const chatId=String(msg.chat.id);
   db.prepare('INSERT OR IGNORE INTO stars_notification_owner(singleton,chat_id) VALUES(1,?)').run(chatId);
   const owner=db.prepare('SELECT chat_id FROM stars_notification_owner WHERE singleton=1').get();
   if(owner.chat_id===chatId)await api('sendMessage',{chat_id:chatId,text:'✅ Уведомления FunGrade о подтверждённых покупках включены.'});
   return;
  }
  if(typeof msg.text==='string'&&/^\/(?:start|terms|paysupport)(?:@\w+)?(?:\s|$)/.test(msg.text)&&msg.chat?.id){
   await api('sendMessage',{chat_id:msg.chat.id,text:'FunGrade: '+origin+'/#collectibles\n.'});
  }
 }
 async function revoke(uid,targetId,id,reason){
  if(!ready)throw fail(503,'Telegram недоступен.');
  if(typeof reason!=='string'||!reason.trim()||reason.length>200)throw fail(400,'Укажи причину возврата (1–200 символов).');
  const r=tx(()=>{const row=order(id);if(!row||row.user_id!==targetId||!['paid','refunding'].includes(row.status)||!row.charge_id)throw fail(409,'Покупка недоступна для возврата.');
   db.prepare("UPDATE collectible_orders SET status='refunding',reason=?,admin_id=?,updated_at=? WHERE id=?").run(reason,uid,Date.now(),id);return row});
  try{if(await api('refundStarPayment',{user_id:Number(r.payer),telegram_payment_charge_id:r.charge_id})!==true)throw Error('refund unconfirmed')}
  catch{throw fail(503,'Возврат не подтверждён Telegram. Предмет пока помечен как ожидающий возврата. Проверь статус перед повтором.')}
  tx(()=>applyRefund(order(id),uid,reason));return list(targetId,true);
 }
 return {configure,verify,update,create,revoke,list,offers,available:()=>ready};
};

