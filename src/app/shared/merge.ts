import {Game, Player, Roll, RosterPlayer} from './types';

export interface GameData {
  players: Player[];
  games: Game[];
  rolls: Roll[];
}

export interface MergeResult extends GameData {
  /** Players whose statistics must be recalculated because games were added or updated. */
  changedPlayerIds: number[];
}

const maxId = (items: { id?: number }[]) => items.reduce((max, x) => Math.max(max, x.id ?? 0), 0);
const normalize = (name: string) => name.trim().toLowerCase();

/**
 * Combine cloud and local data without losing games from either side.
 *
 * Ids are auto-incremented per device, so the same id can mean different records. Cloud ids are
 * kept, and local records that are not in the cloud get new ids. Games are matched by `createdOn`.
 */
export function mergeGameData(cloud: GameData, local: GameData): MergeResult {
  const players = [...cloud.players];
  const games = new Map(cloud.games.map(g => [g.id!, g]));
  const cloudGamesByDate = new Map(cloud.games.map(g => [g.createdOn, g]));
  const playerIds = matchPlayers(cloud, local, cloudGamesByDate);

  // add local players that are not in the cloud
  const cloudHasUser = cloud.players.some(p => p.isUser);
  let nextPlayerId = maxId(cloud.players);
  for (const player of local.players) {
    if (playerIds.has(player.id!)) continue;
    const id = ++nextPlayerId;
    playerIds.set(player.id!, id);
    players.push({...player, id, isUser: cloudHasUser ? 0 : player.isUser});
  }

  const cloudRollsByGame = groupRolls(cloud.rolls);
  const localRollsByGame = groupRolls(local.rolls);
  const mergedRolls = new Map(cloudRollsByGame);
  const changedPlayerIds = new Set<number>();
  let nextGameId = maxId(cloud.games);
  let nextRollId = maxId(cloud.rolls);

  const mapPlayerId = (id: number) => playerIds.get(id) ?? id;
  const mapPlayer = <T extends RosterPlayer | undefined>(p: T): T => p ? {...p, id: mapPlayerId(p.id)} : p;

  for (const game of local.games) {
    const twin = cloudGamesByDate.get(game.createdOn);
    const localRolls = localRollsByGame.get(game.id!) ?? [];
    const cloudRolls = twin ? cloudRollsByGame.get(twin.id!) ?? [] : [];
    if (twin && !isFurtherAlong(game, localRolls, twin, cloudRolls)) continue;

    const gameId = twin?.id ?? ++nextGameId;
    const rolls = localRolls.map((roll, i) => ({
      ...roll,
      id: cloudRolls[i]?.id ?? ++nextRollId,
      gameId,
      playerId: mapPlayerId(roll.playerId)
    }));
    mergedRolls.set(gameId, rolls);

    const lastRoll = game.state.lastRoll;
    const lastRollIndex = lastRoll ? localRolls.findIndex(r => r.id === lastRoll.id) : -1;
    const merged: Game = {
      ...game,
      id: gameId,
      roster: game.roster.map(mapPlayer),
      state: {
        ...game.state,
        nextPlayer: mapPlayer(game.state.nextPlayer),
        prevPlayer: mapPlayer(game.state.prevPlayer),
        lastRoll: rolls[lastRollIndex]
      }
    };
    if (game.winnerId) merged.winnerId = mapPlayerId(game.winnerId);
    games.set(gameId, merged);
    merged.roster.forEach(p => changedPlayerIds.add(p.id));
  }

  return {
    players,
    games: [...games.values()],
    rolls: [...mergedRolls.values()].flat(),
    changedPlayerIds: [...changedPlayerIds]
  };
}

/** Map local player ids to cloud player ids. Each cloud player is matched at most once. */
function matchPlayers(cloud: GameData, local: GameData, cloudGamesByDate: Map<number, Game>) {
  const ids = new Map<number, number>();
  const used = new Set<number>();
  const match = (localId?: number, cloudId?: number) => {
    if (localId === undefined || cloudId === undefined || ids.has(localId) || used.has(cloudId)) return;
    ids.set(localId, cloudId);
    used.add(cloudId);
  };

  // players in the same seat of the same game
  for (const game of local.games) {
    const twin = cloudGamesByDate.get(game.createdOn);
    if (twin) game.roster.forEach((p, i) => match(p.id, twin.roster[i]?.id));
  }
  // same id and name
  for (const p of local.players) {
    match(p.id, cloud.players.find(c => c.id === p.id && normalize(c.name) === normalize(p.name))?.id);
  }
  // the account owner
  match(local.players.find(p => p.isUser)?.id, cloud.players.find(p => p.isUser)?.id);
  // same name
  for (const p of local.players) {
    match(p.id, cloud.players.find(c => !used.has(c.id!) && normalize(c.name) === normalize(p.name))?.id);
  }
  return ids;
}

function groupRolls(rolls: Roll[]) {
  const groups = new Map<number, Roll[]>();
  for (const roll of [...rolls].sort((a, b) => a.id! - b.id!)) {
    const group = groups.get(roll.gameId);
    if (group) group.push(roll);
    else groups.set(roll.gameId, [roll]);
  }
  return groups;
}

function isFurtherAlong(local: Game, localRolls: Roll[], cloud: Game, cloudRolls: Roll[]) {
  if (!!local.completedOn !== !!cloud.completedOn) return !!local.completedOn;
  return localRolls.length > cloudRolls.length;
}
