
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;
const HOST_PIN = process.env.HOST_PIN;

if (!SUPABASE_URL || !SUPABASE_KEY || !HOST_PIN) {
  throw new Error('Variables manquantes : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY ou HOST_PIN');
}

if (!/^\d{6,12}$/.test(HOST_PIN)) {
  throw new Error('HOST_PIN doit contenir entre 6 et 12 chiffres.');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true }
});

app.use(express.static(path.join(__dirname, 'public')));
app.get('/', (req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const state = {
  teams: [],
  players: [],
  round: 1,
  answer: '',
  revealed: false,
  guesses: [],
  musicName: '',
  gameMode: 'blindtest',
  lights: true,
  timer: { running: false, duration: 60, endsAt: null }
};

let timerTimeout = null;
const scoredGuesses = new Set();
const usedPlayerRounds = new Set();

function isHost(socket) {
  return socket.data?.role === 'host';
}

function requireHost(socket) {
  if (isHost(socket)) return true;
  socket.emit('notice', 'Accès animateur requis. Connecte-toi avec ton PIN.');
  return false;
}

function safePinEqual(value) {
  const submitted = Buffer.from(String(value || ''));
  const expected = Buffer.from(HOST_PIN);
  return submitted.length === expected.length &&
    crypto.timingSafeEqual(submitted, expected);
}

function pub() {
  io.emit('state', {
    teams: state.teams,
    players: state.players,
    round: state.round,
    revealed: state.revealed,
    answer: state.revealed ? state.answer : '',
    guesses: state.guesses,
    musicName: state.musicName,
    gameMode: state.gameMode,
    lights: state.lights,
    timer: state.timer
  });
}

function stopTimer() {
  if (timerTimeout) clearTimeout(timerTimeout);
  timerTimeout = null;
  state.timer.running = false;
  state.timer.endsAt = null;
}

function startTimer(seconds) {
  stopTimer();
  const duration = Math.max(5, Math.min(600, Number(seconds) || 60));

  state.timer = {
    running: true,
    duration,
    endsAt: Date.now() + duration * 1000
  };

  timerTimeout = setTimeout(() => {
    state.timer.running = false;
    state.timer.endsAt = null;
    timerTimeout = null;
    io.emit('timer:finished');
    pub();
  }, duration * 1000);

  io.emit('timer:started', state.timer);
  pub();
}

function playerRoundKey(playerId, round) {
  return `${playerId}:${round}`;
}

async function loadData() {
  const [teamResult, playerResult, guessResult] = await Promise.all([
    supabase.from('teams').select('*'),
    supabase.from('players').select('*'),
    supabase.from('guesses').select('*')
  ]);

  if (teamResult.error) throw teamResult.error;
  if (playerResult.error) throw playerResult.error;
  if (guessResult.error) throw guessResult.error;

  state.teams = (teamResult.data || []).map(t => ({
    id: t.id,
    name: t.name,
    score: Number(t.score) || 0
  }));

  state.players = (playerResult.data || []).map(p => {
    const team = state.teams.find(t => t.id === p.team_id);
    return {
      id: p.id,
      name: p.name,
      team: team ? team.name : ''
    };
  });

  const guesses = guessResult.data || [];
  state.round = Math.max(1, ...guesses.map(g => Number(g.round) || 1));

  state.guesses = guesses.map(g => {
    const player = state.players.find(p => p.id === g.player_id);
    const team = state.teams.find(t => t.id === g.team_id);

    usedPlayerRounds.add(playerRoundKey(g.player_id, Number(g.round)));

    return {
      id: g.id,
      playerId: g.player_id,
      name: player ? player.name : 'Joueur',
      team: team ? team.name : '',
      guess: g.guess,
      round: Number(g.round)
    };
  });

  console.log('Données Supabase chargées.');
}

io.on('connection', socket => {
  socket.data.role = 'player';

  socket.emit('state', {
    teams: state.teams,
    players: state.players,
    round: state.round,
    revealed: state.revealed,
    answer: state.revealed ? state.answer : '',
    guesses: state.guesses,
    musicName: state.musicName,
    gameMode: state.gameMode,
    lights: state.lights,
    timer: state.timer
  });

  // AUTHENTIFICATION ANIMATEUR
  socket.on('host:login', pin => {
    if (!safePinEqual(pin)) {
      socket.emit('host:auth', { ok: false, message: 'Code PIN incorrect.' });
      return;
    }

    socket.data.role = 'host';
    socket.emit('host:auth', { ok: true, message: 'Connexion animateur réussie.' });
  });

  socket.on('host:logout', () => {
    socket.data.role = 'player';
    socket.emit('host:auth', { ok: false, message: 'Déconnexion animateur.' });
  });

  // CREER UNE EQUIPE
  socket.on('host:addTeam', async name => {
    if (!requireHost(socket)) return;

    try {
      name = String(name || '').trim().slice(0, 40);
      if (!name) return;

      if (state.teams.some(t => t.name.toLowerCase() === name.toLowerCase())) {
        socket.emit('notice', 'Cette équipe existe déjà.');
        return;
      }

      const { data, error } = await supabase
        .from('teams')
        .insert({ name, score: 0 })
        .select()
        .single();

      if (error) throw error;

      state.teams.push({ id: data.id, name: data.name, score: data.score });
      pub();
    } catch (error) {
      console.error('ERREUR EQUIPE:', error);
      socket.emit('notice', 'Erreur lors de la création de l’équipe.');
    }
  });

  // INSCRIPTION JOUEUR
  socket.on('player:join', async data => {
    try {
      if (socket.data.player) {
        socket.emit('notice', 'Tu es déjà inscrit.');
        return;
      }

      const name = String(data?.name || '').trim().slice(0, 40);
      const teamName = String(data?.team || '').trim();
      const team = state.teams.find(t => t.name === teamName);

      if (!name || !team) {
        socket.emit('notice', 'Choisis un prénom et une équipe existante.');
        return;
      }

      if (state.players.some(p => p.name.toLowerCase() === name.toLowerCase())) {
        socket.emit('notice', 'Ce prénom est déjà utilisé.');
        return;
      }

      const { data: player, error } = await supabase
        .from('players')
        .insert({ name, team_id: team.id })
        .select()
        .single();

      if (error) throw error;

      const newPlayer = { id: player.id, name, team: team.name };
      state.players.push(newPlayer);

      socket.data.player = {
        id: player.id,
        name,
        team: team.name,
        team_id: team.id
      };

      socket.emit('notice', 'Bienvenue ' + name + ' !');
      pub();
    } catch (error) {
      console.error('ERREUR JOUEUR:', error);
      socket.emit('notice', 'Erreur lors de l’inscription du joueur.');
    }
  });

  // REPONSE JOUEUR : UNE SEULE PAR MANCHE
  socket.on('player:guess', async guess => {
    try {
      const player = socket.data.player;

      if (!player) {
        socket.emit('notice', 'Rejoins une équipe avant de répondre.');
        return;
      }

      if (state.timer.running && Date.now() >= state.timer.endsAt) {
        socket.emit('notice', 'Le temps est écoulé !');
        return;
      }

      const key = playerRoundKey(player.id, state.round);

      if (usedPlayerRounds.has(key)) {
        socket.emit('notice', 'Tu as déjà envoyé une réponse pour cette manche.');
        return;
      }

      guess = String(guess || '').trim().slice(0, 120);
      if (!guess) return;

      // Réservation immédiate pour bloquer les doubles clics.
      usedPlayerRounds.add(key);

      const { data, error } = await supabase
        .from('guesses')
        .insert({
          player_id: player.id,
          team_id: player.team_id,
          guess,
          round: state.round
        })
        .select()
        .single();

      if (error) {
        usedPlayerRounds.delete(key);
        throw error;
      }

      state.guesses.push({
        id: data.id,
        playerId: player.id,
        name: player.name,
        team: player.team,
        guess,
        round: state.round
      });

      socket.emit('notice', 'Réponse envoyée à l’animateur !');
      pub();
    } catch (error) {
      console.error('ERREUR REPONSE:', error);
      socket.emit('notice', 'Erreur lors de l’enregistrement de la réponse.');
    }
  });

  // REPONSE OFFICIELLE
  socket.on('host:setAnswer', answer => {
    if (!requireHost(socket)) return;
    state.answer = String(answer || '').trim().slice(0, 120);
    state.revealed = false;
    pub();
  });

  socket.on('host:reveal', () => {
    if (!requireHost(socket)) return;
    state.revealed = true;
    pub();
  });

  socket.on('host:hide', () => {
    if (!requireHost(socket)) return;
    state.revealed = false;
    pub();
  });

  // ATTRIBUTION POINT
  socket.on('host:score', async data => {
    if (!requireHost(socket)) return;

    try {
      const teamName = String(data?.teamName || '');
      const playerId = String(data?.playerId || '');

      const team = state.teams.find(t => t.name === teamName);
      const winningGuess = state.guesses.find(g =>
        g.playerId === playerId &&
        g.team === teamName &&
        Number(g.round) === Number(state.round)
      );

      if (!team || !winningGuess) {
        socket.emit('notice', 'Réponse ou équipe introuvable.');
        return;
      }

      const guessKey = String(winningGuess.id);
      if (scoredGuesses.has(guessKey)) {
        socket.emit('notice', 'Cette réponse a déjà été récompensée.');
        return;
      }

      const newScore = Number(team.score || 0) + 1;

      const { error } = await supabase
        .from('teams')
        .update({ score: newScore })
        .eq('id', team.id);

      if (error) throw error;

      scoredGuesses.add(guessKey);
      team.score = newScore;

      for (const connectedSocket of io.sockets.sockets.values()) {
        if (connectedSocket.data.player?.id === playerId) {
          connectedSocket.emit('player:win', {
            name: winningGuess.name,
            points: newScore,
            duration: 10000
          });
        }
      }

      pub();
    } catch (error) {
      console.error('ERREUR SCORE:', error);
      socket.emit('notice', 'Erreur lors de la sauvegarde du score.');
    }
  });

  // CHRONOMETRE
  socket.on('host:startTimer', seconds => {
    if (!requireHost(socket)) return;
    startTimer(seconds);
  });

  socket.on('host:stopTimer', () => {
    if (!requireHost(socket)) return;
    stopTimer();
    io.emit('timer:stopped');
    pub();
  });

  // MODE DE JEU
  socket.on('host:setMode', mode => {
    if (!requireHost(socket)) return;

    const allowed = ['blindtest', 'quiz', 'artist', 'decade', 'challenge'];
    if (!allowed.includes(mode)) return;

    state.gameMode = mode;
    pub();
  });

  // LUMIERES
  socket.on('host:lights', enabled => {
    if (!requireHost(socket)) return;
    state.lights = Boolean(enabled);
    io.emit('lights:change', state.lights);
    pub();
  });

  socket.on('host:party', () => {
    if (!requireHost(socket)) return;
    io.emit('party:effect');
  });

  // MANCHE SUIVANTE
  socket.on('host:next', () => {
    if (!requireHost(socket)) return;

    stopTimer();
    state.round++;
    state.answer = '';
    state.revealed = false;
    state.guesses = [];
    io.emit('timer:stopped');
    pub();
  });

  // NOUVELLE PARTIE
  socket.on('host:newGame', async () => {
    if (!requireHost(socket)) return;

    try {
      stopTimer();

      const { error: guessError } = await supabase
        .from('guesses')
        .delete()
        .neq('id', '00000000-0000-0000-0000-000000000000');
      if (guessError) throw guessError;

      const { error: playerError } = await supabase
        .from('players')
        .delete()
        .neq('id', '00000000-0000-0000-0000-000000000000');
      if (playerError) throw playerError;

      const { error: teamError } = await supabase
        .from('teams')
        .delete()
        .neq('id', '00000000-0000-0000-0000-000000000000');
      if (teamError) throw teamError;

      state.teams = [];
      state.players = [];
      state.guesses = [];
      state.round = 1;
      state.answer = '';
      state.revealed = false;
      state.musicName = '';
      state.gameMode = 'blindtest';
      state.lights = true;
      state.timer = { running: false, duration: 60, endsAt: null };

      scoredGuesses.clear();
      usedPlayerRounds.clear();

      for (const s of io.sockets.sockets.values()) {
        delete s.data.player;
      }

      io.emit('timer:stopped');
      pub();
      io.emit('notice', 'Nouvelle partie prête !');
      io.emit('party:effect');
    } catch (error) {
      console.error('ERREUR NOUVELLE PARTIE:', error);
      socket.emit('notice', 'Erreur lors de la remise à zéro.');
    }
  });

  // NOM DE LA MUSIQUE
  socket.on('host:music', name => {
    if (!requireHost(socket)) return;
    state.musicName = String(name || '').slice(0, 100);
    pub();
  });

  socket.on('disconnect', () => {
    // Le rôle animateur est lié à cette connexion uniquement.
  });
});

async function start() {
  try {
    await loadData();
    const port = process.env.PORT || 3000;

    server.listen(port, '0.0.0.0', () => {
      console.log('AT PARTY en ligne sur le port ' + port);
      console.log('Connexion Supabase OK');
    });
  } catch (error) {
    console.error('ERREUR SUPABASE AU DEMARRAGE:', error);
    process.exit(1);
  }
}

start();
