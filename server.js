
const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const path = require('path');
const { createClient } = require('@supabase/supabase-js');

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

if (!SUPABASE_URL || !SUPABASE_KEY) {
  throw new Error('Variables Supabase manquantes sur Render');
}

const supabase = createClient(SUPABASE_URL, SUPABASE_KEY);

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(path.join(__dirname, 'public')));

app.get('/', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});

const state = {
  teams: [],
  players: [],
  round: 1,
  answer: '',
  revealed: false,
  guesses: [],
  musicName: ''
};

function pub() {
  io.emit('state', {
    teams: state.teams,
    players: state.players,
    round: state.round,
    revealed: state.revealed,
    answer: state.revealed ? state.answer : '',
    guesses: state.guesses,
    musicName: state.musicName
  });
}

async function loadData() {
  const { data: teams, error: teamError } =
    await supabase.from('teams').select('*');

  if (teamError) throw teamError;

  const { data: players, error: playerError } =
    await supabase.from('players').select('*');

  if (playerError) throw playerError;

  const { data: guesses, error: guessError } =
    await supabase.from('guesses').select('*');

  if (guessError) throw guessError;

  state.teams = teams.map(t => ({
    id: t.id,
    name: t.name,
    score: t.score
  }));

  state.players = players.map(p => {
    const team = state.teams.find(t => t.id === p.team_id);
    return {
      id: p.id,
      name: p.name,
      team: team ? team.name : ''
    };
  });

  state.round = Math.max(
    1,
    ...guesses.map(g => Number(g.round) || 1)
  );

  state.guesses = guesses.map(g => {
    const player = state.players.find(p => p.id === g.player_id);
    const team = state.teams.find(t => t.id === g.team_id);

    return {
      playerId: g.player_id,
      name: player ? player.name : 'Joueur',
      team: team ? team.name : '',
      guess: g.guess,
      round: g.round
    };
  });

  console.log('SUPABASE : données chargées');
}

