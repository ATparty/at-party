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
  throw new Error('Variables manquantes : SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, HOST_PIN ou HOST_PIN_2');
}

for (const [roomId, pin] of Object.entries(ROOM_PINS)) {
  if (!/^\d{6,12}$/.test(pin)) {
    throw new Error(`Le PIN de ${roomId} doit contenir entre 6 et 12 chiffres.`);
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

function defaultEffects() {
  return {
    projectors: false,
    strobe: false,
    lasers: false,
    leds: false,
    spots: false,
    flash: false,
    rainbow: false,
    automatic: false
  };
}

function makeRoom() {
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
    smoke: false,
    fog: false,
    show: false,
    effects: defaultEffects(),

    timer: {
      running: false,
      duration: 60,
      endsAt: null
    },

    timerTimeout: null,
    scoredGuesses: new Set(),
    usedPlayerRounds: new Set()
  };
}

for (const id of Object.keys(ROOM_PINS)) {
  rooms.set(id, makeRoom());
}

function roomOf(socket) {
  const requested = String(
    socket.handshake.query.room || 'salle1'
  ).toLowerCase();

  return rooms.has(requested) ? requested : null;
}

function playerRoundKey(playerId, round) {
  return `${playerId}:${round}`;
}

function safePinEqual(value, expected) {
  const submitted = Buffer.from(String(value || ''));
  const correct = Buffer.from(expected);

  return submitted.length === correct.length &&
    crypto.timingSafeEqual(submitted, correct);
}

function pub(roomId) {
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
    smoke: state.smoke,
    fog: state.fog,
    show: state.show,
    effects: state.effects,

    timer: state.timer
  });
}

function pubToSocket(socket, state) {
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
    smoke: state.smoke,
    fog: state.fog,
    show: state.show,
    effects: state.effects,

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

  const duration = Math.max(
    5,
    Math.min(600, Number(seconds) || 60)
  );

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
    pub(roomId);
  }, duration * 1000);

  io.to(roomId).emit('timer:started', state.timer);
  pub(roomId);
}

