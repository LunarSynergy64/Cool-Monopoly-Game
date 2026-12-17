// ================================================================
// Monopoly + Flip 7 — multiplayer server
//
// This file owns the ONE true copy of every room's game state, for
// either game a room can be — see room.gameType. Browsers never run
// game logic themselves — they send an {type, args} action, this
// server runs the same functions from game-logic.js (Monopoly) or
// flip7-logic.js (Flip 7) — the exact rules code, unchanged from the
// solo version — then broadcasts the new state to everyone in the room.
//
// To update the RULES: edit game-logic.js or flip7-logic.js, restart
// this server. To update the LOOK/LAYOUT: edit public/index.html,
// just refresh the browser (no server restart needed for that half).
// ================================================================

const express = require('express');
const http = require('http');
const crypto = require('crypto');
const { Server } = require('socket.io');
const gameLogic = require('./game-logic');
const flip7Logic = require('./flip7-logic');
const bot = require('./bot');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

app.use(express.static(__dirname + '/public'));

// Every server-side log line goes through this so Render's log viewer
// (or any other host) shows a consistent, greppable [tag] prefix plus a
// millisecond timestamp — the timestamp matters for lining up server
// events against client-side console logs (see public/index.html's own
// clientLog) when chasing a timing/race-condition bug, since Render's own
// log timestamps and a browser's devtools clock aren't the same clock.
function serverLog(tag, ...args){
  console.log(`[${new Date().toISOString()}] [${tag}]`, ...args);
}

// Node's own default handling for these is a bare, untagged stack dump to
// stderr (uncaughtException even crashes the whole process, taking down
// every room's in-memory state with it) — neither shows up cleanly next
// to the rest of the tagged log stream, and a crash-and-restart on a
// shared long-running server is exactly the kind of thing that's silently
// eaten every room's state before anyone's had a chance to read why.
// Logging first (with the full stack) means the cause survives even if
// the process exits right after.
process.on('uncaughtException', (err) => {
  serverLog('FATAL', 'uncaughtException —', err && err.stack || err);
});
process.on('unhandledRejection', (reason) => {
  serverLog('FATAL', 'unhandledRejection —', reason && reason.stack || reason);
});

// How long a player can go without acting before they're auto-forfeited,
// and how often rooms are swept to check. Overridable via env vars so a
// live verification pass can use a short timeout without editing (and
// having to remember to revert) this file.
const AFK_TIMEOUT_MS = parseInt(process.env.AFK_TIMEOUT_MS) || 5 * 60 * 1000;
const AFK_SWEEP_INTERVAL_MS = parseInt(process.env.AFK_SWEEP_INTERVAL_MS) || 30 * 1000;

// rooms[code] = {
//   phase: 'lobby' | 'live',
//   lobby: { hostId, numPlayers, ruleset, players: [{id, name, piece, ready, disconnected}, ...] } | null,
//   state, // gameLogic state — null until the host starts the game
//   seats: [{socketId, reconnectToken}, ...], // index = playerId; socketId is null while disconnected
//   maxPlayers,
//   actionableSince, // ms timestamp — when trackedActingPlayerId became "on the hook"
//   trackedActingPlayerId, // whoever the game is currently waiting on (see whoIsOnTheHook)
// }
// A room starts in 'lobby' (no gameLogic state exists yet) so players can
// join independently, pick a piece, and ready up before the game actually
// begins — see the 'lobbyChoosePiece'/'lobbyToggleReady'/'lobbyStartGame'
// handlers below. Once the host starts it, the room switches to 'live'
// and locks against NEW lobby joins — but see 'rejoin'/'subIntoSeat'/
// 'joinAsNewPlayer' below for how a live room still accepts returning or
// new players (a plain "That game has already started" rejection was the
// old behavior, before reconnect support existed).
const rooms = {};

// Piece ids a bot can be dealt — read off the same public/pieces/<num>-<id>.png
// files the client's PIECE_DEFS is built from, so there's no second list to
// keep in sync when a piece gets added.
const PIECE_IDS = (() => {
  try {
    return fs.readdirSync(path.join(__dirname, 'public', 'pieces'))
      .map(f => (f.match(/^\d+-(.+)\.png$/) || [])[1]).filter(Boolean);
  } catch (e) { return []; }
})();

// ---------- Bots ----------
// Bots are ordinary seats flagged isBot (seat.isBot / lobby player.isBot /
// state.players[i].isBot) with no socket. The brain lives in bot.js; this
// file only decides WHEN a bot gets to act and pushes its move through the
// same processAction() a human's click goes through.
// BOT_DELAY_SCALE shrinks/stretches every bot pause (tests set it near 0).
const BOT_DELAY_SCALE = process.env.BOT_DELAY_SCALE != null ? parseFloat(process.env.BOT_DELAY_SCALE) : 1;
const BOT_ROLL_ACTIONS = new Set(['rollDice', 'rollAgain', 'rollForJailBreak']);

function makeRoomCode(){
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // no I/O, avoids confusion
  let code;
  do {
    code = Array.from({length:4}, () => letters[Math.floor(Math.random()*letters.length)]).join('');
  } while (rooms[code]);
  return code;
}

// A random per-seat secret, handed to the client alongside 'joined' and
// echoed back on 'rejoin' — this (plus the room code, plus knowing your
// own playerId) is what lets a reloaded tab silently reclaim its own
// seat instead of some ordinary code+id guess, casual as that bar is for
// a game played among friends off a shared room code anyway.
function makeReconnectToken(){
  return crypto.randomBytes(16).toString('hex');
}

