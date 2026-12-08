import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";

export type Board14Notice = {
  board_id: number;
  feed_id: string;
  updated_date: string;
  content_hash: string;
  body_text: string;
};

const body = "Raid Rush: regular solo raid suspended 2026-12-31 through 2027-01-27 (inclusive).\n" +
  "S44, dispatch, and shop supply continue.";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
export const synthetic8499185: Readonly<Board14Notice> = Object.freeze({
  board_id: 14, feed_id: "8499185", updated_date: "2026-11-23T02:01:04.000Z",
  content_hash: digest(body), body_text: body,
});

type Blackout = { fromGameDate: string; untilGameDate: string; supply: "regular-solo" };
const gameDate = /^\d{4}-\d{2}-\d{2}$/;
function validGameDate(date: string) {
  return gameDate.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date;
}

function blackoutFromBody(text: string): Blackout | null {
  const lines = text.split(/\r?\n/).filter(line => line.startsWith("Raid Rush: regular solo raid suspended "));
  if (!lines.length) return null;
  const range = /^Raid Rush: regular solo raid suspended (\S+) through (\S+) \(inclusive\)\.$/.exec(lines[0]!);
  if (lines.length !== 1 || !range?.[1] || !range[2] || !validGameDate(range[1]) ||
    !validGameDate(range[2]) || range[1] > range[2]) throw new Error("invalid_blackout");
  return { fromGameDate: range[1], untilGameDate: range[2], supply: "regular-solo" };
}

export function supplyAvailable(blackout: Blackout | null, supply: "regular-solo" | "S44" | "dispatch" | "shop", date: string) {
  if (!validGameDate(date)) throw new Error("invalid_game_date");
  return !blackout || supply !== blackout.supply || date < blackout.fromGameDate || date > blackout.untilGameDate;
}

export class Board14ReplayLedger {
  readonly #db: DatabaseSync;
  constructor(environment: string) {
    if (environment !== "staging") throw new Error("staging_only");
    this.#db = new DatabaseSync(":memory:");
    this.#db.exec(`
      CREATE TABLE versions (id INTEGER PRIMARY KEY, feed_id TEXT NOT NULL, updated_date TEXT NOT NULL,
        content_hash TEXT NOT NULL, blackout TEXT, UNIQUE(feed_id, updated_date, content_hash));
      CREATE TABLE reviews (version_id INTEGER PRIMARY KEY REFERENCES versions(id));
      CREATE TABLE outbox (version_id INTEGER PRIMARY KEY REFERENCES versions(id));
    `);
  }

  replay(notices: readonly Board14Notice[]) {
    const version = this.#db.prepare(`INSERT INTO versions(feed_id,updated_date,content_hash,blackout)
      VALUES(?,?,?,?) ON CONFLICT(feed_id,updated_date,content_hash) DO NOTHING RETURNING id`);
    const review = this.#db.prepare("INSERT INTO reviews VALUES(?)");
    const outbox = this.#db.prepare("INSERT INTO outbox VALUES(?)");
    let inserted = 0;
    this.#db.exec("BEGIN");
    try {
      for (const notice of notices) {
        if (notice.board_id !== 14 || !/^[1-9]\d{0,19}$/.test(notice.feed_id) ||
          !/(Z|[+-]\d\d:\d\d)$/.test(notice.updated_date) || !Number.isFinite(Date.parse(notice.updated_date)) ||
          !notice.body_text || digest(notice.body_text) !== notice.content_hash) throw new Error("invalid_board14_edition");
        const blackout = blackoutFromBody(notice.body_text);
        const id = version.get(notice.feed_id, new Date(notice.updated_date).toISOString(),
          notice.content_hash, blackout ? JSON.stringify(blackout) : null)?.["id"];
        if (id === undefined) continue;
        review.run(id);
        outbox.run(id);
        inserted++;
      }
      this.#db.exec("COMMIT");
      return inserted;
    } catch (error) {
      this.#db.exec("ROLLBACK");
      throw error;
    }
  }

  entries() {
    return {
      versions: this.#db.prepare("SELECT * FROM versions ORDER BY id").all().map(row => ({
        id: row["id"], feed_id: row["feed_id"], updated_date: row["updated_date"], content_hash: row["content_hash"],
        blackout: row["blackout"] === null ? null : JSON.parse(String(row["blackout"])) as Blackout,
      })),
      reviews: this.#db.prepare("SELECT version_id FROM reviews ORDER BY version_id").all(),
      outbox: this.#db.prepare("SELECT version_id FROM outbox ORDER BY version_id").all(),
    };
  }

  close() { this.#db.close(); }
}

export function replayBoard14Notices(ledger: Board14ReplayLedger, notices: readonly Board14Notice[]) {
  return ledger.replay(notices);
}
