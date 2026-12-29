
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const crypto = require('crypto');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const ROOM_PINS = {
  salle1: process.env.HOST_PIN,
  salle2: process.env.HOST_PIN_2
};

if (!SUPABASE_URL || !SUPABASE_KEY || !ROOM_PINS.salle1 || !ROOM_PINS.salle2) {
  throw new Error('Variables Supabase ou PIN manquantes.');
}

for (const [room, pin] of Object.entries(ROOM_PINS)) {
  if (!/^\d{6,12}$/.test(pin)) {
    throw new Error(`Le PIN de ${room} doit contenir entre 6 et 12 chiffres.`);
  }
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);
const app = express();
const server = http.createServer(app);
const io = new Server(server, {
  cors: { origin: true, credentials: true }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const rooms = new Map();

function createRoom() {
  return {
    teams: [],
    players: [],
    round: 1,
    answer: '',
    revealed: false,
    guesses: [],
    musicName: '',
    gameMode: 'blindtest',
    lights: true,
    timer: { running: false, duration: 60, endsAt: null },
    timerTimeout: null,
    scoredGuesses: new Set(),
    usedPlayerRounds: new Set()
  };
}

for (const roomId of Object.keys(ROOM_PINS)) {
  rooms.set(roomId, createRoom());
}

function getRoomId(socket) {
  const roomId = String(socket.handshake.query.room || 'salle1').toLowerCase();
  return rooms.has(roomId) ? roomId : null;
}

function isHost(socket) {
  return socket.data.role === 'host';
}

function requireHost(socket) {
  if (isHost(socket)) return true;
  socket.emit('notice', 'Accès animateur requis. Connecte-toi avec ton PIN.');
  return false;
}

function safePinEqual(value, expected) {
  const submitted = Buffer.from(String(value || ''));
  const correct = Buffer.from(expected);

  return submitted.length === correct.length &&
    crypto.timingSafeEqual(submitted, correct);
}

function playerRoundKey(playerId, round) {
  return `${playerId}:${round}`;
}

function publish(roomId) {
  const state = rooms.get(roomId);

  io.to(roomId).emit('state', {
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

function sendState(socket, state) {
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
}

function stopTimer(roomId) {
  const state = rooms.get(roomId);

  if (state.timerTimeout) {
    clearTimeout(state.timerTimeout);
  }

  state.timerTimeout = null;
  state.timer.running = false;
  state.timer.endsAt = null;
}

function startTimer(roomId, seconds) {
  const state = rooms.get(roomId);

  stopTimer(roomId);

  const duration = Math.max(5, Math.min(600, Number(seconds) || 60));

  state.timer = {
    running: true,
    duration,
    endsAt: Date.now() + duration * 1000
  };

  state.timerTimeout = setTimeout(() => {
    state.timer.running = false;
    state.timer.endsAt = null;
    state.timerTimeout = null;

    io.to(roomId).emit('timer:finished');
    publish(roomId);
  }, duration * 1000);

  io.to(roomId).emit('timer:started', state.timer);
  publish(roomId);
}

async function loadRoom(roomId) {
  const [teamResult, playerResult, guessResult] = await Promise.all([
    supabase.from('teams').select('*').eq('room_id', roomId),
    supabase.from('players').select('*').eq('room_id', roomId),
    supabase.from('guesses').select('*').eq('room_id', roomId)
  ]);

  if (teamResult.error) throw teamResult.error;
  if (playerResult.error) throw playerResult.error;
  if (guessResult.error) throw guessResult.error;

  const state = rooms.get(roomId);

  state.teams = (teamResult.data || []).map(team => ({
    id: team.id,
    name: team.name,
    score: Number(team.score) || 0
  }));

  state.players = (playerResult.data || []).map(player => {
    const team = state.teams.find(t => t.id === player.team_id);

    return {
      id: player.id,
      name: player.name,
      team: team ? team.name : '',
      team_id: player.team_id
    };
  });

  const guesses = guessResult.data || [];

  state.round = Math.max(
    1,
    ...guesses.map(guess => Number(guess.round) || 1)
  );

  state.guesses = guesses.map(guess => {
    const player = state.players.find(p => p.id === guess.player_id);
    const team = state.teams.find(t => t.id === guess.team_id);

    state.usedPlayerRounds.add(
      playerRoundKey(guess.player_id, Number(guess.round))
    );

    return {
      id: guess.id,
      playerId: guess.player_id,
      name: player ? player.name : 'Joueur',
      team: team ? team.name : '',
      guess: guess.guess,
      round: Number(guess.round)
    };
  });

  console.log(`Données chargées pour ${roomId}.`);
}

io.on('connection', socket => {
  const roomId = getRoomId(socket);

  if (!roomId) {
    socket.emit('notice', 'Salle inconnue.');
    socket.disconnect(true);
    return;
  }

  const state = rooms.get(roomId);

  // IDENTIFICATION DE LA SALLE DES LA CONNEXION
  socket.data.roomId = roomId;
  socket.data.role = 'player';

  socket.join(roomId);
  sendState(socket, state);

  // CONNEXION ANIMATEUR
  socket.on('host:login', pin => {
    if (!safePinEqual(pin, ROOM_PINS[roomId])) {
      socket.emit('host:auth', {
        ok: false,
        message: 'Code PIN incorrect.'
      });
      return;
    }

    socket.data.role = 'host';

    socket.emit('host:auth', {
      ok: true,
      message: 'Connexion animateur réussie.'
    });
  });

  socket.on('host:logout', () => {
    socket.data.role = 'player';

    socket.emit('host:auth', {
      ok: false,
      message: 'Déconnexion animateur.'
    });
  });

  // CREER UNE EQUIPE
  socket.on('host:addTeam', async name => {
    if (!requireHost(socket)) return;

    try {
      name = String(name || '').trim().slice(0, 40);
      if (!name) return;

      if (state.teams.some(t =>
        t.name.toLowerCase() === name.toLowerCase()
      )) {
        socket.emit('notice', 'Cette équipe existe déjà.');
        return;
      }

      const { data, error } = await supabase
        .from('teams')
        .insert({
          name,
          score: 0,
          room_id: roomId
        })
        .select()
        .single();

      if (error) throw error;

      state.teams.push({
        id: data.id,
        name: data.name,
        score: data.score
      });

      publish(roomId);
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

      if (state.players.some(p =>
        p.name.toLowerCase() === name.toLowerCase()
      )) {
        socket.emit('notice', 'Ce prénom est déjà utilisé.');
        return;
      }

      const { data: player, error } = await supabase
        .from('players')
        .insert({
          name,
          team_id: team.id,
          room_id: roomId
        })
        .select()
        .single();

      if (error) throw error;

      const newPlayer = {
        id: player.id,
        name,
        team: team.name,
        team_id: team.id
      };

      state.players.push(newPlayer);
      socket.data.player = newPlayer;

      socket.emit('notice', 'Bienvenue ' + name + ' !');
      publish(roomId);
    } catch (error) {
      console.error('ERREUR JOUEUR:', error);
      socket.emit('notice', 'Erreur lors de l’inscription du joueur.');
    }
  });

  // REPONSE JOUEUR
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

      if (state.usedPlayerRounds.has(key)) {
        socket.emit('notice', 'Tu as déjà envoyé une réponse pour cette manche.');
        return;
      }

      guess = String(guess || '').trim().slice(0, 120);
      if (!guess) return;

      state.usedPlayerRounds.add(key);

      const { data, error } = await supabase
        .from('guesses')
        .insert({
          player_id: player.id,
          team_id: player.team_id,
          guess,
          round: state.round,
          room_id: roomId
        })
        .select()
        .single();

      if (error) {
        state.usedPlayerRounds.delete(key);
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
      publish(roomId);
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

    publish(roomId);
  });

  socket.on('host:reveal', () => {
    if (!requireHost(socket)) return;

    state.revealed = true;
    publish(roomId);
  });

  socket.on('host:hide', () => {
    if (!requireHost(socket)) return;

    state.revealed = false;
    publish(roomId);
  });

  // ATTRIBUTION DES POINTS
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

      if (state.scoredGuesses.has(guessKey)) {
        socket.emit('notice', 'Cette réponse a déjà été récompensée.');
        return;
      }

      const newScore = Number(team.score || 0) + 1;

      const { error } = await supabase
        .from('teams')
        .update({ score: newScore })
        .eq('id', team.id)
        .eq('room_id', roomId);

      if (error) throw error;

      state.scoredGuesses.add(guessKey);
      team.score = newScore;

      for (const connectedSocket of io.sockets.sockets.values()) {
        if (
          connectedSocket.data.player?.id === playerId &&
          connectedSocket.data.roomId === roomId
        ) {
          connectedSocket.emit('player:win', {
            name: winningGuess.name,
            points: newScore,
            duration: 10000
          });
        }
      }

      publish(roomId);
    } catch (error) {
      console.error('ERREUR SCORE:', error);
      socket.emit('notice', 'Erreur lors de la sauvegarde du score.');
    }
  });

  // CHRONOMETRE
  socket.on('host:startTimer', seconds => {
    if (!requireHost(socket)) return;
    startTimer(roomId, seconds);
  });

  socket.on('host:stopTimer', () => {
    if (!requireHost(socket)) return;

    stopTimer(roomId);
    io.to(roomId).emit('timer:stopped');
    publish(roomId);
  });

  // MODE DE JEU
  socket.on('host:setMode', mode => {
    if (!requireHost(socket)) return;

    const allowed = ['blindtest', 'quiz', 'artist', 'decade', 'challenge'];
    if (!allowed.includes(mode)) return;

    state.gameMode = mode;
    publish(roomId);
  });

  // LUMIERES
  socket.on('host:lights', enabled => {
    if (!requireHost(socket)) return;

    state.lights = Boolean(enabled);
    io.to(roomId).emit('lights:change', state.lights);
    publish(roomId);
  });

  socket.on('host:party', () => {
    if (!requireHost(socket)) return;
    io.to(roomId).emit('party:effect');
  });

  // MANCHE SUIVANTE
  socket.on('host:next', () => {
    if (!requireHost(socket)) return;

    stopTimer(roomId);

    state.round++;
    state.answer = '';
    state.revealed = false;
    state.guesses = [];

    io.to(roomId).emit('timer:stopped');
    publish(roomId);
  });

  // NOUVELLE PARTIE : UNIQUEMENT CETTE SALLE
  socket.on('host:newGame', async () => {
    if (!requireHost(socket)) return;

    try {
      stopTimer(roomId);

      for (const table of ['guesses', 'players', 'teams']) {
        const { error } = await supabase
          .from(table)
          .delete()
          .eq('room_id', roomId);

        if (error) throw error;
      }

      state.teams = [];
      state.players = [];
      state.guesses = [];
      state.round = 1;
      state.answer = '';
      state.revealed = false;
      state.musicName = '';
      state.gameMode = 'blindtest';
      state.lights = true;
      state.timer = {
        running: false,
        duration: 60,
        endsAt: null
      };

      state.scoredGuesses.clear();
      state.usedPlayerRounds.clear();

      for (const connectedSocket of io.sockets.sockets.values()) {
        if (connectedSocket.data.roomId === roomId) {
          delete connectedSocket.data.player;
        }
      }

      io.to(roomId).emit('timer:stopped');
      publish(roomId);
      io.to(roomId).emit('notice', 'Nouvelle partie prête !');
      io.to(roomId).emit('party:effect');
    } catch (error) {
      console.error('ERREUR NOUVELLE PARTIE:', error);
      socket.emit('notice', 'Erreur lors de la remise à zéro.');
    }
  });

  // NOM DE LA MUSIQUE
  socket.on('host:music', name => {
    if (!requireHost(socket)) return;

    state.musicName = String(name || '').slice(0, 100);
    publish(roomId);
  });
});

async function start() {
  try {
    await Promise.all(
      [...rooms.keys()].map(roomId => loadRoom(roomId))
    );

    const port = process.env.PORT || 3000;

    server.listen(port, '0.0.0.0', () => {
      console.log('AT PARTY en ligne sur le port ' + port);
      console.log('Deux salles indépendantes chargées.');
    });
  } catch (error) {
    console.error('ERREUR SUPABASE AU DEMARRAGE:', error);
    process.exit(1);
  }
}

start();
