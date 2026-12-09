
import * as G from '../server/game.mjs';
const r=G.createRoom('JX4K',{seed:5});
['Leo','Maya','Grandma Rosa','Kai','Priya','Dad','Ben','Zoe'].forEach((n,i)=>G.addPlayer(r,{id:'p'+i,name:n,bot:i>2}));
const lobby=JSON.stringify(G.view(r,0),null,1);
G.start(r,0); r.botDelay=0; let t=1; const rnd=G.mulberry(9);
for(let k=0;k<6;k++){t+=3000;G.tick(r,t,rnd);}
const mid=JSON.stringify(G.view(r,t),null,1);
while(r.phase==='play'){t+=3000;G.tick(r,t,rnd);}
const end=JSON.stringify(G.view(r,t),null,1);
import fs from 'fs'; fs.writeFileSync('docs/sample_lobby.json',lobby);fs.writeFileSync('docs/sample_play.json',mid);fs.writeFileSync('docs/sample_end.json',end);
