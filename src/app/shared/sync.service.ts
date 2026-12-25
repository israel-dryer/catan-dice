import {inject, Injectable} from '@angular/core';
import {
  collection,
  doc,
  getDocs,
  writeBatch,
  deleteDoc,
  query,
  Unsubscribe
} from 'firebase/firestore';
import {auth, firestore} from './firebase';
import {AuthService} from './auth.service';
import {db} from './database';
import {mergeGameData} from './merge';
import {StatisticsService} from './statistics.service';
import {clearSyncedDocs, getSyncedDocs, hashDoc, setSyncedDocs} from './sync-state';
import {Game, Player, Roll, Settings} from './types';

const APP_PREFIX = 'catandice';
// Account the local data was last synced with
const SYNCED_UID_KEY = 'CatanDice.syncedUid';
// Account whose cloud data still has to be merged into the local data
const PENDING_MERGE_KEY = 'CatanDice.pendingMergeUid';
// Firestore keeps retrying while offline or over quota, so stop waiting at some point
const UPLOAD_TIMEOUT_MS = 30_000;

@Injectable({
  providedIn: 'root'
})
export class SyncService {
  private readonly authService = inject(AuthService);
  private readonly statisticsService = inject(StatisticsService);
  private unsubscribers: Unsubscribe[] = [];
  private loginSync?: Promise<void>;
  private lastUpload: Promise<void> = Promise.resolve();

  private getUserCollection(collectionName: string) {
    const uid = this.authService.getUserId() ?? auth.currentUser?.uid;
    if (!uid) throw new Error('User not authenticated');
    // Path: users/{uid}/{app}-{collection} e.g. users/abc123/catandice-players
    return collection(firestore, 'users', uid, `${APP_PREFIX}-${collectionName}`);
  }

  // Remove undefined values recursively (Firestore doesn't accept undefined)
  private cleanForFirestore(obj: any): any {
    if (obj === null || obj === undefined) {
      return null;
    }
    if (Array.isArray(obj)) {
      return obj.map(item => this.cleanForFirestore(item));
    }
    if (typeof obj === 'object') {
      const cleaned: any = {};
      for (const [key, value] of Object.entries(obj)) {
        if (value !== undefined) {
          cleaned[key] = this.cleanForFirestore(value);
        }
      }
      return cleaned;
    }
    return obj;
  }

  // Firestore doesn't support nested arrays, so the fair dice pairs are stored as JSON
  private gameToCloud(game: Game): any {
    const cleaned = this.cleanForFirestore(game);
    if (cleaned.state) {
      cleaned.state.fairDiceCollection = JSON.stringify(cleaned.state.fairDiceCollection ?? []);
    }
    return cleaned;
  }

  private gameFromCloud(data: any): Game {
    const dice = data.state?.fairDiceCollection;
    if (typeof dice === 'string') {
      return {...data, state: {...data.state, fairDiceCollection: JSON.parse(dice)}};
    }
    return data;
  }

  async syncToCloud(): Promise<void> {
    const uid = this.authService.getUserId();
    if (!uid) return;

    // Uploading before the merge is done would overwrite cloud records that use the same ids
    if (this.loginSync || localStorage.getItem(PENDING_MERGE_KEY) === uid) {
      await this.onUserLogin();
    }
    await this.upload(uid);
  }

