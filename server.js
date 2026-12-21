require('dotenv').config();
const express = require('express');
const http = require('http');
const cors = require('cors');
const helmet = require('helmet');
const crypto = require('crypto');
const { Server } = require('socket.io');

const PORT = process.env.PORT || 3000;
const DEALER_MIN_CHIPS = 50_000_000;
const START_COINS = 30_000;
const START_STARS = 20;
const TOURNAMENT_ENTRY_STARS = 500;
const TOURNAMENT_MAX_PLAYERS = 30;
const CAMPAIGN_DAY_SATURDAY = 6; // 0=Pazar, 6=Cumartesi

const app = express();
app.use(helmet({ contentSecurityPolicy: false }));
app.use(cors({ origin: process.env.CLIENT_ORIGIN || '*' }));
app.use(express.json({ limit: '1mb' }));

const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: process.env.CLIENT_ORIGIN || '*', methods: ['GET', 'POST', 'DELETE'] }
});

// NOT: Üretimde bunu PostgreSQL / Supabase / Redis'e taşı.
const users = new Map();       // playerId -> user object
const okeyRooms = new Map();   // roomId -> room state
const bjRooms = new Map();     // roomId -> 6-seat 21 state
const reports = [];            // şikayet kayıtları
const clubs = [
  { id: 'club-1', name: 'Meydan Ustaları', ownerId: 'MYD-104218', members: ['MYD-104218'] }
];

function genPlayerId() {
  let id;
  do {
    id = 'MYD-' + String(Math.floor(100000 + Math.random() * 900000));
  } while (users.has(id));
  return id;
}

function getSafeUser(u) {
  return {
    id: u.id,
    name: u.name,
    provider: u.provider,
    coins: u.coins,
    stars: u.stars,
    league: getLeague(u.coins),
    friends: u.friends,
    weeklyWins: u.weeklyWins,
    createdAt: u.createdAt
  };
}

function getLeague(coins) {
  if (coins >= 50_000_000) return 'Efsane';
  if (coins >= 5_000_000) return 'Platin';
  if (coins >= 500_000) return 'Altın';
  if (coins >= 100_000) return 'Gümüş';
  return 'Bronz';
}

function isSaturdaySale() {
  // Türkiye saati UTC+3 baz alınır
  const trNow = new Date(Date.now() + 3 * 60 * 60 * 1000);
  return trNow.getUTCDay() === CAMPAIGN_DAY_SATURDAY;
}

