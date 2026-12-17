// ================================================================
// Bot brain — a cheap, rule-based Monopoly player. No search, no ML,
// no network calls: every decision is a handful of arithmetic checks
// against the board plus a dash of randomness, so it costs effectively
// nothing to run on the server.
//
// How it plugs in (see server.js's runBotStep):
//   decide(state, botId, mem) -> { type, args } | null
//     Looks at the CURRENT state and returns the ONE next action this bot
//     wants to take, in exactly the shape a human client would send over
//     the socket — the server then pushes it through the very same
//     processAction() gate (turn-gating, pause lock, etc.) a human
//     action goes through, so a bot can never do anything a player
//     couldn't. decide() itself NEVER mutates state.
//   noteResult(mem, action, progressed)
//     Called afterwards with whether the action actually changed the
//     state. An action that did nothing (a rule rejected it) gets
//     banned until the state moves on, so the bot walks down its list
//     of fallbacks instead of retrying the same dead end forever.
//
// Every phase handler returns an ORDERED LIST of candidate actions
// (best first); decide() takes the first one not currently banned.
//
// Personality: each bot rolls its own traits once (makeTraits) — how big
// a cash cushion it keeps, how often it plays cards, how eager it is to
// build / trade — so a table of bots doesn't all play identically.
// ================================================================

const L = require('./game-logic');
const { SPACES, CARD_DEFS, ABILITY_DEFS, RAILROAD_RENT } = L;

const BOT_NAMES = [
  'Botsworth', 'Cashbot 3000', 'Sir Rolls-a-Lot', 'Tin Tycoon', 'Clanky',
  'Monopolo', 'Rent-o-Matic', 'Bleep Bloop', 'Count Dicula', 'Penny Pincher',
  'Lady Landlord', 'Dice Dynamo', 'Auto Al', 'Roller Bot', 'Deal-E',
  'Big Spender 9000',
];

function rnd(a, b){ return a + Math.random() * (b - a); }
function chance(p){ return Math.random() < p; }
function pickRandom(arr){ return arr.length ? arr[Math.floor(Math.random() * arr.length)] : undefined; }

function makeTraits(){
  return {
    reserve: Math.round(rnd(150, 420)),   // cash cushion it likes to keep after spending
    greed: rnd(0.82, 0.99),                // base chance to buy an unremarkable property it can afford
    cardiness: rnd(0.35, 0.8),             // chance per turn it bothers playing a card
    buildiness: rnd(0.65, 1),              // chance per turn it builds houses when it can
    dealiness: rnd(0.15, 0.6),             // chance per turn it tries to propose a trade
    risk: rnd(0.025, 0.085),               // ignores landing spots less likely than this when sizing its cash cushion
  };
}

// ---------------------------------------------------------------
// Small helpers over the board / state
// ---------------------------------------------------------------
const isBuyable = (sp) => sp.type === 'property' || sp.type === 'railroad' || sp.type === 'utility';

// P(2d6 = d) in 36ths
const TWO_DICE = { 2:1, 3:2, 4:3, 5:4, 6:5, 7:6, 8:5, 9:4, 10:3, 11:2, 12:1 };

function activePlayers(s){ return s.players.filter(p => !p.bankrupt); }
function ownerOf(s, pos){ return s.players.find(p => !p.bankrupt && p.owned.includes(pos)); }
function groupOf(sp){ return sp.type === 'property' ? L.colorGroupPositions(sp.color) : SPACES.map((x,i)=>x.type===sp.type?i:-1).filter(i=>i>=0); }

function countOfType(owner, type){ return owner.owned.filter(p => SPACES[p].type === type).length; }

// What `payer` would owe landing on `pos` right now (taxes count too).
// An estimate — ability/card modifiers aren't modelled, which is fine for
// "how much cash should I keep around".
function rentAt(s, pos, payer){
  const sp = SPACES[pos];
  if(sp.type === 'tax') return sp.amount || 0;
  if(!isBuyable(sp)) return 0;
  const owner = ownerOf(s, pos);
  if(!owner || owner.id === payer.id || owner.mortgaged[pos] || owner.inJail) return 0;
  if(sp.type === 'property'){
    const lvl = owner.houses[pos] || 0;
    let r = L.rentFor(sp, lvl);
    if(lvl === 0 && L.ownsFullColorGroup(owner, pos)) r *= 2;
    return r;
  }
  if(sp.type === 'railroad'){
    const lvl = owner.houses[pos] || 0;
    const base = RAILROAD_RENT[Math.max(0, countOfType(owner,'railroad') - 1)];
    return base * (1 + 0.5 * lvl);
  }
  return 7 * (countOfType(owner,'utility') >= 2 ? 10 : 4);
}

// The biggest bill a normal roll from here could plausibly land on,
// ignoring spots less likely than the bot's risk tolerance. Returns the
// list of distinct bills (descending) so callers can cover "the worst one
// I can actually afford to cover".
function billsAhead(s, me, t){
  const hi = L.hasAbility(me, 'highroller');
  const bills = [];
  if(hi){
    // 3 dice: roughly uniform-ish across 5..14 — don't pretend precision.
    for(let d = 4; d <= 15; d++) bills.push(rentAt(s, (me.position + d) % 40, me));
  } else {
    for(let d = 2; d <= 12; d++){
      if(TWO_DICE[d] / 36 < t.risk) continue;
      bills.push(rentAt(s, (me.position + d) % 40, me));
    }
  }
  return bills.filter(b => b > 0).sort((a, b) => b - a);
}