// Called instead of a flat rejection when someone enters a room code for
// a room that's already live — lists every seat nobody's currently
// connected to (so a new joiner can offer to sub in) plus whether the
// roster still has room to grow past its original size (see addPlayer /
// joinAsNewPlayer).
function sendLiveRoomJoinOptions(socket, code, room){
  const disconnectedSeats = room.seats
    .map((seat, id) => ({ id, name: room.state.players[id].name, piece: room.state.players[id].piece, connected: !!seat.socketId }))
    .filter(s => !s.connected && !(room.seats[s.id] && room.seats[s.id].isBot));
  socket.emit('liveRoomJoinOptions', {
    roomCode: code,
    disconnectedSeats,
    canAddNew: room.state.players.length < 8,
    takenPieces: room.state.players.map(p => p.piece).filter(Boolean),
  });
}

// Whoever the game is actually waiting on right now — the current
// player, unless a trade is pending a response, in which case it's the
// trade's recipient (the proposer already acted; they're not the one
// holding things up). Flip 7 has no trades, but does have its own
// version of this same idea — an action card's target choice can be
// waiting on someone other than state.current (see flip7-logic.js's
// flipThreeQueue), so pendingAction.by takes priority when it's set.
function whoIsOnTheHook(room){
  const state = room.state;
  if(room.gameType === 'flip7') return state.pendingAction ? state.pendingAction.by : state.current;
  return state.pendingTrade ? state.pendingTrade.toId : state.current;
}

function broadcastState(code){
  const room = rooms[code];
  if(!room) return;
  checkGameOver(room);
  if(room.actionableSince != null){
    room.state.afkPlayerId = room.trackedActingPlayerId;
    room.state.afkDeadline = room.actionableSince + AFK_TIMEOUT_MS;
  }
  io.to(code).emit('state', room.state);
  scheduleBots(code);
}

function broadcastLobby(code){
  const room = rooms[code];
  if(!room) return;
  io.to(code).emit('lobbyState', room.lobby);
}

// Shared by the real 'disconnect' event and the deliberate 'leaveRoom'
// action (leaving a lobby you meant to join instead of create, say) —
// same bookkeeping either way: free up the seat, mark that player
// disconnected. A lobby-phase room with nobody left connected to any
// seat gets deleted outright rather than sitting there forever — there's
// no game state at stake yet, so there's nothing worth preserving.
function handleSeatLeave(socket){
  const code = socket.data.roomCode;
  const room = code && rooms[code];
  if(!room) return;
  const playerId = socket.data.playerId;
  const seat = room.seats && room.seats[playerId];
  // Guard against a stale disconnect firing after a faster reconnect
  // (e.g. a quick double-refresh) already claimed this seat with a
  // new socket — only clear it if THIS socket still owns it.
  if(!seat || seat.socketId !== socket.id){
    serverLog('SOCKET', socket.id, 'disconnect ignored — stale (seat already reclaimed by a newer socket)', {code, playerId});
    return;
  }
  seat.socketId = null;
  serverLog('SOCKET', socket.id, 'left seat', {code, playerId, phase: room.phase});

  if(room.phase === 'lobby' && room.lobby){
    const p = room.lobby.players.find(p=>p.id===playerId);
    if(p) p.disconnected = true;
    if(room.seats.every(s => !s.socketId)){
      serverLog('ROOM', code, 'deleted — empty lobby, nobody left connected');
      delete rooms[code];
      return;
    }
    broadcastLobby(code);
  } else if(room.phase === 'live' && room.state){
    const p = room.state.players[playerId];
    if(p){ p.disconnected = true; }
    if(rematchReady(room)){ startRematch(room, code); return; }
    if(p) broadcastState(code);
  }
}

// Actions that require it to be the acting player's own turn
const TURN_GATED = new Set([
  'rollDice','rollAgain','confirmSmallMove','skipRoll','playCard',
  'chooseTeleportDestination','chooseCardTarget','chooseTaxationDestination',
  'chooseSwitchAnyFirst','chooseSwitchAnySecond',
  'flipCoinsForSteal','resolveCoinStealOutcome',
  'takeGoBonusMoney','chooseGoTeleportOption','chooseGoTeleportDestination',
  'chooseTheftTarget','chooseTheftGiveback','flipCoinsForCustom','chooseCustomDiceValues','resolveCustomNoEffect',
  'flipCoinsForSlow','resolveSlowFlipsOutcome',
  'flipCoinsForBonus','chooseSpeedFlipBonus','flipCoinsForCurse','resolveCurseOutcome','distributeCurseLoss',
  'acknowledgeRevealCard',
  'flipCoinsForFlipDraw','resolveFlipDrawOutcome',
  'flipCoinsForDemolisher','demolishHouse','skipDemolisherDestroy',
  'flipCoinsForLottery','resolveLotteryOutcome','chooseLotteryDestination',
  'chooseUpForGrabsProperty','skipUpForGrabs',
  'flipCoinsForBuilder','buildHouseFromBuilder','skipBuilderBuild',
  'chooseDiceCount','chooseGoAnywhereDestination',
  'choosePassByProperty','chooseCardSwitchTheirs','chooseCardSwitchMine',
  'distributeUnoReverseRent','flipCoinsForDriveByCoin','resolveDriveByCoinOutcome',
  'chooseTeleportOtherDestination','assignGiveawayCard',
  'chooseHalfChoosingValue','flipCoinsForGamblingNight','resolveGamblingNightOutcome',
  'performReroll', 'chooseGoAbility', 'chooseLuckyDuckFlips',
  'acknowledgeFreeloProperty',
  'buyProperty','skipBuy','stealMortgagedProperty','skipSteal',
  'buyHouse','sellHouse','placeVampireHouse','mortgageProperty','unmortgageProperty',
  'endTurn','serveJailTurn','rollForJailBreak','useGetOutOfJailFree','officerBreakOutOfJail','proposeTrade',
]);

// Actions that require being the recipient of the pending trade
const TRADE_GATED = new Set(['acceptTrade','declineTrade']);

// Debug actions are never turn-gated, but always forced to target yourself
const DEBUG_ACTIONS = new Set(['debugAddMoney','debugGiveProperty','debugGiveCard','debugGiveAbility']);

// Managing your own hand (discarding) is always available, on anyone's
// turn — never turn-gated, but always forced to target yourself so you
// can't discard someone else's cards.
const SELF_ONLY_ACTIONS = new Set(['discardCard', 'redrawRentThiefCard']);

