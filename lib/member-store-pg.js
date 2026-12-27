// ============================================================
// lib/member-store-pg.js — membership projection stored in Postgres
//
// Same two-method interface as the Vercel Blob store in
// lib/member-store.js (read / change), so lib/members.js and the
// webhook run unchanged on either. Values are kept as JSON text so a
// record reads back byte-for-byte as it was written, and every write
// is guarded by a version number so two webhook deliveries arriving
// together cannot overwrite each other.
// ============================================================

import { getSql } from './db.js';

async function load(id) {
  const sql = getSql();
  const rows = await sql`SELECT value, version FROM member_records WHERE id = ${id} LIMIT 1`;
  if (rows.length === 0) return null;
  return { value: JSON.parse(rows[0].value), version: Number(rows[0].version) };
}

export const pgMembers = {
  async read(id) {
    return (await load(id))?.value;
  },

  async change(id, reduce) {
    const sql = getSql();
    for (let attempt = 0; attempt < 5; attempt++) {
      const previous = await load(id);
      const updated = reduce(previous?.value || {});
      if (JSON.stringify(previous?.value) === JSON.stringify(updated)) return;
      const text = JSON.stringify(updated);
      const done = previous
        ? await sql`
            UPDATE member_records
               SET value = ${text}, version = version + 1, updated_at = NOW()
             WHERE id = ${id} AND version = ${previous.version}
         RETURNING id`
        : await sql`
            INSERT INTO member_records (id, value) VALUES (${id}, ${text})
            ON CONFLICT (id) DO NOTHING
         RETURNING id`;
      if (done.length > 0) return;
    }
    throw new Error('Membership write conflict');
  },
};