function landingScore(s, me, pos, t){
  const sp = SPACES[pos];
  if(isBuyable(sp)){
    const owner = ownerOf(s, pos);
    if(!owner){
      if(me.money < sp.price * 0.5 + 20) return 0;
      let sc = sp.price * 0.4;
      if(sp.type === 'property'){
        const grp = groupOf(sp);
        const have = grp.filter(p => me.owned.includes(p)).length;
        if(have === grp.length - 1) sc += sp.price * 1.5;
        else if(have > 0) sc += sp.price * 0.4;
      }
      return sc;
    }
    if(owner.id === me.id) return 10;
    return -rentAt(s, pos, me);
  }
  if(sp.type === 'tax') return -(sp.amount || 0);
  if(sp.type === 'free') return s.suddenDeath ? 0 : s.freeParkingPot * 0.8;
  if(sp.type === 'go') return s.suddenDeath ? 0 : 200;
  if(sp.type === 'gotojail') return -250;
  return 0;
}

function bestDestination(s, me, t, { exclude = [], candidates = null } = {}){
  let best = null, bestScore = -Infinity;
  const list = candidates || SPACES.map((_, i) => i);
  list.forEach(pos => {
    if(exclude.includes(pos)) return;
    const sc = landingScore(s, me, pos, t) + Math.random() * 15;
    if(sc > bestScore){ bestScore = sc; best = pos; }
  });
  return best == null ? list[0] : best;
}

function wealth(s, p){ return p.money + p.owned.reduce((a, pos) => a + (SPACES[pos].price || 0), 0); }

function pickOpponent(s, me, { eligible = null, richest = true } = {}){
  let opps = s.players.filter(p => !p.bankrupt && p.id !== me.id && (!eligible || eligible(p)));
  if(opps.length === 0) return null;
  if(richest && chance(0.6)) return opps.sort((a, b) => wealth(s, b) - wealth(s, a))[0];
  return pickRandom(opps);
}

// All other-player ids, preferred pick first — used so a "choose a target"
// phase always has a fallback chain instead of one dead-end candidate.
function targetChain(s, me, preferred){
  const ids = [];
  if(preferred != null) ids.push(preferred);
  s.players.forEach(p => { if(!p.bankrupt && p.id !== me.id && !ids.includes(p.id)) ids.push(p.id); });
  ids.push(me.id);
  return ids;
}

// ---------------------------------------------------------------
// Cash management: building, mortgaging, selling
// ---------------------------------------------------------------
function buildOptions(s, me){
  const out = [];
  const vamp = L.hasAbility(me, 'vampire');
  me.owned.forEach(pos => {
    const sp = SPACES[pos];
    if(me.mortgaged[pos]) return;
    const level = me.houses[pos] || 0;
    if(sp.type === 'property'){
      if(L.ownsFullColorGroup(me, pos)){
        const grp = L.colorGroupPositions(sp.color);
        if(grp.some(p => me.mortgaged[p])) return;
        if(level > L.groupMinLevel(me, sp.color)) return;
        if(level >= L.maxBuildLevelFor(me)) return;
        out.push({ pos, level, cost: sp.houseCost, full: true });
      } else if(vamp && level < 2){
        out.push({ pos, level, cost: sp.houseCost, full: false });
      }
    } else if(sp.type === 'railroad' || sp.type === 'utility'){
      const grp = groupOf(sp);
      const ownsAll = grp.every(p => me.owned.includes(p));
      if(L.hasAbility(me, 'builder') && ownsAll){
        const minLvl = Math.min(...grp.map(p => me.houses[p] || 0));
        if(level > minLvl || level >= L.maxBuildLevelFor(me)) return;
        out.push({ pos, level, cost: sp.houseCost, full: true });
      } else if(vamp && level < 2){
        out.push({ pos, level, cost: sp.houseCost, full: false });
      }
    }
  });
  return out;
}

// Rent gained by one more house/hotel — railroads/utilities have no house-rent
// table, so they just get a flat small score.
function houseGain(pos, level){
  const sp = SPACES[pos];
  if(sp.type !== 'property') return 20;
  return L.rentFor(sp, level + 1) - L.rentFor(sp, level);
}

function keepValue(s, me, pos){
  // how much the bot wants to HOLD this property (higher = mortgage last)
  const sp = SPACES[pos];
  let v = sp.price || 0;
  if(sp.type === 'property'){
    const grp = L.colorGroupPositions(sp.color);
    const have = grp.filter(p => me.owned.includes(p)).length;
    if(have === grp.length) v += 600;
    else v += have * 80;
  } else if(sp.type === 'railroad'){
    v += countOfType(me, 'railroad') * 60;
  }
  return v;
}

function raiseCashAction(s, me, need){
  // One step toward getting `need` cash: mortgage the least valuable
  // unhoused property, else sell a house off the least valuable group.
  const mortgageable = me.owned.filter(pos => !me.mortgaged[pos] && (me.houses[pos] || 0) === 0 && SPACES[pos].price);
  mortgageable.sort((a, b) => keepValue(s, me, a) - keepValue(s, me, b));
  if(mortgageable.length) return ['mortgageProperty', mortgageable[0]];
  const housed = me.owned.filter(pos => (me.houses[pos] || 0) > 0);
  if(housed.length){
    // sell from the highest level in the least valuable group, keeping even
    housed.sort((a, b) => (keepValue(s, me, a) - keepValue(s, me, b)) || ((me.houses[b]||0) - (me.houses[a]||0)));
    return ['sellHouse', housed[0]];
  }
  return null;
}

function raisableCash(s, me){
  let total = 0;
  me.owned.forEach(pos => {
    const sp = SPACES[pos];
    const lvl = me.houses[pos] || 0;
    total += lvl * Math.floor((sp.houseCost || 0) / 2);
    if(!me.mortgaged[pos] && sp.price) total += Math.floor(sp.price / 2);
  });
  return total;
}