// The only two actions allowed while a room is paused — always available
// to any active player, always forced to target themselves. Every other
// action type is rejected outright while state.paused is true (see the
// 'action' handler below).
const PAUSE_ACTIONS = new Set(['requestPause', 'voteUnpause']);

// Flip 7's only turn-gated actions — see the 'action' handler's
// isFlip7 branch for how the Monopoly-only sets above (trade/debug/
// self-only/pause) all collapse to EMPTY_ACTION_SET for this game type.
const FLIP7_TURN_GATED = new Set(['hit', 'stay']);
const EMPTY_ACTION_SET = new Set();

// Resolving an action card's target choice isn't gated to state.current
// the way hit/stay are — during a Flip Three chain, whoever's actually
// flipping a nested action card can differ from state.current entirely
// (see flip7-logic.js's flipThreeQueue). The right authority is always
// state.pendingAction.by, checked separately below.
const FLIP7_ACTION_GATED = new Set(['chooseFreezeTarget', 'chooseFlipThreeTarget', 'chooseSecondChanceRecipient']);

// The one place an action actually gets validated and run — used both for
// a human's socket 'action' event AND for a bot's chosen move (see
// runBotStep), so a bot is held to exactly the same turn-gating, pause
// lock and trade/debug rules as any player. `reply(msg)` delivers a
// rejection message to whoever sent it (a human's socket; a no-op for
// bots, whose rejections just get logged). Returns true if the action
// reached the game logic (it may still have been a no-op there).
function processAction(room, code, playerId, type, args, reply){
  args = args || [];
  // Flip 7 has none of Monopoly's trade/debug/self-only/pause concepts
  // yet, so every one of those gate sets is just empty for it — 'hit'
  // and 'stay' are its only turn-gated actions, and anything else
  // (startNextRound) runs ungated, callable by anyone in the room.
  const isFlip7 = room.gameType === 'flip7';
  const logic = isFlip7 ? flip7Logic : gameLogic;
  // Only named gameplay actions may be run. The logic modules also export
  // internals (newGame, setState, forfeitPlayer, addPlayer...) that must never
  // be reachable from a client message — without this check, `logic[type]`
  // would happily run any of them for any player.
  const allowedActions = isFlip7 ? FLIP7_ALLOWED_ACTIONS : MONOPOLY_ALLOWED_ACTIONS;
  if(typeof type !== 'string' || !allowedActions.has(type)){
    serverLog('ACTION', code, `p${playerId}`, 'REJECTED — not an allowed client action', type);
    return false;
  }
  const turnGated = isFlip7 ? FLIP7_TURN_GATED : TURN_GATED;
  const tradeGated = isFlip7 ? EMPTY_ACTION_SET : TRADE_GATED;
  const debugActions = isFlip7 ? EMPTY_ACTION_SET : DEBUG_ACTIONS;
  const selfOnlyActions = isFlip7 ? EMPTY_ACTION_SET : SELF_ONLY_ACTIONS;
  const actionCardGated = isFlip7 ? FLIP7_ACTION_GATED : EMPTY_ACTION_SET;
  serverLog('ACTION', code, `p${playerId} >`, type, args.length ? args : '', `(room was: phase=${room.state.phase} current=p${room.state.current}${room.state.pendingTrade?' pendingTradeTo=p'+room.state.pendingTrade.toId:''}${room.state.paused?' PAUSED':''})`);

  const fn = logic[type];
  if(typeof fn !== 'function'){
    serverLog('ACTION', code, `p${playerId}`, 'REJECTED — unknown action type', type);
    return false;
  }

  logic.setState(room.state);
  const state = logic.getState();

  if(state.gameOver){
    serverLog('ACTION', code, `p${playerId}`, 'REJECTED — game is over', type);
    reply('The game is over.');
    return false;
  }

  if(PAUSE_ACTIONS.has(type)){
    args[0] = playerId; // always target yourself, regardless of what the client sent
  } else if(state.paused){
    serverLog('ACTION', code, `p${playerId}`, 'REJECTED — game is paused', type);
    reply('The game is paused — waiting for everyone to agree to unpause.');
    return false;
  } else {
    if(turnGated.has(type) && playerId !== state.current){
      serverLog('ACTION', code, `p${playerId}`, 'REJECTED — not their turn', {type, actualCurrent: state.current});
      reply("It's not your turn.");
      return false;
    }
    if(tradeGated.has(type)){
      if(!state.pendingTrade || playerId !== state.pendingTrade.toId){
        serverLog('ACTION', code, `p${playerId}`, 'REJECTED — no pending trade for them', type);
        reply('No pending trade for you to respond to.');
        return false;
      }
    }
    if(actionCardGated.has(type)){
      if(!state.pendingAction || playerId !== state.pendingAction.by){
        serverLog('ACTION', code, `p${playerId}`, 'REJECTED — not their action card to resolve', type);
        reply("That's not your card to resolve.");
        return false;
      }
    }
    if(debugActions.has(type)){
      // Enforced here, not just hidden client-side — the ruleset's
      // enableDebugTools is off by default specifically so a public
      // game can't have someone reach for these via devtools even if
      // the UI never shows the button.
      if(!state.ruleset.enableDebugTools){
        serverLog('ACTION', code, `p${playerId}`, 'REJECTED — debug tools disabled', type);
        reply('Debug tools are disabled for this game.');
        return false;
      }
      args[0] = playerId;
    } else if(selfOnlyActions.has(type)){
      args[0] = playerId; // always target yourself, regardless of what the client sent
    }
  }

  const startedAt = Date.now();
  try {
    fn(...args);
  } catch (err) {
    serverLog('ERROR', code, `p${playerId}`, 'threw while running action', type, args, '\n', err.stack || err);
    return false;
  }
  const elapsedMs = Date.now() - startedAt;

  room.state = logic.getState();
  // Post-action summary — the resulting phase/current plus whatever
  // the logic module itself just appended to state.log (every rule
  // function logs a human-readable line there already, e.g. "Alice
  // paid $140 rent to Bob") means this one line shows both the
  // mechanical state transition AND the game-rules-level explanation
  // for it, without duplicating that explanation here by hand.
  serverLog('ACTION', code, `p${playerId} <`, type, `${elapsedMs}ms`, `now: phase=${room.state.phase} current=p${room.state.current}${room.state.pendingTrade?' pendingTradeTo=p'+room.state.pendingTrade.toId:''}${room.state.paused?' PAUSED':''}`, '| log:', room.state.log[room.state.log.length-1]);

  // A pause action that leaves the room unpaused — either the final
  // unanimous vote just landed, or a stray requestPause no-op'd because
  // it was already paused — always gets a fresh AFK grace period.
  // Pausing exists specifically to protect against that timer, so
  // resuming should never inherit a stale countdown. Ordinary actions
  // keep the existing reset-on-change-of-who's-on-the-hook logic; both
  // are skipped entirely while still paused, since the sweep already
  // ignores paused rooms.
  if(PAUSE_ACTIONS.has(type) && !room.state.paused){
    room.trackedActingPlayerId = whoIsOnTheHook(room);
    room.actionableSince = Date.now();
  } else if(!room.state.paused){
    const onTheHook = whoIsOnTheHook(room);
    if(onTheHook !== room.trackedActingPlayerId){
      room.trackedActingPlayerId = onTheHook;
      room.actionableSince = Date.now();
    } else if(playerId === onTheHook){
      room.actionableSince = Date.now();
    }
  }

  broadcastState(code);
  return true;
}