async function loadRoom(roomId) {
  const [teamResult, playerResult, guessResult] = await Promise.all([
    supabase.from('teams')
      .select('*')
      .eq('room_id', roomId),

    supabase.from('players')
      .select('*')
      .eq('room_id', roomId),

    supabase.from('guesses')
      .select('*')
      .eq('room_id', roomId)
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
    const team = state.teams.find(
      item => item.id === player.team_id
    );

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
    const player = state.players.find(
      item => item.id === guess.player_id
    );

    const team = state.teams.find(
      item => item.id === guess.team_id
    );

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

  console.log(`Données Supabase chargées pour ${roomId}.`);
}

io.on('connection', socket => {
  const roomId = roomOf(socket);

  if (!roomId) {
    socket.emit(
      'notice',
      'Salle inconnue. Utilise salle1 ou salle2.'
    );
    socket.disconnect(true);
    return;
  }

  const state = rooms.get(roomId);

  socket.join(roomId);
  socket.data.role = 'player';

  pubToSocket(socket, state);

  function isHost() {
    return socket.data.role === 'host';
  }

  function requireHost() {
    if (isHost()) return true;

    socket.emit(
      'notice',
      'Accès animateur requis. Connecte-toi avec ton PIN.'
    );

    return false;
  }

  /* CONNEXION ANIMATEUR */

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

  /* EQUIPES */

  socket.on('host:addTeam', async name => {
    if (!requireHost()) return;

    try {
      name = String(name || '').trim().slice(0, 40);

      if (!name) return;

      if (state.teams.some(
        team => team.name.toLowerCase() === name.toLowerCase()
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

      pub(roomId);

    } catch (error) {
      console.error('ERREUR EQUIPE:', error);
      socket.emit(
        'notice',
        'Erreur lors de la création de l’équipe.'
      );
    }
  });

  /* INSCRIPTION JOUEUR */

  socket.on('player:join', async data => {
    try {
      if (socket.data.player) {
        socket.emit('notice', 'Tu es déjà inscrit.');
        return;
      }

      const name = String(data?.name || '')
        .trim()
        .slice(0, 40);

      const teamName = String(data?.team || '').trim();

      const team = state.teams.find(
        item => item.name === teamName
      );

      if (!name || !team) {
        socket.emit(
          'notice',
          'Choisis un prénom et une équipe existante.'
        );
        return;
      }

      if (state.players.some(
        player => player.name.toLowerCase() === name.toLowerCase()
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

      state.players.push({
        id: player.id,
        name,
        team: team.name,
        team_id: team.id
      });

      socket.data.player = {
        id: player.id,
        name,
        team: team.name,
        team_id: team.id
      };

      socket.emit('notice', 'Bienvenue ' + name + ' !');

      pub(roomId);

    } catch (error) {
      console.error('ERREUR JOUEUR:', error);
      socket.emit(
        'notice',
        'Erreur lors de l’inscription du joueur.'
      );
    }
  });

  /* REPONSES DES JOUEURS */

  socket.on('player:guess', async guess => {
    try {
      const player = socket.data.player;

      if (!player) {
        socket.emit(
          'notice',
          'Rejoins une équipe avant de répondre.'
        );
        return;
      }

      if (
        state.timer.running &&
        Date.now() >= state.timer.endsAt
      ) {
        socket.emit('notice', 'Le temps est écoulé !');
        return;
      }

      const key = playerRoundKey(player.id, state.round);

      if (state.usedPlayerRounds.has(key)) {
        socket.emit(
          'notice',
          'Tu as déjà envoyé une réponse pour cette manche.'
        );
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

      socket.emit(
        'notice',
        'Réponse envoyée à l’animateur !'
      );

      pub(roomId);

    } catch (error) {
      console.error('ERREUR REPONSE:', error);
      socket.emit(
        'notice',
        'Erreur lors de l’enregistrement de la réponse.'
      );
    }
  });

  /* REPONSE OFFICIELLE */

  socket.on('host:setAnswer', answer => {
    if (!requireHost()) return;

    state.answer = String(answer || '')
      .trim()
      .slice(0, 120);

    state.revealed = false;

    pub(roomId);
  });

  socket.on('host:reveal', () => {
    if (!requireHost()) return;

    state.revealed = true;
    pub(roomId);
  });

  socket.on('host:hide', () => {
    if (!requireHost()) return;

    state.revealed = false;
    pub(roomId);
  });

  /* ATTRIBUTION DES POINTS */

  socket.on('host:score', async data => {
    if (!requireHost()) return;

    try {
      const teamName = String(data?.teamName || '');
      const playerId = String(data?.playerId || '');

      const team = state.teams.find(
        item => item.name === teamName
      );

      const winningGuess = state.guesses.find(guess =>
        guess.playerId === playerId &&
        guess.team === teamName &&
        Number(guess.round) === Number(state.round)
      );

      if (!team || !winningGuess) {
        socket.emit(
          'notice',
          'Réponse ou équipe introuvable.'
        );
        return;
      }

      const guessKey = String(winningGuess.id);

      if (state.scoredGuesses.has(guessKey)) {
        socket.emit(
          'notice',
          'Cette réponse a déjà été récompensée.'
        );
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
          connectedSocket.handshake.query.room === roomId
        ) {
          connectedSocket.emit('player:win', {
            name: winningGuess.name,
            points: newScore,
            duration: 10000
          });
        }
      }

      pub(roomId);

    } catch (error) {
      console.error('ERREUR SCORE:', error);
      socket.emit(
        'notice',
        'Erreur lors de la sauvegarde du score.'
      );
    }
  });

  /* CHRONOMETRE */

  socket.on('host:startTimer', seconds => {
    if (!requireHost()) return;

    startTimer(roomId, seconds);
  });

  socket.on('host:stopTimer', () => {
    if (!requireHost()) return;

    stopTimer(roomId);

    io.to(roomId).emit('timer:stopped');

    pub(roomId);
  });

  /* MODE DE JEU */

  socket.on('host:setMode', mode => {
    if (!requireHost()) return;

    if (![
      'blindtest',
      'quiz',
      'artist',
      'decade',
      'challenge'
    ].includes(mode)) return;

    state.gameMode = mode;

    pub(roomId);
  });

  /* LUMIERES GENERALES */

  socket.on('host:lights', enabled => {
    if (!requireHost()) return;

    state.lights = Boolean(enabled);

    io.to(roomId).emit(
      'lights:change',
      state.lights
    );

    pub(roomId);
  });

  /* HUIT EFFETS LUMINEUX INDEPENDANTS */

  socket.on('host:lightEffect', data => {
    if (!requireHost()) return;

    const allowed = [
      'projectors',
      'strobe',
      'lasers',
      'leds',
      'spots',
      'flash',
      'rainbow',
      'automatic'
    ];

    const name = String(data?.name || '');

    if (!allowed.includes(name)) return;

    state.effects[name] = Boolean(data.enabled);

    pub(roomId);
  });

  /* FUMEE */

  socket.on('host:smoke', enabled => {
    if (!requireHost()) return;

    state.smoke = Boolean(enabled);

    io.to(roomId).emit(
      'smoke:change',
      state.smoke
    );

    pub(roomId);
  });

  /* BROUILLARD */

  socket.on('host:fog', enabled => {
    if (!requireHost()) return;

    state.fog = Boolean(enabled);

    pub(roomId);
  });

  /* SHOW DJ */

  socket.on('host:show', enabled => {
    if (!requireHost()) return;

    state.show = Boolean(enabled);
    state.lights = state.show;
    state.smoke = state.show;
    state.fog = state.show;

    for (const name of Object.keys(state.effects)) {
      state.effects[name] = state.show;
    }

    pub(roomId);
  });

  /* EFFET DE FETE */

  socket.on('host:party', () => {
    if (!requireHost()) return;

    io.to(roomId).emit('party:effect');
  });

  /* MANCHE SUIVANTE */

  socket.on('host:next', () => {
    if (!requireHost()) return;

    stopTimer(roomId);

    state.round++;
    state.answer = '';
    state.revealed = false;
    state.guesses = [];

    io.to(roomId).emit('timer:stopped');

    pub(roomId);
  });

  /* NOUVELLE PARTIE */

  socket.on('host:newGame', async () => {
    if (!requireHost()) return;

    try {
      stopTimer(roomId);

      for (const table of [
        'guesses',
        'players',
        'teams'
      ]) {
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
      state.smoke = false;
      state.fog = false;
      state.show = false;
      state.effects = defaultEffects();

      state.timer = {
        running: false,
        duration: 60,
        endsAt: null
      };

      state.scoredGuesses.clear();
      state.usedPlayerRounds.clear();

      for (const connectedSocket of io.sockets.sockets.values()) {
        if (
          connectedSocket.handshake.query.room === roomId
        ) {
          delete connectedSocket.data.player;
        }
      }

      io.to(roomId).emit('timer:stopped');

      pub(roomId);

      io.to(roomId).emit(
        'notice',
        'Nouvelle partie prête !'
      );

      io.to(roomId).emit('party:effect');

    } catch (error) {
      console.error('ERREUR NOUVELLE PARTIE:', error);

      socket.emit(
        'notice',
        'Erreur lors de la remise à zéro.'
      );
    }
  });

  /* NOM DE LA MUSIQUE */

  socket.on('host:music', name => {
    if (!requireHost()) return;

    state.musicName = String(name || '').slice(0, 100);

    pub(roomId);
  });
});

/* DEMARRAGE */

async function start() {
  try {
    await Promise.all(
      [...rooms.keys()].map(loadRoom)
    );

    const port = process.env.PORT || 3000;

    server.listen(port, '0.0.0.0', () => {
      console.log(
        'AT PARTY en ligne sur le port ' + port
      );

      console.log(
        'Deux salles indépendantes chargées. Connexion Supabase OK'
      );
    });

  } catch (error) {
    console.error(
      'ERREUR SUPABASE AU DEMARRAGE:',
      error
    );

    process.exit(1);
  }
}

start();
