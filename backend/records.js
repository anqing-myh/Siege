const { compactReplay, replay } = require('./matches');

const MODES = ['pve_expert', 'pve_tongxuan', 'p2p'];

function openRecords(filename, publish, now = Date.now) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(filename);
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS finished (
      id TEXT PRIMARY KEY, mode TEXT NOT NULL, difficulty TEXT, ts INTEGER NOT NULL,
      winner TEXT NOT NULL, plies INTEGER NOT NULL, area0 INTEGER, area1 INTEGER
    );
    CREATE TABLE IF NOT EXISTS history (
      user_id TEXT NOT NULL, match_id TEXT NOT NULL REFERENCES finished(id), mode TEXT NOT NULL,
      ts INTEGER NOT NULL, side INTEGER NOT NULL, outcome TEXT NOT NULL, actions TEXT,
      rating_delta INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, match_id)
    );
    CREATE INDEX IF NOT EXISTS history_recent ON history(user_id, mode, ts DESC, match_id DESC);
    CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, payload TEXT NOT NULL, next INTEGER NOT NULL, tries INTEGER NOT NULL DEFAULT 0, rejected INTEGER);
    -- Split existing human-vs-AI history using the difficulty already stored on the match.
    UPDATE history SET mode = 'pve_' || (SELECT difficulty FROM finished WHERE id = history.match_id)
    WHERE mode = 'pve' AND match_id IN (SELECT id FROM finished WHERE mode = 'pve' AND difficulty IN ('expert', 'tongxuan'));
  `);
  db.exec('BEGIN IMMEDIATE');
  try {
    if (!db.prepare('PRAGMA table_info(finished)').all().some(column => column.name === 'area0')) {
      db.exec('ALTER TABLE finished ADD COLUMN area0 INTEGER; ALTER TABLE finished ADD COLUMN area1 INTEGER');
      const update = db.prepare('UPDATE finished SET area0 = ?, area1 = ? WHERE id = ?');
      const retained = db.prepare('SELECT DISTINCT match_id, actions FROM history WHERE actions IS NOT NULL');
      for (const { match_id, actions } of retained.iterate()) {
        const end = replay(JSON.parse(actions));
        if (end) update.run(end.s0, end.s1, match_id);
      }
    }
    if (!db.prepare('PRAGMA table_info(history)').all().some(column => column.name === 'rating_delta')) {
      db.exec('ALTER TABLE history ADD COLUMN rating_delta INTEGER NOT NULL DEFAULT 0');
    }
    db.exec('COMMIT');
  } catch (e) { db.exec('ROLLBACK'); throw e; }
  const addMatch = db.prepare(`INSERT OR IGNORE INTO finished (id, mode, difficulty, ts, winner, plies, area0, area1)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const addPlayer = db.prepare(`INSERT INTO history (user_id, match_id, mode, ts, side, outcome, actions, rating_delta)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`);
  const prune = db.prepare(`UPDATE history SET actions = NULL WHERE user_id = ? AND mode = ? AND actions IS NOT NULL
    AND match_id NOT IN (SELECT match_id FROM history WHERE user_id = ? AND mode = ? ORDER BY ts DESC, match_id DESC LIMIT 3)`);
  const enqueue = db.prepare('INSERT INTO outbox (id, payload, next) VALUES (?, ?, ?)');
  const counts = db.prepare('SELECT outcome, count(*) AS total FROM history WHERE user_id = ? AND mode = ? GROUP BY outcome');
  const reads = db.prepare(`SELECT match_id AS id, f.mode, difficulty, h.ts, side AS selfIdx, winner, outcome, plies, actions,
      rating_delta AS ratingDelta, CASE side WHEN 0 THEN area0 ELSE area1 END AS selfArea,
      CASE side WHEN 0 THEN area1 ELSE area0 END AS opponentArea
    FROM history h JOIN finished f ON h.match_id = f.id WHERE user_id = ? AND h.mode = ? ORDER BY h.ts DESC, h.match_id DESC LIMIT 20`);
  function save({ id, mode, difficulty = null, end, actions, players, verification }) {
    const bucket = mode === 'pve' ? 'pve_' + difficulty : mode;
    if (!MODES.includes(bucket)) return false;
    const people = [...new Map(players.filter(p => p.userId).map(p => [p.userId, p])).values()];
    if (!people.length) return false;
    const { winner, s0, s1 } = end;
    const areas = [s0, s1];
    const ts = now();
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!addMatch.run(id, mode, difficulty, ts, String(winner), actions.length, s0, s1).changes) {
        db.exec('ROLLBACK'); return false;
      }
      const payload = { matchId: id, season: 'alltime', players: [] };
      for (const { userId, side } of people) {
        const outcome = winner === 'draw' ? 'draw' : winner === side ? 'win' : 'loss';
        const ratingDelta = 0; // AI and private rooms are currently unranked.
        addPlayer.run(userId, id, bucket, ts, side, outcome, JSON.stringify(actions), ratingDelta);
        prune.run(userId, bucket, userId, bucket);
        payload.players.push({ userId, outcome, ratingDelta,
          details: { mode, difficulty, playedAt: ts, plies: actions.length, side, verification,
            selfArea: areas[side], opponentArea: areas[1 - side] } });
      }
      enqueue.run(id, JSON.stringify(payload), ts);
      db.exec('COMMIT');
      return true;
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  }
  function profile(userId) {
    return Object.fromEntries(MODES.map(mode => {
      const totals = { wins: 0, losses: 0, draws: 0 };
      for (const { outcome, total } of counts.all(userId, mode)) totals[{ win: 'wins', loss: 'losses', draw: 'draws' }[outcome]] = total;
      const recent = reads.all(userId, mode).map(({ actions, winner, ...row }) => ({
        ...row, winner: winner === 'draw' ? winner : Number(winner),
        ...(actions ? { blob: compactReplay(JSON.parse(actions)) } : {})
      }));
      return [mode, { totals, recent }];
    }));
  }
  let sending = false;
  async function flush() {
    if (sending || !publish) return;
    sending = true;
    try {
      const rows = db.prepare('SELECT * FROM outbox WHERE rejected IS NULL AND next <= ? ORDER BY next LIMIT 8').all(now());
      for (const row of rows) {
        try {
          const status = await publish(JSON.parse(row.payload));
          if (status === 200 || status === 201) db.prepare('DELETE FROM outbox WHERE id = ?').run(row.id);
          else if ([400, 409, 422].includes(status)) {
            db.prepare('UPDATE outbox SET rejected = ? WHERE id = ?').run(status, row.id);
            console.error('Siege match sync requires review:', row.id, status);
          } else throw new Error('HTTP ' + status);
        } catch {
          db.prepare('UPDATE outbox SET next = ?, tries = tries + 1 WHERE id = ?')
            .run(now() + Math.min(3600, 10 * 2 ** Math.min(row.tries, 9)) * 1000, row.id);
        }
      }
    } finally { sending = false; }
  }
  return { save, profile, flush, close: () => db.close() };
}
module.exports = { openRecords };