// ---------- Game over / rematch (Monopoly) ----------
// There's no "win" rule in game-logic.js itself — a game is simply over once
// at most one player is left un-bankrupt. broadcastState calls this on every
// state change (the one choke point every change passes through), so
// forfeits, AFK removals and bot-stuck forfeits are all caught the same way.
// state.gameOver then rides along in every broadcast for the client's results
// screen; processAction refuses every further game action.
function checkGameOver(room){
  if(room.gameType !== 'monopoly' || !room.state || room.state.gameOver) return;
  const alive = room.state.players.filter(p => !p.bankrupt);
  if(alive.length > 1) return;
  room.state.paused = false;
  room.state.pausedBy = null;
  room.state.unpauseVotes = [];
  room.state.gameOver = { winnerId: alive.length ? alive[0].id : null, rematchVotes: [] };
  if(room.botTimer){ clearTimeout(room.botTimer); room.botTimer = null; }
  serverLog('ROOM', room.code || '?', 'game over', {winnerId: room.state.gameOver.winnerId});
}

// Humans still connected — the only people a rematch has to wait for.
function connectedHumanIds(room){
  const ids = [];
  room.seats.forEach((st, i) => { if(!st.isBot && st.socketId) ids.push(i); });
  return ids;
}

function rematchReady(room){
  const go = room.state && room.state.gameOver;
  if(!go) return false;
  const humans = connectedHumanIds(room);
  return humans.length > 0 && humans.every(id => go.rematchVotes.includes(id));
}

// Both "play again" and "back to lobby" start a new round with whoever is
// still here: every bot, plus every human with a live connection. Anyone
// who left is dropped (their old reconnect token stops working; they can
// rejoin by room code). Seats are indexed by player id, so the survivors are
// renumbered 0..n-1 and each human is re-sent their new id.
function reseatForNewRound(room, code){
  const old = room.state;
  const keep = old.players.filter(p => room.seats[p.id] && (room.seats[p.id].isBot || room.seats[p.id].socketId));
  const roster = keep.map(p => ({ name: p.name, piece: p.piece, isBot: !!room.seats[p.id].isBot }));
  room.seats = keep.map(p => room.seats[p.id]);
  room.seats.forEach((seat, i) => {
    if(seat.isBot) return;
    const sock = io.sockets.sockets.get(seat.socketId);
    if(!sock) return;
    sock.data.playerId = i;
    sock.emit('joined', { playerId: i, roomCode: code, reconnectToken: seat.reconnectToken, gameType: room.gameType });
  });
  return roster;
}

function clearBotState(room){
  if(room.botTimer){ clearTimeout(room.botTimer); room.botTimer = null; }
  room.botMem = {};
  room.lastBotType = null;
}

function startRematch(room, code){
  const ruleset = room.state.ruleset;
  const roster = reseatForNewRound(room, code);
  gameLogic.setState(null);
  gameLogic.newGame(roster.length, roster.map(r => r.piece), ruleset);
  const st = gameLogic.getState();
  roster.forEach((r, i) => { st.players[i].name = r.name; if(r.isBot) st.players[i].isBot = true; });
  room.state = st;
  room.maxPlayers = roster.length;
  clearBotState(room);
  room.trackedActingPlayerId = whoIsOnTheHook(room);
  room.actionableSince = Date.now();
  serverLog('ROOM', code, 'rematch started', {numPlayers: roster.length, firstToAct: room.trackedActingPlayerId});
  broadcastState(code);
}

function returnRoomToLobby(room, code){
  const n = Math.min(8, Math.max(2, room.state.players.length));
  const ruleset = room.state.ruleset;
  const roster = reseatForNewRound(room, code);
  const hostId = Math.max(0, roster.findIndex(r => !r.isBot));
  room.phase = 'lobby';
  room.state = null;
  clearBotState(room);
  room.trackedActingPlayerId = null;
  room.actionableSince = null;
  room.maxPlayers = n;
  room.lobby = {
    hostId, numPlayers: n, gameType: 'monopoly', ruleset,
    players: roster.map((r, i) => ({ id: i, name: r.name, piece: r.piece, ready: r.isBot, disconnected: false, isBot: r.isBot || undefined })),
  };
  serverLog('ROOM', code, 'returned to lobby after game over', {players: roster.length});
  broadcastLobby(code);
}

