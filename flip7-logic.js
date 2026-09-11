// ================================================================
// Flip 7 — game logic
//
// Same singleton setState/getState shape as game-logic.js so
// server.js can drive either game through the same action-dispatch
// code — see server.js's `logic = room.gameType === 'flip7' ? ...`.
//
// CARD SHAPE — every deck/discard/hand card is a tagged object:
//   { type:'number', value: 0-12 }
//   { type:'modifier', kind:'add', value: 2|4|6|8|10 }
//   { type:'modifier', kind:'mult', value: 2 }
//   { type:'action', kind:'freeze' | 'flipThree' | 'secondChance' }
//
// RULES IMPLEMENTED:
//   - One shared deck, built ONCE per game (not re-shuffled every
//     round): 79 number cards (one "0", then N copies of every N from
//     1 to 12), 6 modifier cards (one each of +2/+4/+6/+8/+10 and x2),
//     and 9 action cards (3 each of Freeze/Flip Three/Second Chance) —
//     94 total, matching the real Flip 7 game's deck exactly.
//   - On your turn: hit (draw one card) or stay (done for the round).
//   - A number card that duplicates a number already in your hand
//     busts you (round score 0, done for the round) — UNLESS you're
//     holding a Second Chance card, which is consumed instead (see
//     drawCardFor).
//   - Your round score replays your hand in draw order: number cards
//     sum, +N modifiers add, x2 doubles whatever's accumulated so far,
//     and the Flip 7 +15 bonus lands the instant your 7th number card
//     comes in. See computeRoundScore().
//   - The Flip 7 bonus (7 numbered cards, always unique — a duplicate
//     would've busted you first) cuts you off from hitting again this
//     round. Modifier/action cards never count toward this 7.
//   - Action cards, exactly as in the real game:
//       Freeze — whoever drew it picks any currently-active player
//         (including themselves) to freeze; that player is locked in
//         with their current round score, same as choosing to stay.
//       Flip Three — whoever drew it picks any currently-active player
//         (including themselves), who must then immediately draw 3
//         cards in a row, following every normal rule (can bust, can
//         hit the Flip 7 bonus and get cut off early, can draw another
//         action card that resolves the same way — nesting is handled
//         by state.flipThreeQueue, a stack, so a Flip Three drawn
//         *during* someone else's forced three works correctly).
//       Second Chance — kept in your hand until used or the round
//         ends. The next time a duplicate number would bust you, this
//         is silently consumed instead — no bust, but neither card is
//         actually removed from your hand; both just get marked
//         `crossedOut: true` (see drawCardFor) so the UI can render
//         them struck through as a visible record of what happened,
//         instead of them just vanishing. computeRoundScore and the
//         Flip 7 numbered-card count both skip crossedOut cards, and a
//         later draw of that same number isn't blocked by a
//         crossed-out one — functionally they're identical to being
//         discarded, just still sitting in the hand array for display.
//         Drawing a second Second Chance while you already hold one
//         forces you to give the new one to another currently-active
//         player without one; if nobody qualifies, it's discarded.
//   - Any of the three action cards can require an immediate choice —
//     see state.pendingAction. While it's set, nobody can hit/stay
//     until chooseFreezeTarget / chooseFlipThreeTarget /
//     chooseSecondChanceRecipient resolves it (server.js gates these
//     to whoever state.pendingAction.by actually is, which is NOT
//     always state.current — see the Flip Three nesting note above).
//   - Staying locks you out of hitting again for the rest of the round.
//   - The round ends once every player has stayed or busted. Every
//     hand from the round that just ended (Second Chance cards
//     included, used or not) is collected into the discard pile before
//     the next round deals — the draw pile itself carries over between
//     rounds and is only reshuffled from the discard pile once it
//     actually runs out (state.deck.length, shown in the UI, is how
//     players see that coming).
//   - Player order is randomized once per game (state.turnOrder), and
//     who starts each round rotates one seat further along that same
//     order every round (round 1 starts at turnOrder[0], round 2 at
//     turnOrder[1], etc., wrapping around) — so it's not always the
//     same player going first.
//   - The game ends the moment a round finishes with any player's
//     totalScore at or past TARGET_SCORE (200 for now — the owner may
//     add more custom rules/a configurable target later, so this is
//     one constant, not scattered). state.phase becomes 'gameOver'
//     instead of 'roundOver' for that round; state.winners lists every
//     player tied for the highest score (ties are possible — e.g. two
//     players both land on exactly 200 the same round). startNextRound
//     is a no-op once the game is over, same as it already was for any
//     phase other than 'roundOver'.
//
// NOT YET IMPLEMENTED:
//   - Nothing else from the owner's original spec — everything asked
//     for so far is in. Future custom rules go here as they're added.
// ================================================================