// Everything the bot does to look after its money/board BEFORE it rolls or
// ends its turn. Returns a list of candidate actions (best first).
function manageCandidates(c, { allowTrade }){
  const { s, me, t, mem } = c;
  if(me.stunnedActive) return [];
  const cands = [];
  const bills = billsAhead(s, me, t);
  const reach = me.money + raisableCash(s, me);
  // The biggest bill the bot could actually cover by liquidating.
  const need = bills.find(b => b <= reach) || 0;

  // 1) About to be in danger — raise cash.
  if(me.money < need){
    const a = raiseCashAction(s, me, need);
    if(a) cands.push(a);
    return cands; // don't spend money while short
  }

  // 2) Lift mortgages when comfortably rich (costs the same as it paid out).
  const mortgaged = me.owned.filter(p => me.mortgaged[p])
    .sort((a, b) => keepValue(s, me, b) - keepValue(s, me, a));
  for(const pos of mortgaged){
    const cost = Math.floor(SPACES[pos].price / 2);
    if(me.money - cost >= need + t.reserve * 1.2) { cands.push(['unmortgageProperty', pos]); break; }
  }

  // 3) Build.
  if(mem.buildOk){
    const opts = buildOptions(s, me).filter(o => {
      const keep = need + t.reserve * (o.level >= 3 ? 1.5 : 0.7) + (o.full ? 0 : 120);
      return me.money - o.cost >= keep;
    });
    opts.sort((a, b) => {
      const gain = (o) => houseGain(o.pos, o.level) / o.cost;
      return (b.full - a.full) || (a.level - b.level) || (gain(b) - gain(a));
    });
    opts.slice(0, 3).forEach(o => cands.push(['buyHouse', o.pos]));
  }

  // 4) Propose a trade (pre-roll only, once per turn, only if it feels like it).
  if(allowTrade && mem.tradeOk){
    const tr = tradeProposal(c, need);
    if(tr) cands.push(tr);
  }
  return cands;
}

// ---------------------------------------------------------------
// Trading
// ---------------------------------------------------------------
function setCompletes(owned, pos){
  const sp = SPACES[pos];
  if(sp.type !== 'property') return false;
  const grp = L.colorGroupPositions(sp.color);
  return grp.every(p => p === pos || owned.includes(p));
}
function setBroken(owned, pos){
  const sp = SPACES[pos];
  if(sp.type !== 'property') return false;
  const grp = L.colorGroupPositions(sp.color);
  return grp.every(p => owned.includes(p));
}
function partialCount(owned, pos){
  const sp = SPACES[pos];
  if(sp.type !== 'property') return 0;
  return L.colorGroupPositions(sp.color).filter(p => p !== pos && owned.includes(p)).length;
}
function baseValue(s, owner, pos){
  const sp = SPACES[pos];
  let v = sp.price || 0;
  if(owner.mortgaged[pos]) v *= 0.5;
  v += (owner.houses[pos] || 0) * ((sp.houseCost || 0) / 2);
  return v;
}

// Does this offer work out for `me` (the recipient)? Returns a net score.
function evaluateTrade(s, t, me){
  const from = s.players[t.fromId];
  let gain = 0, loss = 0;
  gain += t.giveMoney;
  loss += t.receiveMoney;
  gain += (t.giveCardIdx || []).length * 70;

  t.giveProps.forEach(pos => {                  // proposer gives -> I receive
    const sp = SPACES[pos];
    let v = baseValue(s, from, pos);
    if(setCompletes(me.owned, pos)) v += (sp.price || 0) * 2.2;
    else v += partialCount(me.owned, pos) * (sp.price || 0) * 0.25;
    gain += v;
  });
  t.receiveProps.forEach(pos => {               // I give -> proposer receives
    const sp = SPACES[pos];
    let v = baseValue(s, me, pos);
    if(setBroken(me.owned, pos)) v += (sp.price || 0) * 2.2;
    if(setCompletes(from.owned.filter(p => !t.giveProps.includes(p)), pos)) v += (sp.price || 0) * 1.8;
    else v += partialCount(from.owned, pos) * (sp.price || 0) * 0.2;
    loss += v;
  });
  return { gain, loss, net: gain - loss };
}

function respondToTrade(c){
  const { s, me, t } = c;
  const tr = s.pendingTrade;
  if(me.stunnedActive) return [['declineTrade']];
  const { gain, loss, net } = evaluateTrade(s, tr, me);
  const cashAfter = me.money + tr.giveMoney - tr.receiveMoney;
  const threshold = Math.max(15, loss * (0.1 + Math.random() * 0.12)); // a little haggle-randomness
  if(cashAfter >= 40 && net >= threshold && gain > 0) return [['acceptTrade'], ['declineTrade']];
  return [['declineTrade'], ['acceptTrade']];
}

// Offer cash for the one property that would finish one of the bot's sets.
function tradeProposal(c, need){
  const { s, me, t, mem } = c;
  if(s.pendingTrade) return null;
  const grpsSeen = new Set();
  let best = null;
  me.owned.forEach(pos => {
    const sp = SPACES[pos];
    if(sp.type !== 'property' || grpsSeen.has(sp.color)) return;
    grpsSeen.add(sp.color);
    const grp = L.colorGroupPositions(sp.color);
    const missing = grp.filter(p => !me.owned.includes(p));
    if(missing.length !== 1) return;
    const target = missing[0];
    const owner = ownerOf(s, target);
    if(!owner || owner.id === me.id || owner.inJail) return;
    if((owner.houses[target] || 0) > 0) return;
    // Don't ask someone to break up THEIR monopoly.
    if(setBroken(owner.owned, target)) return;
    const key = owner.id + ':' + target;
    if(mem.proposed[key] && c.s.players[me.id].turnsElapsed - mem.proposed[key] < 8) return;
    const price = SPACES[target].price;
    const offer = Math.round(price * rnd(2.6, 3.6) / 10) * 10;
    if(me.money - offer < need + t.reserve * 0.5) return;
    if(!best || offer < best.offer) best = { ownerId: owner.id, target, offer, key };
  });
  if(!best) return null;
  mem.proposed[best.key] = me.turnsElapsed;
  mem.tradeOk = false;
  return ['proposeTrade', best.ownerId, [], [best.target], best.offer, 0, [], []];
}