io.on('connection', socket => {
  socket.emit('state', {
    teams: state.teams,
    players: state.players,
    round: state.round,
    revealed: state.revealed,
    answer: state.revealed ? state.answer : '',
    guesses: state.guesses,
    musicName: state.musicName
  });

  // CREER UNE EQUIPE
  socket.on('host:addTeam', async name => {
    try {
      name = String(name || '').trim().slice(0, 40);
      if (!name) return;

      if (state.teams.some(t =>
        t.name.toLowerCase() === name.toLowerCase()
      )) return;

      const { data, error } = await supabase
        .from('teams')
        .insert({ name, score: 0 })
        .select()
        .single();

      if (error) throw error;

      state.teams.push({
        id: data.id,
        name: data.name,
        score: data.score
      });

      pub();
    } catch (error) {
      console.error('ERREUR EQUIPE:', error.message);
      socket.emit('notice', 'Erreur lors de la création de l’équipe.');
    }
  });

  // REJOINDRE UNE EQUIPE
  socket.on('player:join', async data => {
    try {
      const name = String(data?.name || '').trim().slice(0, 40);
      const teamName = String(data?.team || '').trim();

      const team = state.teams.find(t => t.name === teamName);

      if (!name || !team) {
        return socket.emit('notice',
          'Choisis un prénom et une équipe existante.');
      }

      if (state.players.some(p =>
        p.name.toLowerCase() === name.toLowerCase()
      )) {
        return socket.emit('notice',
          'Ce prénom est déjà utilisé.');
      }

      const { data: player, error } = await supabase
        .from('players')
        .insert({
          name,
          team_id: team.id
        })
        .select()
        .single();

      if (error) throw error;

      const newPlayer = {
        id: player.id,
        name,
        team: team.name
      };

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
      console.error('ERREUR JOUEUR:', error.message);
      socket.emit('notice',
        'Erreur lors de l’inscription du joueur.');
    }
  });

  // ENVOYER UNE REPONSE
  socket.on('player:guess', async guess => {
    try {
      if (!socket.data.player) {
        return socket.emit('notice',
          'Rejoins une équipe avant de répondre.');
      }

      guess = String(guess || '').trim().slice(0, 120);
      if (!guess) return;

      const player = socket.data.player;

      const { error } = await supabase
        .from('guesses')
        .insert({
          player_id: player.id,
          team_id: player.team_id,
          guess: guess,
          round: state.round
        });

      if (error) throw error;

      state.guesses.push({
        playerId: player.id,
        name: player.name,
        team: player.team,
        guess,
        round: state.round
      });

      console.log('REPONSE ENREGISTREE :', player.name, guess);

      socket.emit('notice',
        'Réponse envoyée à l’animateur !');

      pub();

    } catch (error) {
      console.error('ERREUR REPONSE:', error.message);
      socket.emit('notice',
        'Erreur lors de l’enregistrement de la réponse.');
    }
  });

  // REPONSE CORRECTE
  socket.on('host:setAnswer', answer => {
    state.answer = String(answer || '').trim().slice(0, 120);
    state.revealed = false;
    pub();
  });

  socket.on('host:reveal', () => {
    state.revealed = true;
    pub();
  });

  socket.on('host:hide', () => {
    state.revealed = false;
    pub();
  });

  // AJOUTER UN POINT ET DECLENCHER LE SPECTACLE
  socket.on('host:score', async data => {
    try {
      const teamName = typeof data === 'string'
        ? data
        : String(data?.teamName || '');

      const playerId = typeof data === 'object'
        ? String(data?.playerId || '')
        : '';

      const team = state.teams.find(t => t.name === teamName);
      if (!team) return;

      // Vérifier que le joueur a bien répondu dans cette équipe
      const winningGuess = playerId
        ? state.guesses.find(g =>
            g.playerId === playerId &&
            g.team === teamName &&
            Number(g.round) === Number(state.round)
          )
        : null;

      if (!winningGuess) {
        socket.emit('notice',
          'Impossible de trouver le joueur à récompenser.');
        return;
      }

      const newScore = Number(team.score || 0) + 1;

      const { error } = await supabase
        .from('teams')
        .update({ score: newScore })
        .eq('id', team.id);

      if (error) throw error;

      team.score = newScore;

      // Informer uniquement le téléphone du joueur récompensé
      for (const [socketId, connectedSocket] of io.sockets.sockets) {
        if (
          connectedSocket.data.player &&
          connectedSocket.data.player.id === playerId
        ) {
          connectedSocket.emit('player:win', {
            name: winningGuess.name,
            points: newScore,
            duration: 10000
          });
        }
      }

      console.log(
        'POINT ATTRIBUE :',
        winningGuess.name,
        '+1 point pour',
        teamName
      );

      pub();

    } catch (error) {
      console.error('ERREUR SCORE:', error.message);
      socket.emit('notice', 'Erreur lors de la sauvegarde du score.');
    }
  });

  // NOUVELLE MANCHE
  socket.on('host:next', () => {
    state.round++;
    state.answer = '';
    state.revealed = false;
    state.guesses = [];
    pub();
  });

  // NOUVELLE PARTIE
  socket.on('host:newGame', async () => {
    try {
      console.log('NOUVELLE PARTIE : remise à zéro');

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

      io.sockets.sockets.forEach(s => {
        delete s.data.player;
      });

      pub();

      socket.emit('notice', 'Nouvelle partie prête !');

      console.log('NOUVELLE PARTIE TERMINEE');

    } catch (error) {
      console.error('ERREUR NOUVELLE PARTIE:', error);
      socket.emit('notice',
        'Erreur lors de la remise à zéro.');
    }
  });

  // MUSIQUE
  socket.on('host:music', name => {
    state.musicName = String(name || '').slice(0, 100);
    pub();
  });
});

// DEMARRAGE
async function start() {
  try {
    await loadData();

    const port = process.env.PORT || 3000;

    server.listen(port, '0.0.0.0', () => {
      console.log('AT PARTY en ligne sur port ' + port);
      console.log('Connexion Supabase OK');
      console.log('Les données sont conservées au redémarrage.');
    });

  } catch (error) {
    console.error('ERREUR SUPABASE AU DEMARRAGE:', error);
    process.exit(1);
  }
}

start();


