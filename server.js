// Save this as server.js, then run:  npm init -y && npm i express socket.io && node server.js
// Open http://localhost:3000 in multiple browser tabs or share your IP:3000 on LAN.

const express = require('express');
const http = require('http');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

// --- Simple in-memory game state ---
const rooms = new Map(); // code -> { players: Map(socketId->{name,score,guessed}), hostId, drawerId, word, roundEndsAt, strokes:[], started, round, chat:[] }
const WORDS = `apple,banana,car,dog,elephant,flower,guitar,house,ice cream,jacket,kite,lion,mountain,nose,octopus,pizza,queen,robot,star,tree,umbrella,violin,whale,xylophone,yacht,zebra,burger,train,phone,keyboard,mouse,bed,chair,table,beach,rocket,castle,dragon,cloud,rainbow,shoe,football,basketball,camera,book,ring,watch,leaf,bridge,cat,fish,bird,shark,mermaid,crown,fire,water,earth,wind,moon,sun,planet`.split(',');

const ROUND_MS = 90 * 1000; // 90s per round
const LOBBY_SIZE_MIN = 2;

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let c = '';
  for (let i = 0; i < 4; i++) c += alphabet[Math.floor(Math.random() * alphabet.length)];
  if (rooms.has(c)) return makeCode();
  return c;
}

function getRoom(code) { return rooms.get(code.toUpperCase()); }

function visibleWord(word, reveal = []) {
  return word.split('').map((ch, i) => /[a-z]/i.test(ch) ? (reveal.includes(i) ? ch : '_') : ch).join(' ');
}

app.get('/', (req, res) => {
  res.setHeader('Content-Type', 'text/html');
  res.end(indexHtml);
});

io.on('connection', (socket) => {
  let currentRoom = null;

  socket.on('createRoom', ({ name }, cb) => {
    const code = makeCode();
    const room = { players: new Map(), hostId: socket.id, drawerId: null, word: null, roundEndsAt: null, strokes: [], started: false, round: 0, chat: [] };
    rooms.set(code, room);
    room.players.set(socket.id, { name: sanitize(name), score: 0, guessed: false });
    currentRoom = code;
    socket.join(code);
    cb({ ok: true, code });
    io.to(code).emit('state', serializeRoom(code));
  });

  socket.on('joinRoom', ({ code, name }, cb) => {
    const room = getRoom(code);
    if (!room) return cb({ ok: false, error: 'Room not found.' });
    if (room.started && room.players.size >= 12) return cb({ ok: false, error: 'Room full.' });
    room.players.set(socket.id, { name: sanitize(name), score: 0, guessed: false });
    currentRoom = code.toUpperCase();
    socket.join(currentRoom);
    cb({ ok: true, code: currentRoom });
    io.to(currentRoom).emit('state', serializeRoom(currentRoom));
  });

  socket.on('startGame', () => {
    const room = getRoom(currentRoom);
    if (!room || socket.id !== room.hostId) return;
    if (room.players.size < LOBBY_SIZE_MIN) {
      io.to(socket.id).emit('toast', `Need at least ${LOBBY_SIZE_MIN} players.`);
      return;
    }
    room.started = true;
    startRound(currentRoom);
  });

  socket.on('draw', (stroke) => {
    const room = getRoom(currentRoom);
    if (!room || socket.id !== room.drawerId) return;
    room.strokes.push(stroke);
    socket.to(currentRoom).emit('draw', stroke);
  });

  socket.on('clearCanvas', () => {
    const room = getRoom(currentRoom);
    if (!room || socket.id !== room.drawerId) return;
    room.strokes = [];
    io.to(currentRoom).emit('clearCanvas');
  });

  socket.on('guess', (msg) => {
    const room = getRoom(currentRoom);
    if (!room || !room.word) return;
    const player = room.players.get(socket.id);
    if (!player || player.guessed || socket.id === room.drawerId) return;
    const text = sanitize(msg).slice(0, 64);
    const correct = text.trim().toLowerCase() === room.word.toLowerCase();
    if (correct) {
      player.guessed = true;
      // simple scoring: faster = more points
      const secsLeft = Math.max(0, Math.ceil((room.roundEndsAt - Date.now()) / 1000));
      const points = 50 + Math.min(100, secsLeft);
      player.score += points;
      const drawer = room.players.get(room.drawerId);
      if (drawer) drawer.score += 25; // reward drawer
      io.to(currentRoom).emit('toast', `${player.name} guessed it! (+${points})`);
      io.to(currentRoom).emit('state', serializeRoom(currentRoom));

      // if all guessers done, end round early
      const remaining = [...room.players].filter(([id, p]) => id !== room.drawerId && !p.guessed);
      if (remaining.length === 0) endRound(currentRoom);
    } else {
      io.to(currentRoom).emit('chat', { from: room.players.get(socket.id)?.name || '???', text });
    }
  });

  socket.on('requestState', () => {
    if (currentRoom && rooms.has(currentRoom)) socket.emit('state', serializeRoom(currentRoom));
  });

  socket.on('disconnect', () => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room) return;
    room.players.delete(socket.id);

    // host reassignment
    if (room.hostId === socket.id) {
      room.hostId = [...room.players.keys()][0] || null;
    }
    // if drawer left, end round
    if (room.drawerId === socket.id) {
      endRound(currentRoom, true);
    }
    // delete empty rooms
    if (room.players.size === 0) {
      rooms.delete(currentRoom);
    } else {
      io.to(currentRoom).emit('state', serializeRoom(currentRoom));
    }
  });

  // --- round ticker per socket (lightweight) ---
  const tick = setInterval(() => {
    if (!currentRoom) return;
    const room = rooms.get(currentRoom);
    if (!room || !room.roundEndsAt) return;
    const ms = room.roundEndsAt - Date.now();
    if (ms <= 0) endRound(currentRoom);
  }, 500);

  socket.on('disconnect', () => clearInterval(tick));
});