const TARGET_SCORE = 200;

const PLAYER_COLORS = ['#e2543c','#4c8bf5','#4cae6c','#e2b13c','#9b59b6','#26c6da','#e0629b','#9aa5b1'];

function shuffle(arr){
  for(let i=arr.length-1; i>0; i--){
    const j = Math.floor(Math.random()*(i+1));
    [arr[i],arr[j]] = [arr[j],arr[i]];
  }
  return arr;
}

// 79 number cards, 6 modifiers, 9 action cards (3 each) — 94 total,
// the real Flip 7 game's exact deck composition.
function buildDeck(){
  const cards = [{ type:'number', value:0 }];
  for(let n=1; n<=12; n++){
    for(let k=0; k<n; k++) cards.push({ type:'number', value:n });
  }
  [2,4,6,8,10].forEach(n => cards.push({ type:'modifier', kind:'add', value:n }));
  cards.push({ type:'modifier', kind:'mult', value:2 });
  for(let i=0; i<3; i++){
    cards.push({ type:'action', kind:'freeze' });
    cards.push({ type:'action', kind:'flipThree' });
    cards.push({ type:'action', kind:'secondChance' });
  }
  return shuffle(cards);
}

let state = null;

function log(msg){ state.log.push(msg); }

function makePlayer(id, name){
  return {
    id, name: name || ('Player '+(id+1)), color: PLAYER_COLORS[id % PLAYER_COLORS.length],
    hand: [], stayed: false, busted: false, flippedSeven: false, frozen: false,
    secondChance: false, roundScore: 0, totalScore: 0,
    disconnected: false,
  };
}

function currentPlayer(){ return state.players[state.current]; }

function isActive(p){ return !p.stayed && !p.busted; }

function activePlayerIds(){
  return state.players.filter(isActive).map(p => p.id);
}

// The single source of truth for a hand's score — replays the hand in
// draw order rather than just summing it, since modifier cards are
// order-sensitive (an x2 only doubles whatever's already accumulated
// at the point it was drawn) and the Flip 7 +15 bonus needs to land at
// the exact moment the 7th number card comes in. Action cards never
// affect score, so they're silently skipped here — and so is any card
// marked crossedOut (a Second Chance and the duplicate it cancelled,
// kept in the hand array only so the UI can render them struck
// through — see drawCardFor's Second Chance branch).
function computeRoundScore(hand){
  let score = 0;
  let numberCount = 0;
  for(const card of hand){
    if(card.crossedOut) continue;
    if(card.type === 'number'){
      score += card.value;
      numberCount++;
      if(numberCount === 7) score += 15;
    } else if(card.kind === 'add'){
      score += card.value;
    } else if(card.kind === 'mult'){
      score *= card.value;
    }
  }
  return score;
}

// Ends the round that just finished (if any) by sweeping every hand
// still on the table into the discard pile, then deals a fresh round —
// empty hands, deck untouched (see drawCardFor's reshuffle-on-empty
// instead of rebuilding it here every time). Who goes first advances
// one step further along state.turnOrder each round, wrapping back to
// the start once every seat has had a turn opening a round.
function startRound(){
  state.roundNumber = (state.roundNumber || 0) + 1;
  state.players.forEach(p => {
    if(p.hand.length) state.discardPile.push(...p.hand);
    p.hand = [];
    p.stayed = false;
    p.busted = false;
    p.flippedSeven = false;
    p.frozen = false;
    p.secondChance = false;
    p.roundScore = 0;
  });
  state.pendingAction = null;
  state.flipThreeQueue = [];
  const startPos = (state.roundNumber - 1) % state.turnOrder.length;
  state.current = state.turnOrder[startPos];
  state.phase = 'round';
  log('Round ' + state.roundNumber + ' begins — ' + currentPlayer().name + ' goes first.');
}