// ==================== 101 OKEY DESTESİ (106 TAŞ) ====================
const COLORS = ['red', 'blue', 'black', 'yellow'];
function buildOkeyDeck() {
  const deck = [];
  for (let copy = 0; copy < 2; copy++) {
    for (const color of COLORS) {
      for (let num = 1; num <= 13; num++) {
        deck.push({ id: crypto.randomUUID(), color, num, isFake: false });
      }
    }
    deck.push({ id: crypto.randomUUID(), color: 'fake', num: 0, isFake: true });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

// ==================== REST API ====================
app.get('/health', (_req, res) => {
  res.json({ ok: true, game: '101 Okey Meydan', onlineUsers: io.engine.clientsCount });
});

// Kayıt / Giriş (Misafir yok, direkt hesap oluşturulur)
app.post('/api/auth/register', (req, res) => {
  const name = String(req.body.name || '').trim().slice(0, 24);
  const provider = ['google', 'apple', 'facebook', 'email'].includes(req.body.provider)
    ? req.body.provider : 'email';
  if (!name) return res.status(400).json({ error: 'Oyuncu adı gerekli.' });

  const id = genPlayerId();
  const token = crypto.randomBytes(24).toString('hex');
  const user = {
    id, token, name, provider,
    coins: START_COINS,
    stars: START_STARS,
    friends: [],
    weeklyWins: 0,
    createdAt: new Date().toISOString()
  };
  users.set(id, user);
  res.json({ user: getSafeUser(user), token });
});

// Google Play & App Store için zorunlu HESAP SİLME endpoint'i
app.delete('/api/account/:playerId', (req, res) => {
  const { playerId } = req.params;
  const auth = req.headers.authorization?.replace('Bearer ', '');
  const u = users.get(playerId);
  if (!u || u.token !== auth) return res.status(401).json({ error: 'Yetkisiz işlem.' });
  users.delete(playerId);
  res.json({ ok: true, deleted: playerId });
});

// Mağaza paketleri (Cumartesi %50 indirim sunucu kontrolü)
app.get('/api/shop/packs', (_req, res) => {
  const sale = isSaturdaySale();
  const factor = sale ? 0.5 : 1;
  res.json({
    isSaturdaySale: sale,
    currency: 'TRY',
    packs: [
      { id: sale ? 'chips_20k_sat' : 'chips_20k', coins: 20_000, price: Math.round(40 * factor) },
      { id: sale ? 'chips_50k_sat' : 'chips_50k', coins: 50_000, price: Math.round(100 * factor) },
      { id: sale ? 'chips_100k_sat' : 'chips_100k', coins: 100_000, price: Math.round(180 * factor) },
      { id: sale ? 'chips_200k_sat' : 'chips_200k', coins: 200_000, price: Math.round(340 * factor) }
    ]
  });
});

// Arkadaş ekleme (Oyuncular arası çip/para transferi KESİNLİKLE YOKTUR)
app.post('/api/friends/add', (req, res) => {
  const { playerId, targetId } = req.body;
  const u = users.get(playerId);
  const t = users.get(targetId);
  if (!u || !t) return res.status(404).json({ error: 'Oyuncu bulunamadı.' });
  if (playerId === targetId) return res.status(400).json({ error: 'Kendini ekleyemezsin.' });
  if (!u.friends.includes(targetId)) u.friends.push(targetId);
  res.json({ ok: true, friends: u.friends });
});

// Liderlik tablosu
app.get('/api/leaderboard', (_req, res) => {
  const list = [...users.values()]
    .sort((a, b) => b.coins - a.coins)
    .slice(0, 50)
    .map(u => ({ id: u.id, name: u.name, coins: u.coins, stars: u.stars, league: getLeague(u.coins) }));
  res.json({ leaderboard: list });
});

// Şikayet bildirimi (küfür / hile / oyun bozma)
app.post('/api/reports', (req, res) => {
  const { reporterId, targetId, reason, note } = req.body;
  if (!reporterId || !reason) return res.status(400).json({ error: 'Eksik bilgi.' });
  const entry = {
    id: crypto.randomUUID(),
    reporterId, targetId: targetId || null,
    reason: String(reason).slice(0, 80),
    note: String(note || '').slice(0, 400),
    createdAt: new Date().toISOString()
  };
  reports.push(entry);
  res.json({ ok: true, reportId: entry.id });
});

app.get('/api/clubs', (_req, res) => res.json({ clubs }));

// ==================== ÜÇLÜ MEYDAN OTOMATİK SUNUCU DÖNGÜSÜ ====================
const uctasState = {
  phase: 'betting',
  timer: 15,
  dealerId: null, // null => Sistem, string => 50M+ çipli oyuncu Kurpiye
  jackpot: 46_311_337,
  zoneBets: [{}, {}, {}, {}], // zoneIdx -> { playerId: amount }
  dealerTiles: [],
  zoneTiles: [[], [], [], []],
  history: [[], [], [], []]
};

function drawUcTasTile() {
  if (Math.random() < 0.04) return { isOkey: true, color: 'okey', num: 0 };
  return { isOkey: false, color: COLORS[Math.floor(Math.random() * 4)], num: 1 + Math.floor(Math.random() * 13) };
}

function evalConcrete3(tiles) {
  if (!Array.isArray(tiles) || tiles.length < 3 || !tiles[0] || !tiles[1] || !tiles[2]) {
    return { rank: 1, kick: [1, 1, 1] };
  }
  const nums = tiles.map(t => t.num).sort((a, b) => b - a);
  const sameColor = tiles[0].color === tiles[1].color && tiles[1].color === tiles[2].color;
  const isTriple = nums[0] === nums[1] && nums[1] === nums[2];
  const asc = [...nums].sort((a, b) => a - b);
  const isStraight = (asc[1] === asc[0] + 1 && asc[2] === asc[1] + 1) || (asc[0] === 1 && asc[1] === 12 && asc[2] === 13);
  const isPair = !isTriple && (nums[0] === nums[1] || nums[1] === nums[2]);
  if (isTriple) return { rank: 6, kick: nums };
  if (isStraight && sameColor) return { rank: 5, kick: nums };
  if (isStraight) return { rank: 4, kick: nums };
  if (sameColor) return { rank: 3, kick: nums };
  if (isPair) return { rank: 2, kick: nums };
  return { rank: 1, kick: nums };
}

function compareEval(a, b) {
  if (a.rank !== b.rank) return a.rank - b.rank;
  for (let i = 0; i < 3; i++) {
    if (a.kick[i] !== b.kick[i]) return a.kick[i] - b.kick[i];
  }
  return 0;
}

function settleUcTasRound() {
  if (uctasState.dealerTiles.length < 3) {
    uctasState.dealerTiles = [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()];
  }
  for (let z = 0; z < 4; z++) {
    if (!uctasState.zoneTiles[z] || uctasState.zoneTiles[z].length < 3) {
      uctasState.zoneTiles[z] = [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()];
    }
  }
  uctasState.phase = 'reveal';
  uctasState.timer = 5;
  const dHand = uctasState.dealerTiles.map(t => t.isOkey ? { color: 'red', num: 13 } : t);
  const dEval = evalConcrete3(dHand);
  const outcomes = [];
  let dealerNet = 0;

  for (let z = 0; z < 4; z++) {
    const zHand = uctasState.zoneTiles[z].map(t => t.isOkey ? { color: 'red', num: 13 } : t);
    const zEval = evalConcrete3(zHand);
    const cmp = compareEval(zEval, dEval);
    const outcome = cmp > 0 ? 'win' : cmp < 0 ? 'lose' : 'tie';
    outcomes.push(outcome);
    uctasState.history[z].push(outcome === 'win' ? 1 : 0);
    if (uctasState.history[z].length > 10) uctasState.history[z].shift();

    for (const [pid, bet] of Object.entries(uctasState.zoneBets[z])) {
      const p = users.get(pid);
      if (!p) continue;
      if (outcome === 'win') {
        p.coins += bet * 2;
        dealerNet -= bet;
      } else if (outcome === 'lose') {
        dealerNet += bet;
      } else {
        p.coins += bet;
      }
    }
  }

  if (uctasState.dealerId) {
    const dealer = users.get(uctasState.dealerId);
    if (dealer) {
      dealer.coins = Math.max(0, dealer.coins + dealerNet);
      if (dealer.coins < DEALER_MIN_CHIPS) uctasState.dealerId = null;
    } else {
      uctasState.dealerId = null;
    }
  }

  io.to('uctas').emit('uctas:reveal', {
    dealerTiles: uctasState.dealerTiles,
    zoneTiles: uctasState.zoneTiles,
    outcomes,
    dealerId: uctasState.dealerId,
    dealerNet
  });
}

// İlk eli sunucu başlar başlamaz dağıt
uctasState.dealerTiles = [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()];
uctasState.zoneTiles = [0, 1, 2, 3].map(() => [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()]);

setInterval(() => {
  uctasState.timer--;
  if (uctasState.phase === 'betting' && uctasState.timer <= 0) {
    settleUcTasRound();
  } else if (uctasState.phase === 'reveal' && uctasState.timer <= 0) {
    uctasState.phase = 'betting';
    uctasState.timer = 15;
    uctasState.zoneBets = [{}, {}, {}, {}];
    uctasState.dealerTiles = [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()];
    uctasState.zoneTiles = [0, 1, 2, 3].map(() => [drawUcTasTile(), drawUcTasTile(), drawUcTasTile()]);
    io.to('uctas').emit('uctas:new_round', { timer: 15, dealerId: uctasState.dealerId });
  }
  io.to('uctas').emit('uctas:tick', { phase: uctasState.phase, timer: uctasState.timer });
}, 1000);

// ==================== SOCKET.IO BAĞLANTILARI ====================
io.on('connection', (socket) => {
  socket.on('auth', ({ playerId, token }) => {
    const u = users.get(playerId);
    if (!u || u.token !== token) return socket.emit('auth:error', { error: 'Geçersiz oturum.' });
    socket.data.playerId = playerId;
    socket.emit('auth:ok', getSafeUser(u));
  });

  // 101 Okey Oda Kur / Katıl
  socket.on('okey:create', ({ mode = 'klasik', yardimsiz = false, buyIn = 5000, rules = {} }) => {
    const pid = socket.data.playerId;
    const roomId = 'OK-' + Math.floor(1000 + Math.random() * 9000);
    const room = {
      id: roomId,
      mode,
      yardimsiz,
      buyIn,
      rules: {
        islekAtma: true, // HER ZAMAN AÇIK
        okeyAtma: true,  // HER ZAMAN AÇIK
        yandanSeriX10: rules.yandanSeriX10 !== false,
        yandanCiftX20: rules.yandanCiftX20 !== false,
        yerdekiOkeyAlma: rules.yerdekiOkeyAlma !== false
      },
      players: [pid],
      deck: buildOkeyDeck(),
      status: 'waiting'
    };
    okeyRooms.set(roomId, room);
    socket.join(roomId);
    socket.emit('okey:room_created', { roomId, rules: room.rules, status: room.status });
  });

  socket.on('okey:join', ({ roomId }) => {
    const room = okeyRooms.get(roomId);
    if (!room) return socket.emit('error_msg', 'Oda bulunamadı.');
    if (room.players.length >= 4) return socket.emit('error_msg', 'Masa dolu.');
    room.players.push(socket.data.playerId);
    socket.join(roomId);
    io.to(roomId).emit('okey:players_update', { roomId, players: room.players });
  });

  // Üçlü Meydan
  socket.on('uctas:join', () => {
    socket.join('uctas');
    socket.emit('uctas:state', {
      phase: uctasState.phase,
      timer: uctasState.timer,
      dealerId: uctasState.dealerId,
      jackpot: uctasState.jackpot,
      history: uctasState.history
    });
  });

  socket.on('uctas:become_dealer', () => {
    const u = users.get(socket.data.playerId);
    if (!u) return;
    if (u.coins < DEALER_MIN_CHIPS) {
      return socket.emit('error_msg', 'Kurpiye olmak için en az 50.000.000 çip gerekiyor!');
    }
    uctasState.dealerId = u.id;
    io.to('uctas').emit('uctas:dealer_changed', { dealerId: u.id, dealerName: u.name });
  });

  socket.on('uctas:bet', ({ zoneIdx, amount }) => {
    const u = users.get(socket.data.playerId);
    if (!u || uctasState.phase !== 'betting') return;
    if (uctasState.dealerId === u.id) return socket.emit('error_msg', 'Kurpiye bahis koyamaz.');
    const bet = Math.floor(Number(amount));
    if (zoneIdx < 0 || zoneIdx > 3 || bet <= 0 || u.coins < bet) return;
    u.coins -= bet;
    uctasState.zoneBets[zoneIdx][u.id] = (uctasState.zoneBets[zoneIdx][u.id] || 0) + bet;
    uctasState.jackpot += Math.floor(bet * 0.02);
    socket.emit('user:coins', { coins: u.coins });
  });

  // Masa içi hızlı sohbet / emoji / ücretsiz ikram
  socket.on('table:chat', ({ roomId, type, payload }) => {
    if (!roomId || !payload) return;
    io.to(roomId).emit('table:chat', {
      from: socket.data.playerId,
      type: ['text', 'emoji', 'treat'].includes(type) ? type : 'text',
      payload: String(payload).slice(0, 60)
    });
  });

  // Meydan Muharebesi turnuva kayıt (500 Yıldız)
  socket.on('tournament:join', () => {
    const u = users.get(socket.data.playerId);
    if (!u) return;
    if (u.stars < TOURNAMENT_ENTRY_STARS) {
      return socket.emit('error_msg', `Meydan Muharebesi için ${TOURNAMENT_ENTRY_STARS} ★ gerekli.`);
    }
    u.stars -= TOURNAMENT_ENTRY_STARS;
    socket.emit('tournament:joined', { maxPlayers: TOURNAMENT_MAX_PLAYERS, stars: u.stars });
  });
});

server.listen(PORT, () => {
  console.log(`101 Okey Meydan sunucusu çalışıyor: http://localhost:${PORT}`);
});