  // Uploads run one at a time, so a slow upload isn't sent again by the next one
  private async upload(uid: string): Promise<void> {
    const upload = this.lastUpload.catch(() => undefined).then(() => this.uploadChanges(uid));
    this.lastUpload = upload;

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('The cloud is not responding. Please try again later.')), UPLOAD_TIMEOUT_MS);
    });
    try {
      await Promise.race([upload, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  // Upload only the documents that differ from the last known cloud version
  private async uploadChanges(uid: string): Promise<void> {
    if (this.authService.getUserId() !== uid && auth.currentUser?.uid !== uid) return;

    const syncedDocs = getSyncedDocs(uid);
    const changes: Record<string, string> = {};
    const batch = writeBatch(firestore);
    const addIfChanged = (collectionName: string, id: number, data: any) => {
      const key = `${collectionName}/${id}`;
      const hash = hashDoc(data);
      if (syncedDocs[key] === hash) return;
      batch.set(doc(this.getUserCollection(collectionName), String(id)), data);
      changes[key] = hash;
    };

    for (const player of await db.players.toArray()) {
      addIfChanged('players', player.id!, this.cleanForFirestore(player));
    }
    for (const game of await db.games.toArray()) {
      addIfChanged('games', game.id!, this.gameToCloud(game));
    }
    for (const roll of await db.rolls.toArray()) {
      addIfChanged('rolls', roll.id!, this.cleanForFirestore(roll));
    }
    const settings = await db.settings.get(1);
    if (settings) {
      addIfChanged('settings', 1, this.cleanForFirestore(settings));
    }

    if (Object.keys(changes).length > 0) {
      await batch.commit();
      setSyncedDocs(uid, {...getSyncedDocs(uid), ...changes});
    }
    localStorage.setItem(SYNCED_UID_KEY, uid);
    console.log('Data synced to cloud');
  }

  private async syncFromCloud(uid: string): Promise<void> {
    const cloudDocs: Record<string, string> = {};

    // Fetch players
    const playersSnapshot = await getDocs(query(this.getUserCollection('players')));
    const cloudPlayers: Player[] = [];
    playersSnapshot.forEach(doc => {
      cloudDocs[`players/${doc.id}`] = hashDoc(doc.data());
      cloudPlayers.push(doc.data() as Player);
    });

    // Fetch games
    const gamesSnapshot = await getDocs(query(this.getUserCollection('games')));
    const cloudGames: Game[] = [];
    gamesSnapshot.forEach(doc => {
      cloudDocs[`games/${doc.id}`] = hashDoc(doc.data());
      cloudGames.push(this.gameFromCloud(doc.data()));
    });

    // Fetch rolls
    const rollsSnapshot = await getDocs(query(this.getUserCollection('rolls')));
    const cloudRolls: Roll[] = [];
    rollsSnapshot.forEach(doc => {
      cloudDocs[`rolls/${doc.id}`] = hashDoc(doc.data());
      cloudRolls.push(doc.data() as Roll);
    });

    // Fetch settings
    const settingsSnapshot = await getDocs(query(this.getUserCollection('settings')));
    let cloudSettings: Settings | null = null;
    settingsSnapshot.forEach(doc => {
      cloudDocs[`settings/${doc.id}`] = hashDoc(doc.data());
      cloudSettings = doc.data() as Settings;
    });

    // Local data that belongs to another account is not merged into this one
    const syncedUid = localStorage.getItem(SYNCED_UID_KEY);
    const isOtherAccount = syncedUid !== null && syncedUid !== uid;
    let changedPlayerIds: number[] = [];

    await db.transaction('rw', db.players, db.games, db.rolls, db.settings, async () => {
      if (cloudPlayers.length > 0 || cloudGames.length > 0) {
        const cloud = {players: cloudPlayers, games: cloudGames, rolls: cloudRolls};
        const local = isOtherAccount
          ? {players: [], games: [], rolls: []}
          : {
            players: await db.players.toArray(),
            games: await db.games.toArray(),
            rolls: await db.rolls.toArray()
          };
        const merged = mergeGameData(cloud, local);
        changedPlayerIds = merged.changedPlayerIds;

        await db.players.clear();
        await db.players.bulkPut(merged.players);
        await db.games.clear();
        await db.games.bulkPut(merged.games);
        await db.rolls.clear();
        await db.rolls.bulkPut(merged.rolls);
      }
      if (cloudSettings) {
        await db.settings.put(cloudSettings, 1);
      }
    });
    setSyncedDocs(uid, cloudDocs);
    localStorage.removeItem(PENDING_MERGE_KEY);

    // These point at records by id, and the ids may have changed
    localStorage.removeItem('CatanDice.activeGame');
    localStorage.removeItem('CatanDice.activePlayer');

    for (const id of changedPlayerIds) {
      await this.statisticsService.updatePlayerStatsById(id);
    }

    console.log('Data synced from cloud');
  }

  async deleteCloudData(): Promise<void> {
    const uid = this.authService.getUserId();
    if (!uid) return;

    clearSyncedDocs();

    // Delete all user data from Firestore
    const collections = ['players', 'games', 'rolls', 'settings'];

    for (const collectionName of collections) {
      const snapshot = await getDocs(this.getUserCollection(collectionName));
      for (const docSnap of snapshot.docs) {
        await deleteDoc(docSnap.ref);
      }
    }

    console.log('Cloud data deleted');
  }

  // Call this when user logs in
  onUserLogin(): Promise<void> {
    this.loginSync ??= this.mergeAndUpload().finally(() => this.loginSync = undefined);
    return this.loginSync;
  }

  private async mergeAndUpload(): Promise<void> {
    const uid = this.authService.getUserId() ?? auth.currentUser?.uid;
    if (!uid) return;
    localStorage.setItem(PENDING_MERGE_KEY, uid);
    // First merge the cloud data into the local data
    await this.syncFromCloud(uid);
    // Then upload the merged result. The data is safe locally, so sign-in doesn't wait for it.
    this.upload(uid).catch(err => console.error('Failed to upload after sign-in:', err));
  }

  // Call this when user logs out
  onUserLogout(): void {
    // Unsubscribe from any real-time listeners
    this.unsubscribers.forEach(unsub => unsub());
    this.unsubscribers = [];
  }
}