// ---------------------------------------------------------------
// Buying
// ---------------------------------------------------------------
function wantToBuy(c, pos, price){
  const { s, me, t } = c;
  const sp = SPACES[pos];
  if(me.stunnedActive || me.money < price) return false;
  const after = me.money - price;
  let completes = false, blocks = false, partial = 0;
  if(sp.type === 'property'){
    const grp = L.colorGroupPositions(sp.color);
    partial = grp.filter(p => me.owned.includes(p)).length;
    completes = partial === grp.length - 1;
    blocks = s.players.some(p => !p.bankrupt && p.id !== me.id && grp.filter(q => q !== pos).every(q => p.owned.includes(q)));
  }
  if(completes || blocks) return chance(0.97);
  let need = t.reserve;
  if(sp.type === 'railroad') need *= 0.55;
  if(sp.type === 'utility') need *= 0.8;
  const early = me.owned.length < 3;
  if(early && after >= 50) return chance(0.97);
  if(after < need) return after >= need * 0.45 && chance(0.1);
  return chance(partial > 0 ? Math.min(0.99, t.greed + 0.08) : t.greed);
}

// ---------------------------------------------------------------
// Cards
// ---------------------------------------------------------------
function cardWeight(c, card){
  const { s, me } = c;
  const reached = me.reachedFreeParking;
  const others = s.players.filter(p => !p.bankrupt && p.id !== me.id);
  const anyOppHouses = others.some(p => p.owned.some(pos => (p.houses[pos] || 0) > 0));
  const handMax = L.maxHandSize(me);
  const unowned = SPACES.map((sp, i) => ({ sp, i })).filter(x => isBuyable(x.sp) && !ownerOf(s, x.i) && !(s.upForGrabs || []).includes(x.i));
  let w;
  switch(card.type){
    case 'teleport': {
      if(!reached) return 0;
      const sc = Math.max(...(card.destinations || []).map(p => landingScore(s, me, p, c.t)));
      w = sc > 0 ? 1.4 : 0; break;
    }
    case 'taxation': w = reached && others.length ? 0.5 : 0; break;
    case 'coinbonus': w = 1; break;
    case 'coincurse': w = me.money >= 800 ? 1 : 0; break;
    case 'smallmoves': w = 0.8; break;
    case 'rollboost': w = card.value > 0 ? 1 : (others.length ? 0.7 : 0); break;
    case 'pickup': w = 0.6; break;
    case 'coinsteal': { const n = me.owned.filter(p => !me.mortgaged[p]).length; w = n >= 2 ? 0.5 + 0.15 * n : 0; break; }
    case 'propertytheft': {
      const hasTarget = me.owned.length > 0 && theftTargets(s, me).length > 0 && me.owned.some(p => (me.houses[p] || 0) === 0);
      w = hasTarget ? 1.6 : 0; break;
    }
    case 'custom': w = me.halfChoosingValue != null ? 0 : 1; break;
    case 'slowflips': w = others.length ? 0.8 : 0; break;
    case 'switchrandom': w = 0.4; break;
    case 'skip': w = others.length ? 0.9 : 0; break;
    case 'switch': w = others.length ? 0.4 : 0; break;
    case 'switchany': w = others.length ? 0.3 : 0; break;
    case 'pickupchance': case 'pickupboth': case 'pickupcommunitychest': w = 0.5; break;
    case 'drawcards': w = me.hand.length + 1 <= handMax ? 1.2 : 0.1; break;
    case 'flipdraw': w = me.hand.length + 1 <= handMax ? 1 : 0.1; break;
    case 'buyer': w = unowned.some(x => me.money >= x.sp.price) ? 1.5 : 0; break;
    case 'lottery': w = reached && others.length ? 0.8 : 0; break;
    case 'demolisher': w = anyOppHouses ? 1.5 : 0; break;
    case 'freelo': w = 1.2; break;
    case 'builder': w = L.playerHasMonopoly(me) && buildOptions(s, me).some(o => o.full && me.money >= o.cost) ? 1.6 : 0; break;
    case 'wrongway': w = others.length ? 0.7 : 0; break;
    case 'diced': w = 0.6; break;
    case 'curseddie': w = others.length ? 0.8 : 0; break;
    case 'goanywhere': w = reached ? 1 : 0; break;
    case 'driveby': w = others.length ? 1 : 0; break;
    case 'passby': w = others.length && me.owned.length ? 0.8 : 0; break;
    case 'jumpinplace': w = 0.15; break;
    case 'cardswitch': w = me.hand.length >= 2 && others.some(p => p.hand.length > 0) ? 0.3 : 0; break;
    case 'gamblingluck': w = me.rolledDoubleOnesActive ? 6 : 0; break;
    case 'knockback': case 'knockforward': w = others.length ? 0.4 : 0; break;
    case 'jailed': w = others.length ? 0.5 : 0; break;
    case 'rowdyguest': w = anyOppHouses ? 0.8 : 0.1; break;
    case 'unoreverse': w = 0.4; break;
    case 'extension': w = 0.7; break;
    case 'drivebycoin': w = others.length ? 0.9 : 0; break;
    case 'jailbreak': w = 0; break; // handled in the jail phase
    case 'rentthief': w = activePlayers(s).length >= 3 ? 0.8 : 0; break;
    case 'hardhitter': w = others.length ? 0.8 : 0; break;
    case 'flashsale': w = buildOptions(s, me).filter(o => o.full && me.money >= o.cost * 2).length >= 1 ? 1.2 : 0; break;
    case 'passbyremix': w = others.length ? 0.7 : 0; break;
    case 'stunned': w = others.length ? 0.8 : 0; break;
    case 'giveaway': w = others.length ? 0.4 : 0; break;
    case 'teleportother': w = others.length && me.owned.length ? 0.6 : 0; break;
    case 'averageroll': w = 0.6; break;
    case 'conductor': w = 0.5; break;
    case 'gamblingnight': w = me.money >= 500 ? 0.6 : 0; break;
    case 'oneatatime': w = 0.3; break;
    case 'halfchoosing': w = others.length ? 0.5 : 0; break;
    case 'reroll': w = me.hand.length >= 1 ? 0.2 : 0; break;
    default: w = 0.3;
  }
  if(me.hand.length >= handMax - 1) w *= 1.6; // about to overflow — use it or lose it
  return w;
}

