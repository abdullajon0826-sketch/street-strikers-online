const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: '*' },
  pingInterval: 10000,
  pingTimeout: 20000,
});

app.use(express.static(path.join(__dirname, 'public')));

const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: {} };
if (fs.existsSync(DB_FILE)) {
  try {
    db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  } catch (e) {
    db = { users: {} };
  }
}

function saveDB() {
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2));
  } catch (e) {}
}

function generateId() {
  let id;
  do {
    id = 'STR-' + Math.floor(1000 + Math.random() * 9000);
  } while (db.users[id]);
  return id;
}

const onlineSockets = new Map(); // playerId -> socket.id
const socketToPlayer = new Map(); // socket.id -> playerId
const matchmakingQueue = []; // [{ playerId, char, goalStyle, country }]
const rooms = new Map(); // roomId -> roomState

const W = 1280, H = 720, MARGIN_X = 56, MARGIN_Y = 38;
const PITCH_W = W - MARGIN_X * 2, PITCH_H = H - MARGIN_Y * 2;
const GOAL_H = 164, GOAL_TOP = (H - GOAL_H) / 2, GOAL_BOT = (H + GOAL_H) / 2;

const CHAR_STATS = {
  beaver: { speed: 235, shotPower: 1.25, stunResist: 1.0, thorns: false, steal: false },
  capybara: { speed: 225, shotPower: 1.05, stunResist: 0.45, thorns: false, steal: false },
  raccoon: { speed: 265, shotPower: 1.0, stunResist: 1.0, thorns: false, steal: true },
  hedgehog: { speed: 250, shotPower: 1.05, stunResist: 0.85, thorns: true, steal: false },
};

const ITEM_IDS = ['bomb', 'banana', 'shell', 'turbo'];

function getUserPublic(id) {
  const u = db.users[id];
  if (!u) return null;
  return {
    id: u.id,
    name: u.name,
    country: u.country || '🌍',
    online: onlineSockets.has(id),
    inMatch: Array.from(rooms.values()).some(r => r.players.some(p => p.playerId === id)),
  };
}

function createRoom(p1, p2) {
  const roomId = 'ROOM-' + Math.random().toString(36).slice(2, 7).toUpperCase();
  const room = {
    id: roomId,
    p1,
    p2,
    players: [],
    ball: null,
    hazards: [],
    crates: [],
    crateTimer: 4,
    teamItems: { red: null, green: null },
    scoreRed: 0,
    scoreGreen: 0,
    timeLeft: 90,
    suddenDeath: false,
    suddenTime: 0,
    goalPauseTimer: 0,
    lastGoalTeam: null,
    inputs: {
      [p1.playerId]: { ix: 0, iy: 0, sprint: false },
      [p2.playerId]: { ix: 0, iy: 0, sprint: false },
    },
    controlled: { red: 'r_cap', green: 'g_cap' },
    combo: { red: 0, green: 0 },
  };
  resetRoomPositions(room);
  rooms.set(roomId, room);
  return room;
}

function resetRoomPositions(room) {
  const s1 = CHAR_STATS[room.p1.char] || CHAR_STATS.beaver;
  const s2 = CHAR_STATS[room.p2.char] || CHAR_STATS.raccoon;
  room.players = [
    { id: 'r_gk', team: 'red', role: 'gk', char: 'capybara', x: MARGIN_X + 26, y: H / 2, vx: 0, vy: 0, radius: 17, speed: 210, facing: 0, stun: 0, dash: 0, turbo: 0 },
    { id: 'r_cap', team: 'red', role: 'captain', char: room.p1.char, playerId: room.p1.playerId, x: W / 2 - 90, y: H / 2, vx: 0, vy: 0, radius: 16, speed: s1.speed, facing: 0, stun: 0, dash: 0, turbo: 0 },
    { id: 'r_top', team: 'red', role: 'wing', char: 'raccoon', x: W / 2 - 150, y: H / 2 - 120, vx: 0, vy: 0, radius: 15, speed: 240, facing: 0, stun: 0, dash: 0, turbo: 0 },
    { id: 'r_bot', team: 'red', role: 'wing', char: 'hedgehog', x: W / 2 - 150, y: H / 2 + 120, vx: 0, vy: 0, radius: 15, speed: 240, facing: 0, stun: 0, dash: 0, turbo: 0 },

    { id: 'g_gk', team: 'green', role: 'gk', char: 'capybara', x: W - MARGIN_X - 26, y: H / 2, vx: 0, vy: 0, radius: 17, speed: 210, facing: Math.PI, stun: 0, dash: 0, turbo: 0 },
    { id: 'g_cap', team: 'green', role: 'captain', char: room.p2.char, playerId: room.p2.playerId, x: W / 2 + 90, y: H / 2, vx: 0, vy: 0, radius: 16, speed: s2.speed, facing: Math.PI, stun: 0, dash: 0, turbo: 0 },
    { id: 'g_top', team: 'green', role: 'wing', char: 'beaver', x: W / 2 + 150, y: H / 2 - 120, vx: 0, vy: 0, radius: 15, speed: 235, facing: Math.PI, stun: 0, dash: 0, turbo: 0 },
    { id: 'g_bot', team: 'green', role: 'wing', char: 'hedgehog', x: W / 2 + 150, y: H / 2 + 120, vx: 0, vy: 0, radius: 15, speed: 235, facing: Math.PI, stun: 0, dash: 0, turbo: 0 },
  ];
  room.controlled = { red: 'r_cap', green: 'g_cap' };
  room.ball = { x: W / 2, y: H / 2, z: 0, vx: 0, vy: 0, vz: 0, radius: 10, ownerId: null, pickupCooldown: 0, charged: 0, oneTimer: false };
  room.hazards = [];
}