// ---------- Bot driver ----------
function humanConnected(room){ return room.seats.some(st => !st.isBot && st.socketId); }

// The bot (if any) the game is currently waiting on. While paused, that's
// any bot that hasn't voted to unpause yet.
function botOnTheHook(room){
  const st = room.state;
  if(st.paused){
    const p = st.players.find(p => !p.bankrupt && room.seats[p.id] && room.seats[p.id].isBot && !st.unpauseVotes.includes(p.id));
    return p ? p.id : null;
  }
  const id = whoIsOnTheHook(room);
  const seat = room.seats[id];
  return seat && seat.isBot ? id : null;
}

function botDelay(room){
  let d = 650 + Math.random() * 900;
  if(room.lastBotType && BOT_ROLL_ACTIONS.has(room.lastBotType)) d += 1800; // let the token finish walking
  if(room.state.phase === 'revealing-card') d += 1400;                       // let people read the card
  return d * BOT_DELAY_SCALE;
}

function scheduleBots(code, delayOverride){
  const room = rooms[code];
  if(!room || room.phase !== 'live' || room.gameType !== 'monopoly' || !room.state || room.botTimer) return;
  if(!humanConnected(room)) return; // nobody watching — don't burn CPU playing against yourself
  if(room.state.gameOver || room.state.players.filter(p => !p.bankrupt).length < 2) return;
  const botId = botOnTheHook(room);
  if(botId == null) return;
  room.botTimer = setTimeout(() => { room.botTimer = null; runBotStep(code, botId); },
    delayOverride != null ? delayOverride : botDelay(room));
}

// Exclude the afk bookkeeping broadcastState stamps on, so "did this action
// change anything?" compares only real game state.
function stateSig(state){
  return JSON.stringify(state, (k, v) => (k === 'afkDeadline' || k === 'afkPlayerId') ? undefined : v);
}

function forfeitStuckBot(room, code, botId, why){
  serverLog('BOT', code, `bot p${botId} is STUCK — forfeiting it so the game can continue`, why, {phase: room.state.phase, current: room.state.current});
  gameLogic.setState(room.state);
  gameLogic.forfeitPlayer(botId);
  room.state = gameLogic.getState();
  room.trackedActingPlayerId = whoIsOnTheHook(room);
  room.actionableSince = Date.now();
  broadcastState(code);
}

function runBotStep(code, botId){
  const room = rooms[code];
  if(!room || room.phase !== 'live' || !room.state || room.gameType !== 'monopoly') return;
  if(!humanConnected(room)) return;
  if(botOnTheHook(room) !== botId){ scheduleBots(code); return; } // the game moved on while we were waiting
  const mem = room.botMem[botId] || (room.botMem[botId] = bot.newMem());

  let action = null;
  try {
    action = bot.decide(room.state, botId, mem);
  } catch (err) {
    serverLog('ERROR', code, `bot p${botId} decide() threw`, err.stack || err);
  }
  if(!action){
    mem.nullStreak = (mem.nullStreak || 0) + 1;
    serverLog('BOT', code, `bot p${botId} has nothing to do`, {phase: room.state.phase, streak: mem.nullStreak, unknownPhase: mem.unknownPhase || null});
    if(mem.nullStreak >= 6){ forfeitStuckBot(room, code, botId, 'no usable action for 6 tries'); return; }
    room.botTimer = setTimeout(() => { room.botTimer = null; runBotStep(code, botId); }, 1200 * BOT_DELAY_SCALE);
    return;
  }

  const before = stateSig(room.state);
  const ok = processAction(room, code, botId, action.type, action.args, (msg) => serverLog('BOT', code, `bot p${botId} was rejected`, msg));
  const progressed = ok && stateSig(room.state) !== before;
  bot.noteResult(mem, action, progressed, room.state);
  room.lastBotType = action.type;
  if(!progressed) serverLog('BOT', code, `bot p${botId} action had no effect`, action.type, action.args, {failStreak: mem.failStreak});
  if(mem.failStreak >= 12){ forfeitStuckBot(room, code, botId, 'too many no-op actions in a row'); return; }
  // processAction's broadcastState already called scheduleBots for whoever's next;
  // if the action was a no-op/rejection nothing was broadcast, so make sure the loop continues.
  if(!progressed) scheduleBots(code, 250 * BOT_DELAY_SCALE);
}

// Everything a client is allowed to ask for through the 'action' event. Built
// from the gate sets above so adding a new gated action can't forget to be
// allowed, while anything NOT in a set (forfeitPlayer, newGame, setState,
// addPlayer, getState...) is refused outright. startNextRound is Flip 7's one
// deliberately ungated action.
const MONOPOLY_ALLOWED_ACTIONS = new Set([...TURN_GATED, ...TRADE_GATED, ...DEBUG_ACTIONS, ...SELF_ONLY_ACTIONS, ...PAUSE_ACTIONS]);
const FLIP7_ALLOWED_ACTIONS = new Set([...FLIP7_TURN_GATED, ...FLIP7_ACTION_GATED, 'startNextRound']);

