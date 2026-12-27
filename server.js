const express=require('express');
const http=require('http');
const {Server}=require('socket.io');
const path=require('path');
const app=express(),server=http.createServer(app),io=new Server(server);
app.use(express.static(path.join(__dirname,'public')));app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
const state={teams:[],players:[],round:1,answer:'',revealed:false,guesses:[],musicName:''};
function pub(){io.emit('state', {teams:state.teams,players:state.players,round:state.round,revealed:state.revealed,answer:state.revealed?state.answer:'',guesses:state.guesses,musicName:state.musicName});}
io.on('connection',s=>{
 s.emit('state',{teams:state.teams,players:state.players,round:state.round,revealed:state.revealed,answer:state.revealed?state.answer:'',guesses:state.guesses,musicName:state.musicName});
 s.on('host:addTeam',name=>{name=String(name||'').trim().slice(0,40);if(name&&!state.teams.some(t=>t.name.toLowerCase()===name.toLowerCase()))state.teams.push({name,score:0});pub();});
 s.on('player:join',data=>{let name=String(data?.name||'').trim().slice(0,40),team=String(data?.team||'').trim();if(!name||!state.teams.some(t=>t.name===team))return s.emit('notice','Choisis un prénom et une équipe existante.');if(state.players.some(p=>p.name.toLowerCase()===name.toLowerCase()))return s.emit('notice','Ce prénom est déjà utilisé.');state.players.push({name,team});s.data.player={name,team};s.emit('notice','Bienvenue '+name+' !');pub();});

s.on('player:guess', guess => {
  console.log('REPONSE RECUE :', guess);
  console.log('JOUEUR :', s.data.player);

  if (!s.data.player) {
    return s.emit('notice', 'Rejoins une équipe avant de répondre.');
  }

  guess = String(guess || '').trim().slice(0, 120);
  if (!guess) return;

  state.guesses.push({
    name: s.data.player.name,
    team: s.data.player.team,
    guess,
    round: state.round
  });

  console.log('REPONSES ENREGISTREES :', state.guesses);

  s.emit('notice', 'Réponse envoyée à l’animateur !');
  pub();
});

 s.on('host:setAnswer',a=>{state.answer=String(a||'').trim().slice(0,120);state.revealed=false;pub();});
 s.on('host:reveal',()=>{state.revealed=true;pub();});
 s.on('host:hide',()=>{state.revealed=false;pub();});
 s.on('host:score',team=>{let t=state.teams.find(x=>x.name===team);if(t)t.score++;pub();});
 s.on('host:next',()=>{state.round++;state.answer='';state.revealed=false;state.guesses=[];pub();});
 s.on('host:music',name=>{state.musicName=String(name||'').slice(0,100);pub();});
});
const port=process.env.PORT||3000;
server.listen(port,'0.0.0.0',()=>console.log('AT PARTY en ligne sur port '+port));