function theftTargets(s, me){
  const targets = [];
  const seen = new Set();
  SPACES.forEach(sp => {
    if(sp.type !== 'property' || seen.has(sp.color)) return;
    seen.add(sp.color);
    const grp = L.colorGroupPositions(sp.color);
    const have = grp.filter(p => me.owned.includes(p));
    if(have.length === grp.length - 1){
      const missing = grp.find(p => !me.owned.includes(p));
      targets.push(missing);
    }
  });
  return targets;
}

function cardCandidates(c){
  const { s, me, t, mem } = c;
  if(me.stunnedActive || (me.turnsElapsed || 0) === 0) return [];
  if((me.cardsPlayedThisTurn || 0) >= L.maxCardsPerTurn(me)) return [];
  if(mem.cardChoice == null) mem.cardChoice = chance(t.cardiness);
  if(!mem.cardChoice) return [];
  const weighted = [];
  me.hand.forEach((card, i) => {
    if(mem.tried[card.id]) return;
    const w = cardWeight(c, card);
    if(w > 0) weighted.push({ i, card, w });
  });
  if(!weighted.length) return [];
  // weighted-random pick, then the rest in descending weight as fallbacks
  const total = weighted.reduce((a, x) => a + x.w, 0);
  let r = Math.random() * total, first = weighted[0];
  for(const x of weighted){ r -= x.w; if(r <= 0){ first = x; break; } }
  mem.pendingTry = first.card.id;
  return [['playCard', first.i]];
}

