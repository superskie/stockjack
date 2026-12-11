
import WebSocket from 'ws';
const BASE=process.env.BASE||'http://localhost:8823', WS=BASE.replace(/^http/,'ws')+'/ws';
const open=q=>new Promise(r=>{const ws=new WebSocket(WS+'?'+q);const st={ws,msgs:[]};ws.on('message',d=>{const m=JSON.parse(d);st.msgs.push(m);if(m.t==='state')st.last=m.s;if(m.t==='hello')st.hello=m});ws.on('open',()=>r(st))});
const wait=ms=>new Promise(r=>setTimeout(r,ms)); const until=async(f,ms=20000)=>{const t=Date.now();while(Date.now()-t<ms){if(f())return;await wait(50)}throw new Error('timeout')};
const h=await open('role=phone&create=1&name=Mom'); await until(()=>h.hello&&h.last);
console.log('created',h.hello.code,'hostPid ok',h.last.hostPid===h.hello.pid);
const g=await open(`role=phone&code=${h.hello.code}&name=Leo`); await until(()=>g.hello);
g.ws.send(JSON.stringify({t:'start'})); await wait(200);
console.log('non-host start rejected:', h.last.phase==='lobby', 'host got a secret:', !!h.hello.key);
const tv=await open(`role=tv&code=${h.hello.code}`); await until(()=>tv.hello); tv.ws.send(JSON.stringify({t:'addBot'})); await wait(200);
console.log('TV on a phone-hosted room is a viewer:', tv.hello.host===false && h.last.players.length===2);
// reactions: only the four known ones reach the room (anything else used to be looked up by name on the TV), and a burst is paced
{const seen=new Set(),f=d=>{const m=JSON.parse(d);if(m.t==='state')for(const e of m.s.events)if(e.type==='emote')seen.add(e.id+':'+e.e)};h.ws.on('message',f);
 for(const e of ['toString','__proto__','<img src=x>',{a:1},'lol'])g.ws.send(JSON.stringify({t:'emote',e})); await wait(250);
 for(let i=0;i<20;i++)g.ws.send(JSON.stringify({t:'emote',e:'boo'})); await wait(250); h.ws.off('message',f);
 const got=[...seen].map(x=>x.split(':')[1]); console.log('emotes: unknown ones dropped, burst paced:', got.join()==='lol,boo');
 if(got.join()!=='lol,boo'){console.log('FAIL emotes',got);process.exit(1)}}
h.ws.send(JSON.stringify({t:'speed',ms:300})); h.ws.send(JSON.stringify({t:'fillBots',n:5})); await until(()=>h.last.players.length===5);
h.ws.send(JSON.stringify({t:'host',gifts:7,mode:'custom',amounts:[1,2,3,4,5,6,7]})); await until(()=>h.last.host.giftCount===7);
h.ws.send(JSON.stringify({t:'start'})); await until(()=>h.last.phase==='play'||h.last.host.chain?.status==='awaiting');
if(h.last.phase!=='play'){console.log('chain on: fund sheet step, host picks the demo pot');h.ws.send(JSON.stringify({t:'fundSponsor'}))} await until(()=>h.last.phase==='play'); console.log('phone host started 7 gifts, $'+h.last.host.total+' pot:', h.last.gifts.length===7&&h.last.host.total===28);
// humans unwrap; in the final swap (player 1) they swap for the priciest unlocked gift
const auto=ph=>{const f=()=>{const s=ph.last;if(s?.phase==='play'&&s.chooser===ph.hello.pid&&ph.b!==s.events.at(-1)?.id){ph.b=s.events.at(-1)?.id;
 if(s.finalSwap){ph.final=1;const t=s.gifts.filter(x=>x.open&&x.owner&&x.owner!==ph.hello.pid&&!x.locked).sort((a,b)=>b.value-a.value)[0];ph.ws.send(JSON.stringify(t?{t:'swap',gift:t.id}:{t:'keep'}))}
 else{const w=s.gifts.find(x=>!x.open);ph.ws.send(JSON.stringify({t:'unwrap',gift:w.id}))}}};ph.ws.on('message',f);f()};
auto(h);auto(g);
await until(()=>h.last.phase==='end',60000); const fe=h.last.events.find(e=>e.type==='final');
console.log('ended', fe?`final swap for ${h.last.players.find(p=>p.id===fe.pid).name}: ${h.last.events.filter(e=>e.type==='swap'||e.type==='keep').map(e=>e.type+(e.ticker?' '+e.myTicker+' for '+e.ticker:'')).join()}`:'(no final swap this time)', 'awards:', JSON.stringify(h.last.awards));
h.errs=[];h.ws.on('message',d=>{const x=JSON.parse(d);if(x.t==='error')h.errs.push(x.err)}); h.ws.send(JSON.stringify({t:'again'})); await until(()=>h.last.phase==='lobby'||h.errs.length); if(h.errs.length){console.log('again blocked while a funded pot has unclaimed gifts (F-01):', /claim/.test(h.errs[0]), h.errs[0]); process.exit(/claim/.test(h.errs[0])?0:1)} console.log('again ok, host kept:',h.last.hostPid===h.hello.pid, 'players',h.last.players.length, 'settings kept:', h.last.host.giftCount===7&&h.last.host.mode==='custom', 'leftover returned state reset:', !h.last.host.returned);
process.exit(0);