function newGame(numPlayers, names){
  const players = [];
  for(let i=0; i<numPlayers; i++){
    players.push(makePlayer(i, names && names[i]));
  }
  // Randomized once per game, independent of join order — see
  // advanceTurn()/startRound(), which both walk this instead of raw
  // player ids, so seating order at the table is unpredictable rather
  // than always following join order.
  const turnOrder = shuffle(players.map(p => p.id));
  state = {
    gameType: 'flip7',
    players,
    turnOrder,
    current: turnOrder[0],
    log: [],
    phase: 'round', // 'round' | 'roundOver' | 'gameOver'
    deck: buildDeck(),
    discardPile: [],
    roundNumber: 0,
    targetScore: TARGET_SCORE,
    winners: null, // [playerId,...] once phase is 'gameOver' — more than one entry means a tie
    // Set while an action card needs a target choice before the turn
    // can proceed — { kind: 'freeze'|'flipThree'|'secondChanceGiveaway',
    // by: playerId, options: [playerId,...], card? }. `by` is whoever
    // actually drew/is-flipping the card, which during a Flip Three
    // chain is NOT necessarily state.current — see flipThreeQueue.
    pendingAction: null,
    // Stack (not a single slot) of in-progress forced Flip Three
    // draws — { targetId, remaining } — a stack because a Flip Three
    // drawn as one of someone else's forced three cards needs to fully
    // resolve (including its own three draws) before the outer one
    // continues. See continueFlipThreeQueue.
    flipThreeQueue: [],
  };
  log('Flip 7 started with ' + numPlayers + ' players.');
  startRound();
}

// Moves to the next player who hasn't stayed or busted yet, walking
// state.turnOrder (not raw ids) so turn order matches the randomized
// seating from newGame. Ends the round once nobody's left active.
function advanceTurn(){
  const order = state.turnOrder;
  const n = order.length;
  const currentPos = order.indexOf(state.current);
  for(let step=1; step<=n; step++){
    const idx = order[(currentPos + step) % n];
    if(isActive(state.players[idx])){
      state.current = idx;
      return;
    }
  }
  endRound();
}

function endRound(){
  state.players.forEach(p => { p.totalScore = (p.totalScore || 0) + p.roundScore; });
  log('Round ' + state.roundNumber + ' is over.');

  const highScore = Math.max(...state.players.map(p => p.totalScore));
  if(highScore >= state.targetScore){
    state.phase = 'gameOver';
    state.winners = state.players.filter(p => p.totalScore === highScore).map(p => p.id);
    const names = state.winners.map(id => state.players[id].name);
    log(names.length === 1
      ? '🏆 ' + names[0] + ' reached ' + highScore + ' points and wins the game!'
      : '🏆 ' + names.join(' and ') + ' tie for the win at ' + highScore + ' points!');
  } else {
    state.phase = 'roundOver';
  }
}