// ---------------------------------------------------------------
// Phase handlers — each gets the context and returns ordered candidates
// ---------------------------------------------------------------
const PHASES = {
  'pre-roll': (c) => {
    const { s, me } = c;
    const cands = [];
    cands.push(...manageCandidates(c, { allowTrade: true }));
    if(!me.stunnedActive && L.hasAbility(me, 'officer')){
      s.players.filter(p => !p.bankrupt && p.inJail && p.id !== me.id).forEach(p => cands.push(['officerBreakOutOfJail', p.id]));
    }
    cands.push(...cardCandidates(c));
    cands.push(me.skipRollActive ? ['skipRoll'] : ['rollDice']);
    cands.push(['skipRoll'], ['rollDice']);
    return cands;
  },

  'turn-over': (c) => {
    const { s, me } = c;
    if(s.doubleBonus) return [['rollAgain'], ['endTurn']];
    const cands = manageCandidates(c, { allowTrade: false });
    cands.push(['endTurn']);
    return cands;
  },

  'in-jail': (c) => {
    const { s, me } = c;
    const cands = [];
    const jb = me.hand.findIndex(x => x.type === 'jailbreak');
    if(jb >= 0 && !c.mem.tried['jb' + me.turnsElapsed]){ c.mem.tried['jb' + me.turnsElapsed] = true; cands.push(['playCard', jb]); }
    if(me.getOutOfJailFree > 0) cands.push(['useGetOutOfJailFree']);
    cands.push(['rollForJailBreak'], ['serveJailTurn']);
    return cands;
  },

  'awaiting-buy': (c) => {
    const { s, me } = c;
    const pos = s.pendingSpace;
    const sp = SPACES[pos];
    const price = s.buyDiscount ? Math.ceil(sp.price / 2) : sp.price;
    return wantToBuy(c, pos, price) ? [['buyProperty'], ['skipBuy']] : [['skipBuy']];
  },

  'awaiting-steal': (c) => {
    const { s, me } = c;
    const pos = s.pendingSpace;
    const price = SPACES[pos].price * 2;
    const ok = !me.stunnedActive && me.money - price >= c.t.reserve && chance(0.7);
    return ok ? [['stealMortgagedProperty'], ['skipSteal']] : [['skipSteal']];
  },

  'freelo-free-property': () => [['acknowledgeFreeloProperty']],
  'revealing-card': () => [['acknowledgeRevealCard']],

  'confirm-small-move': (c) => {
    const { s, me, t } = c;
    const dir = me.smallMoveDir || 1;
    const here = landingScore(s, me, me.position, t);
    const there = landingScore(s, me, (me.position + dir + 40) % 40, t);
    return [['confirmSmallMove', there > here]];
  },

  'go-bonus-choice': (c) => [chance(0.85) ? ['takeGoBonusMoney'] : ['chooseGoTeleportOption'], ['takeGoBonusMoney']],
  'go-teleport-destination': (c) => [['chooseGoTeleportDestination', bestDestination(c.s, c.me, c.t, { exclude: [0] })], ['chooseGoTeleportDestination', 5]],

  'choosing-go-ability': (c) => {
    const choices = c.s.pendingGoAbilityChoice.choices.slice();
    const weight = { highroller: 3, luckyduck: 2.5, vampire: 2, firstrateduelist: 2, builder: 3, greedylandlord: 3, couponclipper: 3, officer: 2 };
    choices.sort((a, b) => ((weight[b] || 1) + Math.random() * 1.5) - ((weight[a] || 1) + Math.random() * 1.5));
    return choices.map(id => ['chooseGoAbility', id]);
  },

  'trimming-hand': (c) => {
    const { me } = c;
    const scored = me.hand.map((card, i) => ({ i, w: cardWeight(c, card) + Math.random() * 0.3 }));
    scored.sort((a, b) => a.w - b.w);
    return scored.map(x => ['discardCard', me.id, x.i]);
  },

  'upforgrabs-choice': (c) => {
    const pend = c.s.pendingUpForGrabs;
    const opts = pend.positions.filter(pos => wantToBuy(c, pos, SPACES[pos].price))
      .sort((a, b) => landingScore(c.s, c.me, b, c.t) - landingScore(c.s, c.me, a, c.t));
    const cands = opts.map(pos => ['chooseUpForGrabsProperty', pos]);
    cands.push(['skipUpForGrabs']);
    return cands;
  },

  'vampire-steal-placement': (c) => {
    const { me } = c;
    const gains = me.owned.map(pos => ({ pos, g: houseGain(pos, me.houses[pos] || 0) }));
    gains.sort((a, b) => b.g - a.g);
    return gains.map(x => ['placeVampireHouse', x.pos]);
  },

  // ---- coin flips and their "Continue" results ----
  'flipping-flipdraw': () => [['flipCoinsForFlipDraw']],
  'flipdraw-result': () => [['resolveFlipDrawOutcome']],
  'flipping-demolisher': () => [['flipCoinsForDemolisher']],
  'flipping-lottery': () => [['flipCoinsForLottery']],
  'lottery-result': () => [['resolveLotteryOutcome']],
  'flipping-builder': () => [['flipCoinsForBuilder']],
  'flipping-curse': () => [['flipCoinsForCurse']],
  'curse-result': () => [['resolveCurseOutcome']],
  'flipping-gamblingnight': () => [['flipCoinsForGamblingNight']],
  'gamblingnight-result': () => [['resolveGamblingNightOutcome']],
  'flipping-steal': () => [['flipCoinsForSteal']],
  'coinsteal-result': () => [['resolveCoinStealOutcome']],
  'flipping-custom': () => [['flipCoinsForCustom']],
  'custom-result-none': () => [['resolveCustomNoEffect']],
  'flipping-slowflips': () => [['flipCoinsForSlow']],
  'slowflips-result': () => [['resolveSlowFlipsOutcome']],
  'flipping-drivebycoin': () => [['flipCoinsForDriveByCoin']],
  'drivebycoin-result': () => [['resolveDriveByCoinOutcome']],

  'flipping-coins': (c) => {
    const pend = c.s.pendingCardPlay;
    if(!pend.flips) return [['flipCoinsForBonus']];
    // Speed Flips: +5 per heads on the next roll. Use some, not always all.
    const n = Math.floor(Math.random() * (pend.headsCount + 1));
    return [['chooseSpeedFlipBonus', n], ['chooseSpeedFlipBonus', 0]];
  },

  'choosing-luckyduck-flips': (c) => {
    const pend = c.s.pendingLuckyDuckFlip;
    const n = pend.count;
    // Small Moves is the one place a coin is a *direction*, not good/bad.
    const mk = (side) => Array.from({ length: n }, () => side);
    if(pend.resumeFnName === 'resolveSmallMovesFlip') return [['chooseLuckyDuckFlips', mk(chance(0.5) ? 'H' : 'T')]];
    return [['chooseLuckyDuckFlips', mk('H')]];
  },

  // ---- card resolution choices ----
  'choosing-target': (c) => {
    const { s, me, t } = c;
    const card = s.pendingCardPlay.card;
    const self = me.id;
    const notJailed = (p) => !p.inJail;
    const opp = () => pickOpponent(s, me, { eligible: notJailed });
    let preferred = null;
    switch(card.type){
      case 'rollboost': preferred = card.value > 0 ? self : (opp() || {}).id; break;
      case 'extension': preferred = self; break;
      case 'oneatatime': preferred = chance(0.5) ? self : (opp() || {}).id; break;
      case 'taxation': preferred = (opp() || {}).id; break;
      case 'switch': {
        // swap with whoever is in a better spot than me
        const here = landingScore(s, me, me.position, t);
        const better = s.players.filter(p => !p.bankrupt && !p.inJail && p.id !== self)
          .sort((a, b) => landingScore(s, me, b.position, t) - landingScore(s, me, a.position, t));
        preferred = better.length ? better[0].id : null; break;
      }
      case 'cardswitch': preferred = (pickOpponent(s, me, { eligible: p => p.hand.length > 0 }) || {}).id; break;
      default: preferred = (opp() || {}).id;
    }
    return targetChain(s, me, preferred).map(id => ['chooseCardTarget', id]);
  },

  'choosing-switch-first': (c) => [['chooseSwitchAnyFirst', c.me.id], ...targetChain(c.s, c.me, null).map(id => ['chooseSwitchAnyFirst', id])],
  'choosing-switch-second': (c) => {
    const first = c.s.pendingCardPlay.firstId;
    return c.s.players.filter(p => !p.bankrupt && p.id !== first).map(p => ['chooseSwitchAnySecond', p.id]);
  },

  'choosing-destination': (c) => {
    const { s, me, t } = c;
    const pend = s.pendingCardPlay;
    const dests = pend.card.destinations || [];
    if(pend.card.type === 'taxation'){
      const target = s.players[pend.targetId];
      const sorted = dests.slice().sort((a, b) => (SPACES[a].amount || 0) - (SPACES[b].amount || 0));
      const order = target && target.id === me.id ? sorted : sorted.slice().reverse();
      return order.map(p => ['chooseTaxationDestination', p]);
    }
    const sorted = dests.slice().sort((a, b) => (landingScore(s, me, b, t) + Math.random() * 10) - (landingScore(s, me, a, t) + Math.random() * 10));
    return sorted.map(p => ['chooseTeleportDestination', p]);
  },

  'choosing-lottery-destination': (c) => {
    const pend = c.s.pendingCardPlay;
    const exclude = pend.restricted ? [0, 20] : [];
    const best = bestDestination(c.s, c.me, c.t, { exclude });
    return [['chooseLotteryDestination', best], ['chooseLotteryDestination', 5]];
  },
  'choosing-goanywhere-destination': (c) => [['chooseGoAnywhereDestination', bestDestination(c.s, c.me, c.t)], ['chooseGoAnywhereDestination', 5]],

  'choosing-teleportother-destination': (c) => {
    const { s, me } = c;
    const target = s.players[s.pendingCardPlay.targetId];
    // Park them a few squares in front of whichever of my properties
    // is most likely to cost them the most.
    let bestPos = 0, bestE = -Infinity;
    for(let q = 0; q < 40; q++){
      let e = 0;
      for(let d = 2; d <= 12; d++){
        const pos = (q + d) % 40;
        const owner = ownerOf(s, pos);
        if(owner && owner.id === me.id) e += (TWO_DICE[d] / 36) * rentAt(s, pos, target);
        else e -= (TWO_DICE[d] / 36) * 0; // landing elsewhere is neutral for me
      }
      e += Math.random() * 3;
      if(e > bestE){ bestE = e; bestPos = q; }
    }
    return [['chooseTeleportOtherDestination', bestPos], ['chooseTeleportOtherDestination', 1]];
  },

  'choosing-halfchoosing-value': () => [['chooseHalfChoosingValue', 1 + Math.floor(Math.random() * 6)], ['chooseHalfChoosingValue', 3]],

  'choosing-passby-property': (c) => {
    const { s, me } = c;
    const pend = s.pendingCardPlay;
    const mine = me.owned.filter(p => !me.mortgaged[p]);
    // rank by the rent *I* would charge there (rentAt is from a payer's view, so not usable here)
    const charge = (pos) => { const sp = SPACES[pos]; const lvl = me.houses[pos] || 0; return sp.type === 'property' ? L.rentFor(sp, lvl) : (RAILROAD_RENT[Math.max(0, countOfType(me, sp.type) - 1)] || 25); };
    mine.sort((a, b) => charge(b) - charge(a));
    const any = SPACES.map((sp, i) => isBuyable(sp) ? i : -1).filter(i => i >= 0);
    return [...mine.map(p => ['choosePassByProperty', p]), ...any.map(p => ['choosePassByProperty', p])];
  },

  'choosing-cardswitch-theirs': (c) => {
    const target = c.s.players[c.s.pendingCardPlay.targetId];
    return target.hand.map((_, i) => i).sort(() => Math.random() - 0.5).map(i => ['chooseCardSwitchTheirs', i]);
  },
  'choosing-cardswitch-mine': (c) => {
    const { me } = c;
    const scored = me.hand.map((card, i) => ({ i, w: cardWeight(c, card) + Math.random() * 0.3 })).sort((a, b) => a.w - b.w);
    return scored.map(x => ['chooseCardSwitchMine', x.i]);
  },

  'choosing-dice-count': () => [['chooseDiceCount', chance(0.5) ? 3 : 1], ['chooseDiceCount', 3], ['chooseDiceCount', 1]],

  'choosing-custom-dice': (c) => {
    const { s, me, t } = c;
    const n = s.pendingCardPlay.diceToChoose;
    let best = null, bestScore = -Infinity;
    if(n === 2){
      for(let a = 1; a <= 6; a++) for(let b = 1; b <= 6; b++){
        const sc = landingScore(s, me, (me.position + a + b) % 40, t) + (a === b ? 20 : 0) + Math.random() * 12;
        if(sc > bestScore){ bestScore = sc; best = [a, b]; }
      }
    } else {
      for(let a = 1; a <= 6; a++){
        let sc = 0;
        for(let b = 1; b <= 6; b++) sc += landingScore(s, me, (me.position + a + b) % 40, t) / 6;
        sc += Math.random() * 12;
        if(sc > bestScore){ bestScore = sc; best = [a]; }
      }
    }
    return [['chooseCustomDiceValues', best], ['chooseCustomDiceValues', n === 2 ? [3, 4] : [3]]];
  },

  'builder-building': (c) => {
    const { s, me } = c;
    const pend = s.pendingCardPlay;
    if(pend.buildsRemaining <= 0) return [['skipBuilderBuild']];
    const opts = buildOptions(s, me).filter(o => o.full && me.money >= o.cost)
      .sort((a, b) => a.level - b.level);
    return [...opts.map(o => ['buildHouseFromBuilder', o.pos]), ['skipBuilderBuild']];
  },

  'demolisher-destroying': (c) => {
    const { s, me } = c;
    const pend = s.pendingCardPlay;
    if(pend.demolishesRemaining <= 0) return [['skipDemolisherDestroy']];
    const cands = [];
    s.players.forEach(p => {
      if(p.id === me.id || p.bankrupt) return;
      p.owned.forEach(pos => { if((p.houses[pos] || 0) > 0) cands.push({ pos, lvl: p.houses[pos], threat: SPACES[pos].houseCost }); });
    });
    cands.sort((a, b) => (b.lvl - a.lvl) || (b.threat - a.threat));
    return [...cands.map(x => ['demolishHouse', x.pos]), ['skipDemolisherDestroy']];
  },

  'choosing-theft-target': (c) => {
    const pend = c.s.pendingCardPlay;
    return pend.targets.slice().sort(() => Math.random() - 0.5).map(p => ['chooseTheftTarget', p]);
  },
  'choosing-theft-giveback': (c) => {
    const { s, me } = c;
    const give = me.owned.slice().sort((a, b) => ((me.houses[a] || 0) - (me.houses[b] || 0)) || (keepValue(s, me, a) - keepValue(s, me, b)));
    return give.map(p => ['chooseTheftGiveback', p]);
  },

  'distributing-curse': (c) => {
    const others = c.s.players.filter(p => !p.bankrupt && p.id !== c.me.id);
    const poorest = others.slice().sort((a, b) => wealth(c.s, a) - wealth(c.s, b))[0];
    const amounts = {};
    others.forEach(p => { amounts[p.id] = 0; });
    if(poorest) amounts[poorest.id] = 500;
    return [['distributeCurseLoss', amounts]];
  },
  'distributing-unoreverse': (c) => {
    const others = c.s.players.filter(p => !p.bankrupt && p.id !== c.me.id);
    const poorest = others.slice().sort((a, b) => wealth(c.s, a) - wealth(c.s, b))[0];
    const amounts = {};
    others.forEach(p => { amounts[p.id] = 0; });
    if(poorest) amounts[poorest.id] = c.s.pendingUnoReverse.amount;
    return [['distributeUnoReverseRent', amounts]];
  },

  'giveaway-distributing': (c) => {
    const pend = c.s.pendingGiveaway;
    const cands = [];
    // Hand out the least useful cards first; whatever's left over is mine.
    const order = pend.cards.map((card, i) => ({ i, w: cardWeight(c, card) })).sort((a, b) => a.w - b.w);
    pend.remainingPlayerIds.forEach(pid => order.forEach(x => cands.push(['assignGiveawayCard', x.i, pid])));
    return cands;
  },

  'choosing-reroll-items': (c) => {
    const { me } = c;
    const cands = [];
    if(me.hand.length > 0){
      const weakest = me.hand.map((card, i) => ({ i, w: cardWeight(c, card) })).sort((a, b) => a.w - b.w);
      cands.push(['performReroll', [weakest[0].i], []]);
    }
    const junk = me.owned.filter(p => !me.mortgaged[p] && (me.houses[p] || 0) === 0).sort((a, b) => keepValue(c.s, me, a) - keepValue(c.s, me, b));
    if(junk.length) cands.push(['performReroll', [], [junk[0]]]);
    me.owned.forEach(p => cands.push(['performReroll', [], [p]]));
    return cands;
  },
};

