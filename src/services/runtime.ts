import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { RatingBook } from "../elo/engine.ts";
import { RULES } from "../elo/rules/index.ts";

/**
 * Rebuilds the rating book from the `ratings` table (latest rating per series and rated-match
 * counts), so a restart continues exactly where the services stopped (N-060). Pre-match
 * snapshots for later official corrections are reconstructed from the rows before the fixture's
 * first rating row.
 */
export async function restoreBook(db: Db): Promise<RatingBook> {
  const book = new RatingBook(RULES);
  const latest = await db.execute(sql`select distinct on (club_id) club_id, rating from ratings r
    order by club_id, ts desc, (select apply_seq from results x where x.fixture_id = r.result_id) desc nulls last`);
  for (const r of latest as unknown as { club_id: string; rating: string }[]) book.set(r.club_id, Number(r.rating));
  const counts = await db.execute(sql`
    select club_id, count(distinct result_id)::int as n from ratings
    where result_id not like 'regress:%' and result_id not like '%#c%' group by club_id`);
  for (const r of counts as unknown as { club_id: string; n: number }[]) book.setMatchCount(r.club_id, r.n);
  book.snapshotLoader = async (fixtureId: string) => {
    const like = `${fixtureId}#c%`;
    const rows = await db.execute(sql`
      with s as (
        select club_id, ts, rating, result_id, lag(rating) over (partition by club_id order by ts, (select apply_seq from results x where x.fixture_id = ratings.result_id) nulls first) as prev
        from ratings where club_id in (select club_id from ratings where result_id = ${fixtureId})
      ), f as (select club_id, min(ts) as ts from s where result_id = ${fixtureId} group by club_id)
      select s.club_id,
        min(case when s.result_id = ${fixtureId} then coalesce(s.prev, ${book.initial}) end) as before,
        sum(case when s.result_id = ${fixtureId} or s.result_id like ${like} then s.rating - coalesce(s.prev, ${book.initial}) else 0 end) as total,
        sum(case when s.result_id like ${like} then 1 else 0 end)::int as corrections,
        (select count(distinct r.result_id)::int from ratings r where r.club_id = s.club_id and r.ts < f.ts
           and r.result_id not like 'regress:%' and r.result_id not like '%#c%') as n
      from s join f on f.club_id = s.club_id group by s.club_id, f.ts`);
    return rows as unknown as { club_id: string; before: string | null; total: string; n: number; corrections: number }[];
  };
  return book;
}