// Draws exactly one card for `playerId` and resolves everything about
// it immediately — bust/Second-Chance-save, modifier scoring, the
// Flip 7 cutoff, or setting state.pendingAction for an action card
// that needs a target. Used both for a normal hit() (always the
// actual current player) and for each forced draw inside a Flip Three
// (whoever the target is, which may not be state.current) — so this
// never assumes `playerId === state.current`.
//
// Returns true if the draw fully resolved with nothing left to wait
// on, or false if state.pendingAction was just set and the caller
// must stop here (don't advance the turn / don't keep drawing forced
// Flip Three cards) until that choice comes back.
function drawCardFor(playerId){
  const player = state.players[playerId];

  if(state.deck.length === 0){
    if(state.discardPile.length === 0){
      // Every card is either already discarded (empty) or still live
      // in an active hand this round — truly nothing left anywhere.
      // Extreme edge case; stays this specific player rather than
      // crashing (never calls the global stay(), which assumes
      // state.current — not safe to assume here, see the doc comment
      // above).
      player.stayed = true;
      log(player.name + ' can\'t draw — no cards left anywhere. Forced to stay.');
      return true;
    }
    log('The deck ran out — reshuffling ' + state.discardPile.length + ' discarded card' + (state.discardPile.length===1?'':'s') + ' into a new deck.');
    state.deck = shuffle(state.discardPile);
    state.discardPile = [];
  }

  const card = state.deck.pop();

  if(card.type === 'number'){
    const dup = player.hand.some(c => c.type === 'number' && !c.crossedOut && c.value === card.value);
    if(dup){
      if(player.secondChance){
        const scCard = player.hand.find(c => c.type === 'action' && c.kind === 'secondChance' && !c.crossedOut);
        scCard.crossedOut = true;
        card.crossedOut = true;
        player.hand.push(card);
        player.secondChance = false;
        log(player.name + ' drew a ' + card.value + ' — used Second Chance to avoid busting!');
        return true;
      }
      player.hand.push(card);
      player.busted = true;
      player.roundScore = 0;
      log(player.name + ' drew a ' + card.value + ' — already had one. Busted!');
      return true;
    }
    player.hand.push(card);
    player.roundScore = computeRoundScore(player.hand);
    const numberCount = player.hand.filter(c => c.type === 'number' && !c.crossedOut).length;
    if(numberCount === 7){
      // The +15 already landed inside computeRoundScore above — this
      // just applies the "can't hit anymore" cutoff and gives the UI
      // something better than a plain "Stayed" to show.
      player.flippedSeven = true;
      player.stayed = true;
      log(player.name + ' flipped 7 cards! +15 bonus — ' + player.roundScore + ' points, cut off for the round.');
    } else {
      log(player.name + ' drew a ' + card.value + ' (now ' + player.roundScore + ' point' + (player.roundScore===1?'':'s') + ').');
    }
    return true;
  }

  if(card.type === 'modifier'){
    player.hand.push(card);
    player.roundScore = computeRoundScore(player.hand);
    if(card.kind === 'add'){
      log(player.name + ' drew a +' + card.value + ' bonus card (now ' + player.roundScore + ' point' + (player.roundScore===1?'':'s') + ').');
    } else {
      log(player.name + ' drew an x' + card.value + ' multiplier! (now ' + player.roundScore + ' point' + (player.roundScore===1?'':'s') + ').');
    }
    return true;
  }

  // Action card.
  if(card.kind === 'freeze'){
    state.discardPile.push(card);
    state.pendingAction = { kind: 'freeze', by: playerId, options: activePlayerIds() };
    log(player.name + ' drew a Freeze card and must choose who to freeze.');
    return false;
  }

  if(card.kind === 'flipThree'){
    state.discardPile.push(card);
    state.pendingAction = { kind: 'flipThree', by: playerId, options: activePlayerIds() };
    log(player.name + ' drew a Flip Three card and must choose who flips three cards.');
    return false;
  }

  // Second Chance.
  if(!player.secondChance){
    player.hand.push(card);
    player.secondChance = true;
    log(player.name + ' drew a Second Chance card.');
    return true;
  }
  const givableTo = state.players.filter(p => p.id !== playerId && isActive(p) && !p.secondChance).map(p => p.id);
  if(givableTo.length === 0){
    state.discardPile.push(card);
    log(player.name + ' already has a Second Chance — no one else can take the extra, so it\'s discarded.');
    return true;
  }
  state.pendingAction = { kind: 'secondChanceGiveaway', by: playerId, options: givableTo, card };
  log(player.name + ' already has a Second Chance and must give the new one to someone else.');
  return false;
}

function hit(){
  if(state.phase !== 'round') return;
  if(state.pendingAction) return; // an action card's target choice is still outstanding
  const player = currentPlayer();
  if(!isActive(player)) return;

  const resolved = drawCardFor(player.id);
  if(!resolved) return; // waiting on a target choice — don't advance yet
  advanceTurn();
}

function stay(){
  if(state.phase !== 'round') return;
  if(state.pendingAction) return;
  const player = currentPlayer();
  if(!isActive(player)) return;
  player.stayed = true;
  log(player.name + ' stays with ' + player.roundScore + ' point' + (player.roundScore===1?'':'s') + '.');
  advanceTurn();
}

// After any pendingAction choice resolves, control returns either to
// the normal turn (advanceTurn) or to whatever forced-Flip-Three
// sequence was in progress (continueFlipThreeQueue) — this is the one
// place that decides which, so none of the three choose* functions
// below need to know which context triggered them.
function resumeAfterAction(){
  if(state.flipThreeQueue.length > 0){
    continueFlipThreeQueue();
  } else {
    advanceTurn();
  }
}