io.on('connection', (socket) => {
  serverLog('SOCKET', socket.id, 'connected');

  socket.on('disconnecting', (reason) => {
    // Fires before socket.io's own 'disconnect' cleanup, while we can
    // still see which rooms this socket was in — useful for telling
    // "closed the tab" apart from "server-side error kicked them" when
    // reading back through the logs.
    serverLog('SOCKET', socket.id, 'disconnecting', {reason, rooms: [...socket.rooms].filter(r=>r!==socket.id)});
  });

  socket.on('joinRoom', ({ name, roomCode, numPlayers, ruleset, gameType }) => {
    let code = roomCode;
    const normalizedGameType = gameType === 'flip7' ? 'flip7' : 'monopoly';

    if(code){
      const room = rooms[code];
      if(!room){
        serverLog('ROOM', code, 'join rejected — no such room', {socketId: socket.id, name});
        socket.emit('errorMsg', 'No game found with that room code.');
        return;
      }
      if(room.phase !== 'lobby'){
        if(room.gameType !== 'monopoly'){
          // Subbing into a disconnected seat / joining fresh mid-game
          // (sendLiveRoomJoinOptions below) is a Monopoly-only feature
          // so far — Flip 7 doesn't have a concept of an empty seat to
          // reclaim yet.
          serverLog('ROOM', code, 'join rejected — already live, no mid-game join for this game type yet', {socketId: socket.id, name, gameType: room.gameType});
          socket.emit('errorMsg', 'That game has already started.');
          return;
        }
        if(room.state && room.state.gameOver){
          socket.emit('errorMsg', 'That game just ended — ask the host to start a new one.');
          return;
        }
        serverLog('ROOM', code, 'join redirected to live-room options — already live', {socketId: socket.id, name});
        sendLiveRoomJoinOptions(socket, code, room);
        return;
      }
      if(room.seats.length >= room.maxPlayers){
        serverLog('ROOM', code, 'join rejected — full', {socketId: socket.id, name, maxPlayers: room.maxPlayers});
        socket.emit('errorMsg', 'That room is already full.');
        return;
      }
      const playerId = room.seats.length;
      const reconnectToken = makeReconnectToken();
      room.seats.push({ socketId: socket.id, reconnectToken });
      room.lobby.players.push({ id: playerId, name: (name || 'Player '+(playerId+1)).slice(0, 20), piece: null, ready: false, disconnected: false });
      socket.data.roomCode = code;
      socket.data.playerId = playerId;
      socket.join(code);
      serverLog('ROOM', code, 'lobby joined', {socketId: socket.id, playerId, name});
      socket.emit('joined', { playerId, roomCode: code, reconnectToken, gameType: room.gameType });
      broadcastLobby(code);
      return;
    }

    // Creating a new room — starts in the lobby, not a live game.
    // normalizeRuleset clamps/defaults everything, so a malformed or
    // missing ruleset from the client just falls back to today's behavior
    // (all cards/abilities on, random mode, one ability per player).
    // Flip 7 has no ruleset panel yet, so it just carries a null ruleset.
    const n = Math.min(8, Math.max(2, parseInt(numPlayers) || 4));
    code = makeRoomCode();
    const normalizedRuleset = normalizedGameType === 'monopoly' ? gameLogic.normalizeRuleset(ruleset) : null;
    const reconnectToken = makeReconnectToken();

    rooms[code] = {
      code,
      phase: 'lobby',
      gameType: normalizedGameType,
      lobby: {
        hostId: 0,
        numPlayers: n,
        gameType: normalizedGameType,
        ruleset: normalizedRuleset,
        players: [{ id: 0, name: (name || 'Player 1').slice(0, 20), piece: null, ready: false, disconnected: false }],
      },
      state: null,
      seats: [{ socketId: socket.id, reconnectToken }],
      maxPlayers: n,
    };
    socket.data.roomCode = code;
    socket.data.playerId = 0;
    socket.join(code);
    serverLog('ROOM', code, 'created', {socketId: socket.id, name, gameType: normalizedGameType, numPlayers: n, debugToolsEnabled: normalizedRuleset && normalizedRuleset.enableDebugTools});
    socket.emit('joined', { playerId: 0, roomCode: code, reconnectToken, gameType: normalizedGameType });
    broadcastLobby(code);
  });

  // A reloaded (or reopened, if sessionStorage somehow survived) tab
  // calling back with what it remembers — the room code, its old
  // playerId, and the secret token 'joined' gave it at the time. Works
  // identically whether that seat is currently in the lobby or a live
  // game; either way the normal lobbyState/state broadcast that follows
  // is what actually puts the right screen back in front of them, so
  // there's no separate rendering path to maintain for this.
  socket.on('rejoin', ({ roomCode, playerId, reconnectToken }) => {
    const room = roomCode && rooms[roomCode];
    const seat = room && room.seats && room.seats[playerId];
    if(!seat || !reconnectToken || seat.reconnectToken !== reconnectToken){
      serverLog('SOCKET', socket.id, 'rejoin failed — no matching seat/token', {roomCode, playerId, roomExists: !!room});
      socket.emit('rejoinFailed', 'Could not reconnect to that game — join again below.');
      return;
    }
    seat.socketId = socket.id;
    socket.data.roomCode = roomCode;
    socket.data.playerId = playerId;
    socket.join(roomCode);
    serverLog('SOCKET', socket.id, 'rejoined', {roomCode, playerId, phase: room.phase});

    if(room.phase === 'lobby'){
      const p = room.lobby.players.find(p=>p.id===playerId);
      if(p) p.disconnected = false;
      socket.emit('joined', { playerId, roomCode, reconnectToken, gameType: room.gameType });
      broadcastLobby(roomCode);
    } else {
      const p = room.state.players[playerId];
      if(p) p.disconnected = false;
      socket.emit('joined', { playerId, roomCode, reconnectToken, gameType: room.gameType });
      broadcastState(roomCode);
    }
  });

  // Take over a seat nobody's currently connected to, exactly as it
  // stands — same cards, money, properties, position. No rename, no
  // piece change: you're continuing that identity, not starting a new
  // one (see joinAsNewPlayer for that instead).
  socket.on('subIntoSeat', ({ roomCode, playerId }) => {
    const room = roomCode && rooms[roomCode];
    if(!room || room.phase !== 'live') return;
    const seat = room.seats && room.seats[playerId];
    if(!seat){
      serverLog('SOCKET', socket.id, 'subIntoSeat rejected — seat no longer exists', {roomCode, playerId});
      socket.emit('errorMsg', 'That seat no longer exists.');
      return;
    }
    if(seat.isBot){
      socket.emit('errorMsg', 'That seat is played by a bot.');
      return;
    }
    if(seat.socketId){
      serverLog('SOCKET', socket.id, 'subIntoSeat rejected — race, someone already reconnected first', {roomCode, playerId});
      socket.emit('errorMsg', 'That seat is no longer available — someone already reconnected to it.');
      return;
    }
    const reconnectToken = makeReconnectToken();
    seat.socketId = socket.id;
    seat.reconnectToken = reconnectToken;
    socket.data.roomCode = roomCode;
    socket.data.playerId = playerId;
    socket.join(roomCode);
    serverLog('SOCKET', socket.id, 'subbed into seat', {roomCode, playerId});
    const p = room.state.players[playerId];
    if(p) p.disconnected = false;
    socket.emit('joined', { playerId, roomCode, reconnectToken, gameType: room.gameType });
    broadcastState(roomCode);
  });

  // Join a live game as a brand-new player — only reachable when nobody
  // wants (or is available) to sub into an existing seat. Starts fresh
  // (see addPlayer in game-logic.js): $1500, position 0, no properties,
  // the same 2-card starting hand everyone else got at newGame — a real
  // disadvantage against players already mid-game, accepted as the
  // tradeoff for being able to join at all. Monopoly-only for now — Flip
  // 7 doesn't support joining mid-round yet (see joinRoom's live-room
  // rejection above, which is what normally keeps a client from ever
  // reaching this for a non-Monopoly room).
  socket.on('joinAsNewPlayer', ({ roomCode, name, pieceId }) => {
    const room = roomCode && rooms[roomCode];
    if(!room || room.phase !== 'live' || room.gameType !== 'monopoly' || room.state.gameOver) return;
    gameLogic.setState(room.state);
    const takenByOther = gameLogic.getState().players.some(p => p.piece === pieceId);
    const playerId = gameLogic.addPlayer(name, takenByOther ? null : pieceId);
    room.state = gameLogic.getState();
    if(playerId == null){
      serverLog('ROOM', roomCode, 'joinAsNewPlayer rejected — already at 8 players', {socketId: socket.id, name});
      socket.emit('errorMsg', 'This game is already at the maximum of 8 players.');
      return;
    }
    const reconnectToken = makeReconnectToken();
    room.seats[playerId] = { socketId: socket.id, reconnectToken };
    socket.data.roomCode = roomCode;
    socket.data.playerId = playerId;
    socket.join(roomCode);
    serverLog('ROOM', roomCode, 'new player joined a live game', {socketId: socket.id, playerId, name});
    socket.emit('joined', { playerId, roomCode, reconnectToken, gameType: room.gameType });
    broadcastState(roomCode);
  });

  // Piece-picking is a Monopoly-only concept — Flip 7's lobby never
  // shows a piece picker, so this is a no-op for that room type.
  socket.on('lobbyChoosePiece', ({ pieceId }) => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'lobby' || room.gameType !== 'monopoly') return;
    const me = room.lobby.players.find(p=>p.id === socket.data.playerId);
    if(!me) return;
    const takenByOther = room.lobby.players.some(p => p.id !== me.id && p.piece === pieceId);
    if(takenByOther) return;
    me.piece = pieceId || null;
    broadcastLobby(code);
  });

  // Game-over screen: every connected human can vote to replay with the
  // same rules/players; bots always agree. Once every connected human has
  // voted yes, a fresh game starts immediately.
  socket.on('rematchVote', ({ vote }) => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'live' || room.gameType !== 'monopoly' || !room.state || !room.state.gameOver) return;
    const id = socket.data.playerId;
    if(!room.seats[id] || room.seats[id].isBot) return;
    const votes = room.state.gameOver.rematchVotes;
    const i = votes.indexOf(id);
    if(vote && i === -1) votes.push(id);
    if(!vote && i !== -1) votes.splice(i, 1);
    serverLog('ROOM', code, 'rematch vote', {playerId: id, vote: !!vote, votes: votes.slice()});
    if(rematchReady(room)){
      const alive = room.seats.filter(st => st.isBot || st.socketId).length;
      if(alive < 2){
        socket.emit('errorMsg', 'Not enough players for a rematch — go back to the lobby to add some.');
        votes.splice(0, votes.length);
      } else {
        startRematch(room, code);
        return;
      }
    }
    broadcastState(code);
  });

  // Host-only (lowest-numbered connected human): send everyone back to the
  // lobby with the same rules — for changing bots, swapping pieces, etc.
  socket.on('returnToLobby', () => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'live' || room.gameType !== 'monopoly' || !room.state || !room.state.gameOver) return;
    const hostId = connectedHumanIds(room)[0];
    if(socket.data.playerId !== hostId){
      socket.emit('errorMsg', 'Only the host can send everyone back to the lobby.');
      return;
    }
    returnRoomToLobby(room, code);
  });

  // Host fills an empty lobby slot with a bot (Monopoly only for now).
  socket.on('lobbyAddBot', () => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'lobby' || room.gameType !== 'monopoly') return;
    if(socket.data.playerId !== room.lobby.hostId){
      socket.emit('errorMsg', 'Only the host can add bots.');
      return;
    }
    if(room.lobby.players.length >= room.lobby.numPlayers){
      socket.emit('errorMsg', 'Every slot is already taken.');
      return;
    }
    const takenPieces = room.lobby.players.map(p => p.piece).filter(Boolean);
    const freePieces = PIECE_IDS.filter(id => !takenPieces.includes(id));
    const piece = freePieces.length ? freePieces[Math.floor(Math.random() * freePieces.length)] : null;
    const botName = bot.pickName(room.lobby.players.map(p => p.name.replace(/^🤖 /, '')));
    const playerId = room.seats.length;
    room.seats.push({ socketId: null, reconnectToken: null, isBot: true });
    room.lobby.players.push({ id: playerId, name: ('🤖 ' + botName).slice(0, 20), piece, ready: true, disconnected: false, isBot: true });
    serverLog('ROOM', code, 'bot added to lobby', {playerId, name: botName, piece});
    broadcastLobby(code);
  });

  // Host removes a bot. Seats are indexed by playerId, so every seat after
  // the removed one shifts down by one — each affected human is told their
  // new id (a fresh 'joined', same as a rejoin) so their client stays in sync.
  socket.on('lobbyRemoveBot', ({ playerId: botId }) => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'lobby') return;
    if(socket.data.playerId !== room.lobby.hostId) return;
    const seat = room.seats[botId];
    if(!seat || !seat.isBot) return;
    room.seats.splice(botId, 1);
    room.lobby.players.splice(botId, 1);
    room.lobby.players.forEach((p, i) => { p.id = i; });
    room.seats.forEach((st, i) => {
      if(i < botId || st.isBot || !st.socketId) return;
      const sock = io.sockets.sockets.get(st.socketId);
      if(!sock) return;
      sock.data.playerId = i;
      sock.emit('joined', { playerId: i, roomCode: code, reconnectToken: st.reconnectToken, gameType: room.gameType });
    });
    serverLog('ROOM', code, 'bot removed from lobby', {botId});
    broadcastLobby(code);
  });

  socket.on('lobbyToggleReady', ({ ready }) => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'lobby') return;
    const me = room.lobby.players.find(p=>p.id === socket.data.playerId);
    if(!me) return;
    if(ready && room.gameType === 'monopoly' && !me.piece){
      socket.emit('errorMsg', 'Choose a piece before readying up.');
      return;
    }
    me.ready = !!ready;
    broadcastLobby(code);
  });

  socket.on('lobbyStartGame', () => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'lobby') return;
    if(socket.data.playerId !== room.lobby.hostId){
      socket.emit('errorMsg', "Only the host can start the game.");
      return;
    }
    if(room.lobby.players.length !== room.lobby.numPlayers){
      socket.emit('errorMsg', 'Waiting for more players to join.');
      return;
    }
    if(!room.lobby.players.every(p=>p.ready)){
      socket.emit('errorMsg', 'Not everyone is ready yet.');
      return;
    }

    let state;
    if(room.gameType === 'flip7'){
      const names = room.lobby.players.map(p=>p.name);
      flip7Logic.setState(null);
      flip7Logic.newGame(room.lobby.numPlayers, names);
      state = flip7Logic.getState();
    } else {
      const pieceIds = room.lobby.players.map(p=>p.piece);
      gameLogic.setState(null);
      gameLogic.newGame(room.lobby.numPlayers, pieceIds, room.lobby.ruleset);
      state = gameLogic.getState();
      room.lobby.players.forEach(p=>{ state.players[p.id].name = p.name; if(p.isBot) state.players[p.id].isBot = true; });
    }

    room.phase = 'live';
    room.state = state;
    room.lobby = null;
    room.botMem = {};
    room.trackedActingPlayerId = whoIsOnTheHook(room);
    room.actionableSince = Date.now();
    serverLog('ROOM', code, 'game started', {gameType: room.gameType, numPlayers: state.players.length, firstToAct: room.trackedActingPlayerId});
    broadcastState(code);
  });

  socket.on('action', ({ type, args }) => {
    const code = socket.data.roomCode;
    const room = code && rooms[code];
    if(!room || room.phase !== 'live'){
      serverLog('ACTION', socket.id, 'dropped — no live room for this socket', {type, code, roomPhase: room && room.phase});
      return;
    }
    const playerId = socket.data.playerId;
    processAction(room, code, playerId, type, args, (msg) => socket.emit('errorMsg', msg));
  });

  socket.on('disconnect', () => {
    handleSeatLeave(socket);
  });

  // Deliberately leaving a room (wrong room, accidentally created
  // instead of joined, etc.) — same bookkeeping as a disconnect
  // (handleSeatLeave doesn't care why the seat's going empty), plus
  // actually leaving the socket.io room channel so this socket stops
  // getting broadcasts for whatever it's leaving, and clearing its own
  // roomCode/playerId so it's a clean slate to join or create the next
  // one. Only the lobby screen's "← Leave" button emits this today, but
  // nothing here is lobby-specific — handleSeatLeave already handles a
  // live-game seat the same way a disconnect would.
  socket.on('leaveRoom', () => {
    const code = socket.data.roomCode;
    serverLog('SOCKET', socket.id, 'deliberately left room', {code});
    handleSeatLeave(socket);
    if(code) socket.leave(code);
    socket.data.roomCode = null;
    socket.data.playerId = null;
  });
});