// ---------------------------------------------------------------
// Public API
// ---------------------------------------------------------------
function newMem(){
  return {
    traits: makeTraits(),
    bans: {}, banLogLen: -1,
    failStreak: 0, nullStreak: 0,
    turnKey: null, turnActs: 0,
    buildOk: false, tradeOk: false, cardChoice: null,
    tried: {}, pendingTry: null,
    proposed: {},
  };
}

function actionKey(a){ return JSON.stringify(a); }

function decide(state, botId, mem){
  const me = state.players[botId];
  if(!me) return null;
  // A player who just went bankrupt mid-turn is still state.current until
  // someone ends that turn (a human's client does it automatically) — do the same.
  if(me.bankrupt) return state.current === botId && !state.paused ? { type: 'endTurn', args: [] } : null;
  if(!mem.traits) Object.assign(mem, newMem(), { traits: mem.traits || makeTraits() });

  if(state.paused){
    return state.unpauseVotes.includes(botId) ? null : { type: 'voteUnpause', args: [botId] };
  }

  // reset per-turn state whenever a new "turn step" begins
  const turnKey = state.current + ':' + (me.turnsElapsed || 0) + ':' + (state.doublesStreak || 0);
  if(mem.turnKey !== turnKey){
    mem.turnKey = turnKey;
    mem.turnActs = 0;
    mem.tried = {};
    mem.cardChoice = null;
    mem.buildOk = chance(mem.traits.buildiness);
    mem.tradeOk = chance(mem.traits.dealiness);
  }

  const c = { s: state, me, t: mem.traits, mem };

  let cands;
  if(state.pendingTrade){
    if(state.pendingTrade.toId !== botId) return null;
    cands = respondToTrade(c);
  } else {
    if(state.current !== botId) return null;
    const handler = PHASES[state.phase];
    if(!handler){ mem.unknownPhase = state.phase; return null; }
    mem.turnActs++;
    // Runaway guard: far too many actions in one turn step means something
    // is looping — stop fiddling with money/cards and just play it out.
    if(mem.turnActs > 70){ mem.buildOk = false; mem.tradeOk = false; mem.cardChoice = false; }
    cands = handler(c) || [];
  }

  if(mem.banLogLen !== state.log.length){ mem.bans = {}; mem.banLogLen = state.log.length; }
  for(const cand of cands){
    if(!cand) continue;
    if(mem.bans[actionKey(cand)]) continue;
    return { type: cand[0], args: cand.slice(1) };
  }
  return null;
}

// progressed: did the action actually change the game state?
function noteResult(mem, action, progressed, state){
  if(action && action.type === 'playCard' && mem.pendingTry){
    mem.tried[mem.pendingTry] = true;
    mem.pendingTry = null;
  }
  if(progressed){
    mem.failStreak = 0;
    mem.nullStreak = 0;
    return;
  }
  mem.failStreak++;
  mem.banLogLen = state.log.length;
  mem.bans[actionKey([action.type, ...action.args])] = true;
}

function pickName(taken){
  const free = BOT_NAMES.filter(n => !taken.includes(n));
  return pickRandom(free.length ? free : BOT_NAMES);
}

module.exports = { decide, noteResult, newMem, pickName, BOT_NAMES };