function chooseFreezeTarget(targetId){
  if(state.phase !== 'round') return;
  const pending = state.pendingAction;
  if(!pending || pending.kind !== 'freeze') return;
  if(!pending.options.includes(targetId)) return;
  const by = state.players[pending.by];
  const target = state.players[targetId];
  target.stayed = true;
  target.frozen = true;
  log(by.name + ' freezes ' + target.name + ' — locked in at ' + target.roundScore + ' point' + (target.roundScore===1?'':'s') + '.');
  state.pendingAction = null;
  resumeAfterAction();
}

function chooseFlipThreeTarget(targetId){
  if(state.phase !== 'round') return;
  const pending = state.pendingAction;
  if(!pending || pending.kind !== 'flipThree') return;
  if(!pending.options.includes(targetId)) return;
  const by = state.players[pending.by];
  const target = state.players[targetId];
  log(by.name + ' has ' + target.name + ' flip three cards.');
  state.pendingAction = null;
  state.flipThreeQueue.push({ targetId, remaining: 3 });
  continueFlipThreeQueue();
}

function chooseSecondChanceRecipient(targetId){
  if(state.phase !== 'round') return;
  const pending = state.pendingAction;
  if(!pending || pending.kind !== 'secondChanceGiveaway') return;
  if(!pending.options.includes(targetId)) return;
  const giver = state.players[pending.by];
  const recipient = state.players[targetId];
  recipient.hand.push(pending.card);
  recipient.secondChance = true;
  log(giver.name + ' gives the extra Second Chance to ' + recipient.name + '.');
  state.pendingAction = null;
  resumeAfterAction();
}

// Drains state.flipThreeQueue (a stack, innermost/most-recently-pushed
// first) — each entry gets its remaining forced draws resolved one at
// a time via drawCardFor, stopping early if the target busts or hits
// the Flip 7 cutoff (isActive turns false) since a forced draw can't
// continue past that. A nested Flip Three drawn mid-sequence pushes
// its own entry on top, which this same loop drains first before
// returning to the outer one — that's what makes the stack necessary
// instead of a single pending slot. Pauses (returns without advancing
// the turn) the moment drawCardFor sets state.pendingAction for a
// nested action-card choice; whichever choose* function resolves that
// calls this again via resumeAfterAction() to pick back up.
function continueFlipThreeQueue(){
  while(state.flipThreeQueue.length > 0){
    const pending = state.flipThreeQueue[state.flipThreeQueue.length - 1];
    const target = state.players[pending.targetId];
    if(!isActive(target) || pending.remaining <= 0){
      state.flipThreeQueue.pop();
      continue;
    }
    pending.remaining--;
    const resolved = drawCardFor(pending.targetId);
    if(!resolved) return;
  }
  advanceTurn();
}

function startNextRound(){
  if(state.phase !== 'roundOver') return;
  startRound();
}

// AFK sweep (see server.js) forfeits whoever's on the hook — for Flip 7
// that means locking in their current round score rather than
// bankrupting them the way Monopoly's forfeitPlayer does. If the AFK
// player is the one an action card's target choice is waiting on
// (state.pendingAction.by), auto-picks the first eligible option
// instead — leaving that choice outstanding would stall the room for
// everyone else forever.
function forfeitPlayer(playerId){
  const player = state.players[playerId];
  if(!player || state.phase !== 'round') return; // nobody's actively "on the hook" outside 'round' (roundOver/gameOver)

  if(state.pendingAction && state.pendingAction.by === playerId){
    const pending = state.pendingAction;
    log(player.name + ' was AFK — auto-resolving their pending choice.');
    if(pending.kind === 'freeze') chooseFreezeTarget(pending.options[0]);
    else if(pending.kind === 'flipThree') chooseFlipThreeTarget(pending.options[0]);
    else chooseSecondChanceRecipient(pending.options[0]);
    return;
  }

  if(!isActive(player)) return;
  player.stayed = true;
  log(player.name + ' was AFK and auto-stayed with ' + player.roundScore + ' point' + (player.roundScore===1?'':'s') + '.');
  if(state.current === playerId) advanceTurn();
}

module.exports = {
  getState: () => state,
  setState: (s) => { state = s; },
  newGame, startNextRound, forfeitPlayer,
  hit, stay,
  chooseFreezeTarget, chooseFlipThreeTarget, chooseSecondChanceRecipient,
  currentPlayer,
};