function startRound(code) {
  const room = rooms.get(code);
  if (!room) return;
  // pick next drawer (round-robin)
  const ids = [...room.players.keys()];
  if (ids.length < 2) return;
  const prevIndex = Math.max(0, ids.indexOf(room.drawerId));
  const nextIndex = (prevIndex + 1) % ids.length;
  room.drawerId = ids[nextIndex];
  room.word = WORDS[Math.floor(Math.random() * WORDS.length)];
  room.roundEndsAt = Date.now() + ROUND_MS;
  room.strokes = [];
  room.round += 1;
  // reset guessed flags
  room.players.forEach(p => p.guessed = false);

  io.to(code).emit('clearCanvas');
  io.to(code).emit('roundStarted', { drawerId: room.drawerId, endsAt: room.roundEndsAt, blanks: visibleWord(room.word) });
  io.to(code).emit('state', serializeRoom(code));

  // tell drawer the secret word privately
  io.to(room.drawerId).emit('secret', room.word);
}

function endRound(code, force = false) {
  const room = rooms.get(code);
  if (!room) return;
  if (!room.roundEndsAt && !force) return;
  const word = room.word;
  room.word = null;
  room.roundEndsAt = null;
  io.to(code).emit('roundEnded', { word });
  io.to(code).emit('state', serializeRoom(code));

  // small delay then next round if enough players
  setTimeout(() => {
    const r = rooms.get(code);
    if (!r) return;
    if (r.players.size >= LOBBY_SIZE_MIN) startRound(code);
  }, 3000);
}

function serializeRoom(code) {
  const room = rooms.get(code);
  if (!room) return null;
  return {
    code,
    started: room.started,
    round: room.round,
    drawerId: room.drawerId,
    roundEndsAt: room.roundEndsAt,
    players: [...room.players].map(([id, p]) => ({ id, name: p.name, score: p.score, guessed: p.guessed })),
    strokesCount: room.strokes.length,
  };
}

function sanitize(s) {
  return String(s || '').replace(/<|>|&/g, '').trim().slice(0, 20) || 'Player';
}

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => console.log(`Scribblish server on http://localhost:${PORT}`));