function dist(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

// Authoritative 30Hz Physics Tick
setInterval(() => {
  const dt = 1 / 30;
  for (const [roomId, room] of rooms.entries()) {
    if (room.goalPauseTimer > 0) {
      room.goalPauseTimer -= dt;
      if (room.goalPauseTimer <= 0) {
        if (room.suddenDeath) {
          io.to(roomId).emit('match:end', { scoreRed: room.scoreRed, scoreGreen: room.scoreGreen });
          rooms.delete(roomId);
          continue;
        }
        resetRoomPositions(room);
      }
      broadcastState(room);
      continue;
    }

    if (!room.suddenDeath) {
      room.timeLeft -= dt;
      if (room.timeLeft <= 0) {
        room.timeLeft = 0;
        if (room.scoreRed === room.scoreGreen) {
          room.suddenDeath = true;
        } else {
          io.to(roomId).emit('match:end', { scoreRed: room.scoreRed, scoreGreen: room.scoreGreen });
          rooms.delete(roomId);
          continue;
        }
      }
    } else {
      room.suddenTime += dt;
    }

    room.crateTimer -= dt;
    if (room.crateTimer <= 0 && room.crates.length < 2) {
      room.crateTimer = 6 + Math.random() * 4;
      room.crates.push({
        id: Math.random().toString(36).slice(2, 7),
        x: MARGIN_X + 140 + Math.random() * (PITCH_W - 280),
        y: MARGIN_Y + 70 + Math.random() * (PITCH_H - 140),
        radius: 15,
      });
    }

    const ball = room.ball;
    if (ball.pickupCooldown > 0) ball.pickupCooldown -= dt;

    for (const p of room.players) {
      if (p.stun > 0) {
        p.stun -= dt;
        p.vx *= 0.9;
        p.vy *= 0.9;
      } else if (p.dash > 0) {
        p.dash -= dt;
      } else if (p.id === room.controlled.red || p.id === room.controlled.green) {
        const pid = p.team === 'red' ? room.p1.playerId : room.p2.playerId;
        const inp = room.inputs[pid] || { ix: 0, iy: 0, sprint: false };
        const mag = Math.hypot(inp.ix, inp.iy);
        const mult = (inp.sprint ? 1.32 : 1) * (p.turbo > 0 ? 1.45 : 1);
        if (mag > 0.08) {
          const nx = inp.ix / Math.max(1, mag);
          const ny = inp.iy / Math.max(1, mag);
          p.vx = nx * p.speed * mult;
          p.vy = ny * p.speed * mult;
          p.facing = Math.atan2(ny, nx);
        } else {
          p.vx *= 0.72;
          p.vy *= 0.72;
        }
      } else {
        updateRoomAI(room, p);
      }

      if (p.turbo > 0) p.turbo -= dt;
      p.x = Math.max(MARGIN_X + p.radius, Math.min(W - MARGIN_X - p.radius, p.x + p.vx * dt));
      p.y = Math.max(MARGIN_Y + p.radius, Math.min(H - MARGIN_Y - p.radius, p.y + p.vy * dt));

      for (let i = room.crates.length - 1; i >= 0; i--) {
        if (dist(p, room.crates[i]) < p.radius + 15) {
          if (!room.teamItems[p.team]) {
            room.teamItems[p.team] = ITEM_IDS[Math.floor(Math.random() * ITEM_IDS.length)];
          }
          room.crates.splice(i, 1);
        }
      }

      if (p.dash > 0) {
        for (const other of room.players) {
          if (other.team !== p.team && other.stun <= 0 && dist(p, other) < p.radius + other.radius + 6) {
            const oStats = CHAR_STATS[other.char] || CHAR_STATS.beaver;
            if (oStats.thorns) {
              p.stun = 1.1;
              p.dash = 0;
              p.vx = -p.vx * 0.6;
              p.vy = -p.vy * 0.6;
            } else {
              other.stun = 1.05 * oStats.stunResist;
              other.vx = p.vx * 0.65;
              other.vy = p.vy * 0.65;
              if (ball.ownerId === other.id) ball.ownerId = p.id;
              if ((CHAR_STATS[p.char] || {}).steal && room.teamItems[other.team] && !room.teamItems[p.team]) {
                room.teamItems[p.team] = room.teamItems[other.team];
                room.teamItems[other.team] = null;
              }
            }
          }
        }
      }
    }

    if (ball.ownerId) {
      const o = room.players.find(pl => pl.id === ball.ownerId);
      if (o) {
        ball.x = o.x + Math.cos(o.facing) * (o.radius + ball.radius - 2);
        ball.y = o.y + Math.sin(o.facing) * (o.radius + ball.radius - 2);
        ball.z = 0;
        ball.vx = o.vx;
        ball.vy = o.vy;
      } else {
        ball.ownerId = null;
      }
    } else {
      ball.x += ball.vx * dt;
      ball.y += ball.vy * dt;
      ball.z += ball.vz * dt;
      ball.vz -= 420 * dt;
      if (ball.z < 0) {
        ball.z = 0;
        ball.vz = Math.abs(ball.vz) > 40 ? -ball.vz * 0.45 : 0;
      }
      ball.vx *= Math.pow(0.28, dt);
      ball.vy *= Math.pow(0.28, dt);

      const inGoalY = ball.y > GOAL_TOP + ball.radius && ball.y < GOAL_BOT - ball.radius;
      if (ball.x < MARGIN_X && inGoalY) {
        room.scoreGreen++;
        room.lastGoalTeam = 'green';
        room.goalPauseTimer = 2.0;
        io.to(roomId).emit('match:goal', { team: 'green', style: room.p2.goalStyle || 'confetti' });
        broadcastState(room);
        continue;
      }
      if (ball.x > W - MARGIN_X && inGoalY) {
        room.scoreRed++;
        room.lastGoalTeam = 'red';
        room.goalPauseTimer = 2.0;
        io.to(roomId).emit('match:goal', { team: 'red', style: room.p1.goalStyle || 'confetti' });
        broadcastState(room);
        continue;
      }

      if (ball.x < MARGIN_X + ball.radius) { ball.x = MARGIN_X + ball.radius; ball.vx = Math.abs(ball.vx) * 0.82; }
      if (ball.x > W - MARGIN_X - ball.radius) { ball.x = W - MARGIN_X - ball.radius; ball.vx = -Math.abs(ball.vx) * 0.82; }
      if (ball.y < MARGIN_Y + ball.radius) { ball.y = MARGIN_Y + ball.radius; ball.vy = Math.abs(ball.vy) * 0.82; }
      if (ball.y > H - MARGIN_Y - ball.radius) { ball.y = H - MARGIN_Y - ball.radius; ball.vy = -Math.abs(ball.vy) * 0.82; }

      if (ball.pickupCooldown <= 0 && ball.z < 36) {
        for (const p of room.players) {
          if (p.stun <= 0 && dist(p, ball) < p.radius + ball.radius + 4) {
            ball.ownerId = p.id;
            ball.charged = 0;
            if (p.role !== 'gk') room.controlled[p.team] = p.id;
            break;
          }
        }
      }
    }

    broadcastState(room);
  }
}, 1000 / 30);

function updateRoomAI(room, p) {
  const isRed = p.team === 'red';
  const ownGoalX = isRed ? MARGIN_X + 24 : W - MARGIN_X - 24;
  const ball = room.ball;
  if (p.role === 'gk') {
    if (ball.ownerId === p.id) {
      ball.ownerId = null;
      ball.pickupCooldown = 0.2;
      ball.vx = (isRed ? 1 : -1) * 420;
      ball.vy = (Math.random() - 0.5) * 200;
      return;
    }
    const clampY = Math.max(GOAL_TOP + 16, Math.min(GOAL_BOT - 16, ball.y));
    const dx = ownGoalX - p.x;
    const dy = clampY - p.y;
    const d = Math.hypot(dx, dy);
    if (d > 4) {
      p.vx = (dx / d) * Math.min(p.speed, d * 8);
      p.vy = (dy / d) * Math.min(p.speed, d * 8);
      p.facing = isRed ? 0 : Math.PI;
    }
    return;
  }
  const tx = ball.ownerId ? (isRed ? W * 0.6 : W * 0.4) : ball.x;
  const ty = p.id.includes('top') ? H * 0.3 : H * 0.7;
  const dx = tx - p.x, dy = ty - p.y, d = Math.hypot(dx, dy);
  if (d > 10) {
    p.vx = (dx / d) * p.speed * 0.85;
    p.vy = (dy / d) * p.speed * 0.85;
    p.facing = Math.atan2(dy, dx);
  } else {
    p.vx *= 0.8; p.vy *= 0.8;
  }
}

function broadcastState(room) {
  io.to(room.id).emit('match:state', {
    players: room.players.map(p => ({ id: p.id, team: p.team, role: p.role, char: p.char, x: Math.round(p.x), y: Math.round(p.y), facing: +p.facing.toFixed(2), stun: +p.stun.toFixed(2) })),
    ball: { x: Math.round(room.ball.x), y: Math.round(room.ball.y), z: Math.round(room.ball.z), charged: room.ball.charged, ownerId: room.ball.ownerId },
    crates: room.crates,
    teamItems: room.teamItems,
    scoreRed: room.scoreRed,
    scoreGreen: room.scoreGreen,
    timeLeft: +room.timeLeft.toFixed(1),
    suddenDeath: room.suddenDeath,
    suddenTime: +room.suddenTime.toFixed(1),
    controlled: room.controlled,
  });
}

io.on('connection', (socket) => {
  socket.on('auth:login', ({ playerId, name, country }) => {
    let user = playerId && db.users[playerId];
    if (!user) {
      const id = generateId();
      user = { id, name: (name || 'Игрок').slice(0, 18), country: country || '🌍', friends: [] };
      db.users[id] = user;
      saveDB();
    } else if (name) {
      user.name = name.slice(0, 18);
      saveDB();
    }
    onlineSockets.set(user.id, socket.id);
    socketToPlayer.set(socket.id, user.id);
    socket.emit('auth:ok', {
      user: getUserPublic(user.id),
      friends: user.friends.map(getUserPublic).filter(Boolean),
    });
  });

  socket.on('friends:add', ({ targetId }) => {
    const myId = socketToPlayer.get(socket.id);
    const me = db.users[myId];
    const cleanId = (targetId || '').trim().toUpperCase().replace(/^#/, '');
    const target = db.users[cleanId];
    if (!me || !target || cleanId === myId) {
      socket.emit('friends:error', 'Игрок с таким ID не найден');
      return;
    }
    if (!me.friends.includes(cleanId)) me.friends.push(cleanId);
    if (!target.friends.includes(myId)) target.friends.push(myId);
    saveDB();
    socket.emit('friends:list', me.friends.map(getUserPublic).filter(Boolean));
    const targetSid = onlineSockets.get(cleanId);
    if (targetSid) {
      io.to(targetSid).emit('friends:list', target.friends.map(getUserPublic).filter(Boolean));
    }
  });

  socket.on('friends:invite', ({ targetId, char, goalStyle }) => {
    const myId = socketToPlayer.get(socket.id);
    const targetSid = onlineSockets.get(targetId);
    if (!targetSid) {
      socket.emit('friends:error', 'Друг сейчас не в сети');
      return;
    }
    io.to(targetSid).emit('match:invited', { from: getUserPublic(myId), char, goalStyle });
  });

  socket.on('friends:accept', ({ fromId, fromChar, fromGoalStyle, myChar, myGoalStyle }) => {
    const myId = socketToPlayer.get(socket.id);
    const fromSid = onlineSockets.get(fromId);
    if (!fromSid) return;
    const room = createRoom(
      { playerId: fromId, char: fromChar || 'beaver', goalStyle: fromGoalStyle || 'confetti' },
      { playerId: myId, char: myChar || 'raccoon', goalStyle: myGoalStyle || 'lightning' }
    );
    const s1 = io.sockets.sockets.get(fromSid);
    if (s1) s1.join(room.id);
    socket.join(room.id);
    io.to(room.id).emit('match:start', { roomId: room.id, redId: fromId, greenId: myId });
  });

  socket.on('queue:join', ({ char, goalStyle }) => {
    const myId = socketToPlayer.get(socket.id);
    if (!myId || matchmakingQueue.some(q => q.playerId === myId)) return;
    if (matchmakingQueue.length > 0) {
      const opp = matchmakingQueue.shift();
      const oppSid = onlineSockets.get(opp.playerId);
      const oppSocket = oppSid && io.sockets.sockets.get(oppSid);
      if (oppSocket) {
        const room = createRoom(
          { playerId: opp.playerId, char: opp.char, goalStyle: opp.goalStyle },
          { playerId: myId, char, goalStyle }
        );
        oppSocket.join(room.id);
        socket.join(room.id);
        io.to(room.id).emit('match:start', { roomId: room.id, redId: opp.playerId, greenId: myId });
        return;
      }
    }
    matchmakingQueue.push({ playerId: myId, char, goalStyle });
    socket.emit('queue:waiting');
  });

  socket.on('queue:leave', () => {
    const myId = socketToPlayer.get(socket.id);
    const idx = matchmakingQueue.findIndex(q => q.playerId === myId);
    if (idx !== -1) matchmakingQueue.splice(idx, 1);
  });

  socket.on('match:input', ({ roomId, ix, iy, sprint }) => {
    const myId = socketToPlayer.get(socket.id);
    const room = rooms.get(roomId);
    if (room && room.inputs[myId]) {
      room.inputs[myId] = { ix, iy, sprint };
    }
  });

  socket.on('match:action', ({ roomId, type, charge }) => {
    const myId = socketToPlayer.get(socket.id);
    const room = rooms.get(roomId);
    if (!room) return;
    const team = room.p1.playerId === myId ? 'red' : 'green';
    const ctrl = room.players.find(p => p.id === room.controlled[team]);
    if (!ctrl || ctrl.stun > 0) return;

    if (type === 'pass') {
      if (room.ball.ownerId !== ctrl.id) {
        const mates = room.players.filter(p => p.team === team && p.role !== 'gk' && p.id !== ctrl.id);
        mates.sort((a, b) => dist(a, room.ball) - dist(b, room.ball));
        if (mates[0]) room.controlled[team] = mates[0].id;
        return;
      }
      const mates = room.players.filter(p => p.team === team && p.id !== ctrl.id && p.role !== 'gk');
      const target = mates[0] || room.players.find(p => p.team === team && p.id !== ctrl.id);
      if (!target) return;
      const ang = Math.atan2(target.y - ctrl.y, target.x - ctrl.x);
      room.ball.ownerId = null;
      room.ball.pickupCooldown = 0.16;
      room.ball.vx = Math.cos(ang) * 460;
      room.ball.vy = Math.sin(ang) * 460;
      room.ball.vz = 60;
      room.controlled[team] = target.id;
    } else if (type === 'shoot') {
      if (room.ball.ownerId === ctrl.id) {
        const stats = CHAR_STATS[ctrl.char] || CHAR_STATS.beaver;
        const targetX = team === 'red' ? W - MARGIN_X : MARGIN_X;
        const ang = Math.atan2(H / 2 - ctrl.y, targetX - ctrl.x);
        const pwr = (540 + (charge || 0) * 320) * stats.shotPower;
        room.ball.ownerId = null;
        room.ball.pickupCooldown = 0.2;
        room.ball.vx = Math.cos(ang) * pwr;
        room.ball.vy = Math.sin(ang) * pwr;
        room.ball.vz = 110;
        room.ball.charged = (charge || 0) > 0.6 ? 1 : 0;
      } else if (ctrl.dash <= 0) {
        ctrl.dash = 0.28;
        ctrl.vx = Math.cos(ctrl.facing) * 440;
        ctrl.vy = Math.sin(ctrl.facing) * 440;
      }
    }
  });

  socket.on('disconnect', () => {
    const myId = socketToPlayer.get(socket.id);
    if (myId) {
      onlineSockets.delete(myId);
      socketToPlayer.delete(socket.id);
      const qIdx = matchmakingQueue.findIndex(q => q.playerId === myId);
      if (qIdx !== -1) matchmakingQueue.splice(qIdx, 1);
    }
  });
});

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log(`Street Strikers Online server running on port ${PORT}`);
});