// Sweeps every live room and forfeits whoever's been on the hook past
// AFK_TIMEOUT_MS. Paused rooms are skipped entirely — see Stage E's
// `state.paused` — since pausing exists specifically to protect against
// this timer while someone steps away deliberately.
setInterval(() => {
  const now = Date.now();
  for(const code of Object.keys(rooms)){
    const room = rooms[code];
    if(room.phase !== 'live' || !room.state) continue;
    if(room.state.paused) continue;
    if(room.actionableSince == null || room.trackedActingPlayerId == null) continue;
    if(now - room.actionableSince < AFK_TIMEOUT_MS) continue;
    // A bot on the hook is just waiting for a human to be around (see
    // scheduleBots) — its own watchdog in runBotStep handles a genuinely stuck one.
    const hookSeat = room.seats[room.trackedActingPlayerId];
    if(hookSeat && hookSeat.isBot){ room.actionableSince = now; continue; }

    serverLog('AFK', code, `forfeiting p${room.trackedActingPlayerId}`, {idleMs: now - room.actionableSince});
    const logic = room.gameType === 'flip7' ? flip7Logic : gameLogic;
    logic.setState(room.state);
    logic.forfeitPlayer(room.trackedActingPlayerId);
    room.state = logic.getState();

    room.trackedActingPlayerId = whoIsOnTheHook(room);
    room.actionableSince = now;
    broadcastState(code);
  }
}, AFK_SWEEP_INTERVAL_MS);

const PORT = process.env.PORT || 3000;
server.listen(PORT, () => {
  console.log('Monopoly server running at http://localhost:' + PORT);
});