// --- Minimal client ---
const indexHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Scribblish 🖍️</title>
<style>
  :root { --bg:#0f1222; --card:#171a2e; --muted:#9aa3b2; --text:#e8ecf3; --accent:#7c9cff; }
  *{box-sizing:border-box} body{margin:0;font-family:system-ui,Segoe UI,Roboto,Helvetica,Arial;background:linear-gradient(180deg,#0c0f1d,#0f1222 40%);} 
  .wrap{max-width:1100px;margin:0 auto;padding:16px;}
  header{display:flex;align-items:center;gap:12px;color:var(--text);}
  header h1{font-size:20px;margin:0}
  .card{background:var(--card);border-radius:18px;box-shadow:0 10px 30px rgba(0,0,0,.4);padding:12px;border:1px solid rgba(255,255,255,.06)}
  .grid{display:grid;grid-template-columns:320px 1fr;gap:12px}
  .row{display:flex;gap:8px;align-items:center}
  input,button{padding:10px 12px;border-radius:12px;border:1px solid rgba(255,255,255,.08);background:#111429;color:var(--text)}
  button{background:var(--accent);border:none;color:#0b0f1a;font-weight:700;cursor:pointer}
  button.alt{background:#1a1f3d;color:var(--text);border:1px solid #2a2f55}
  #toast{position:fixed;top:12px;right:12px;background:#10142a;color:var(--text);padding:10px 14px;border-radius:12px;border:1px solid #28305b;opacity:.95}
  #lobby .row{margin-bottom:8px}
  #canvas{background:#0d1126;border-radius:16px;width:100%;height:520px;touch-action:none;cursor:crosshair}
  #word{font:700 18px/1.2 system-ui;color:#b8c7ff}
  #timer{font-weight:700}
  #chat{height:150px;overflow:auto;background:#0b0f1f;border-radius:12px;padding:8px;border:1px solid #20264a;color:var(--muted)}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;background:#121737;border:1px solid #2b3567;color:#b7c4ff;font-size:12px}
  .player{display:flex;justify-content:space-between;border:1px solid #21264a;border-radius:12px;padding:8px;color:var(--text)}
  .drawer{outline:2px dashed #4a69ff}
  small{color:var(--muted)}
</style>
</head>
<body>
  <div id="toast" style="display:none;"></div>
  <div class="wrap">
    <header>
      <h1>🎨 Scribblish</h1>
      <div class="pill" id="roomcode">Room: —</div>
      <div class="pill">Round: <span id="round">0</span></div>
      <div class="pill">⏱️ <span id="timer">—</span></div>
    </header>
    <div class="grid" style="margin-top:12px;">
      <aside class="card" id="lobby">
        <div class="row"><input id="name" placeholder="Your name" maxlength="20" /> <button id="create">Create</button></div>
        <div class="row"><input id="code" placeholder="Room code" maxlength="6" /> <button class="alt" id="join">Join</button></div>
        <div class="row"><button id="start">Start game</button></div>
        <hr style="border-color:#22294d;border-style:solid;border-width:1px 0;opacity:.4;margin:12px 0"/>
        <div id="players"></div>
      </aside>
      <main class="card">
        <div class="row" style="justify-content:space-between;margin-bottom:8px">
          <div id="word">Word: —</div>
          <div class="row" style="gap:6px">
            <button class="alt" id="clear">Clear</button>
            <input id="size" type="range" min="2" max="24" value="8" title="Brush size" />
          </div>
        </div>
        <canvas id="canvas"></canvas>
        <div class="row" style="margin-top:8px">
          <div class="card" style="flex:1">
            <div id="chat"></div>
            <div class="row" style="margin-top:6px"><input id="guess" placeholder="Type your guess..." /> <button id="send">Send</button></div>
          </div>
        </div>
      </main>
    </div>
    <small>Tip: The drawer sees the secret word. Guessers see blanks. First correct guesses score more points.</small>
  </div>
<script src="/socket.io/socket.io.js"></script>
<script>
  const socket = io();
  const el = id => document.getElementById(id);
  const state = { me:null, room:null, drawerId:null, endsAt:null, isDrawer:false, drawing:false, last:null, size:8 };

  // UI refs
  const cnv = el('canvas'); const ctx = cnv.getContext('2d');
  const DPR = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  function resizeCanvas(){ const r = cnv.getBoundingClientRect(); cnv.width = r.width*DPR; cnv.height = r.height*DPR; ctx.scale(DPR,DPR); redrawBg(); }
  function redrawBg(){ ctx.fillStyle = '#0d1126'; ctx.fillRect(0,0,cnv.width,cnv.height); }
  window.addEventListener('resize', resizeCanvas);
  setTimeout(resizeCanvas, 0);

  function toast(msg){ const t=el('toast'); t.textContent=msg; t.style.display='block'; setTimeout(()=>t.style.display='none',2000); }

  // Lobby actions
  el('create').onclick = () => {
    socket.emit('createRoom', { name: el('name').value || 'Player' }, (res)=>{ if(!res.ok) return toast(res.error); toast('Room created'); socket.emit('requestState'); });
  }
  el('join').onclick = () => {
    socket.emit('joinRoom', { code: el('code').value, name: el('name').value || 'Player' }, (res)=>{ if(!res.ok) return toast(res.error); toast('Joined '+res.code); socket.emit('requestState'); });
  }
  el('start').onclick = ()=> socket.emit('startGame');
  el('clear').onclick = ()=> socket.emit('clearCanvas');
  el('size').oninput = (e)=> state.size = +e.target.value;

  // Chat/guess
  function sendGuess(){ const v = el('guess').value; if(!v) return; socket.emit('guess', v); el('guess').value=''; }
  el('send').onclick = sendGuess; el('guess').addEventListener('keydown', e=>{ if(e.key==='Enter') sendGuess(); });

  // Drawing helpers
  function drawStroke(s){ ctx.lineCap='round'; ctx.lineJoin='round'; ctx.lineWidth=s.size; ctx.strokeStyle=s.color||'#dfe6ff'; ctx.beginPath(); ctx.moveTo(s.points[0].x, s.points[0].y); for(let i=1;i<s.points.length;i++){ ctx.lineTo(s.points[i].x, s.points[i].y);} ctx.stroke(); }

  function pointerPos(ev){ const r = cnv.getBoundingClientRect(); const x=(ev.touches?ev.touches[0].clientX:ev.clientX)-r.left; const y=(ev.touches?ev.touches[0].clientY:ev.clientY)-r.top; return {x,y}; }

  function startDraw(ev){ if(!state.isDrawer) return; state.drawing=true; state.last=pointerPos(ev); }
  function moveDraw(ev){ if(!state.drawing||!state.isDrawer) return; const p=pointerPos(ev); const stroke={ size: state.size, points:[state.last,p] }; state.last=p; drawStroke(stroke); socket.emit('draw', stroke); }
  function endDraw(){ state.drawing=false; }

  cnv.addEventListener('mousedown', startDraw); cnv.addEventListener('mousemove', moveDraw); window.addEventListener('mouseup', endDraw);
  cnv.addEventListener('touchstart', startDraw, {passive:true}); cnv.addEventListener('touchmove', moveDraw, {passive:true}); window.addEventListener('touchend', endDraw);

  // Socket events
  socket.on('toast', toast);
  socket.on('chat', (m)=>{ const div=document.createElement('div'); div.textContent = m.from+': '+m.text; el('chat').appendChild(div); el('chat').scrollTop=1e9; });
  socket.on('draw', drawStroke);
  socket.on('clearCanvas', ()=>{ redrawBg(); });

  socket.on('state', (s)=>{
    if(!s) return;
    state.room = s.code; state.drawerId = s.drawerId; state.isDrawer = socket.id === s.drawerId; state.endsAt = s.roundEndsAt; el('roomcode').textContent = 'Room: '+(s.code||'—'); el('round').textContent = s.round || 0; renderPlayers(s.players);
    // word UI
    el('word').textContent = state.isDrawer && window._secret ? 'Word: '+window._secret : (window._blanks ? 'Word: '+window._blanks : 'Word: —');
  });

  socket.on('secret', (word)=>{ window._secret = word; el('word').textContent = 'Word: '+word; });
  socket.on('roundStarted', ({drawerId, endsAt, blanks})=>{ window._blanks=blanks; window._secret = state.isDrawer ? window._secret : null; el('word').textContent = state.isDrawer && window._secret ? 'Word: '+window._secret : 'Word: '+blanks; redrawBg(); });
  socket.on('roundEnded', ({word})=>{ toast('Round over! The word was: '+word); window._blanks=null; window._secret=null; el('word').textContent = 'Word: '+word; });

  function renderPlayers(players){ const box=el('players'); box.innerHTML=''; players.forEach(p=>{ const d=document.createElement('div'); d.className='player'+(p.id===state.drawerId?' drawer':''); d.innerHTML = `<div>${p.name} ${p.id===socket.id?'<span class="pill">you</span>':''} ${p.guessed?'<span class="pill">guessed</span>':''}</div><div>⭐ ${p.score}</div>`; box.appendChild(d); }); }

  // timer UI
  setInterval(()=>{
    const tEl=el('timer'); if(!state.endsAt){ tEl.textContent='—'; return; }
    const s = Math.max(0, Math.ceil((state.endsAt - Date.now())/1000)); tEl.textContent = s+'s';
  }, 300);

  // Ask for state on load (helps when reconnecting)
  socket.emit('requestState');
</script>
</body>
</html>`;
