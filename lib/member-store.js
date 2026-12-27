import { get, put } from '@vercel/blob';
import { requireEnv } from './security.js';
import { pgMembers } from './member-store-pg.js';
export function blobOptions() {
  return { access:'private', token:requireEnv('BLOB_READ_WRITE_TOKEN').trim() };
}
async function load(id) {
  const result = await get('memberships/v1/' + id + '.json', { ...blobOptions(), useCache:false });
  if (!result) return null;
  if (result.statusCode !== 200) throw new Error('Membership lookup failed');
  return { value:await new Response(result.stream).json(), etag:result.blob.etag };
}
const blobMembers = {
  async read(id) { return (await load(id))?.value; },
  async change(id, reduce) {
    for (let attempt=0; attempt<5; attempt++) {
      const previous = await load(id);
      const updated = reduce(previous?.value || {});
      if (JSON.stringify(previous?.value) === JSON.stringify(updated)) return;
      try {
        await put('memberships/v1/' + id + '.json', JSON.stringify(updated), {
          ...blobOptions(), addRandomSuffix:false, contentType:'application/json',
          ...(previous ? {allowOverwrite:true, ifMatch:previous.etag} : {allowOverwrite:false}),
        });
        return;
      } catch (error) {
        if (attempt === 4 || !/precondition|already exists|etag|conflict/i.test(error.name + error.message)) throw error;
      }
    }
  },
};

// Which store holds memberships. The Vercel Blob store is used when its
// token is configured; otherwise memberships live in the same Postgres
// database as everything else (table member_records), so the site needs
// only one storage service. BTHG_MEMBER_STORE=postgres forces Postgres.
export function memberStoreKind() {
  if (process.env.BTHG_MEMBER_STORE === 'postgres') return 'postgres';
  if (process.env.BLOB_READ_WRITE_TOKEN?.trim()) return 'blob';
  if (process.env.DATABASE_URL?.trim() || process.env.BTHG_DEV_SERVER === '1') return 'postgres';
  return null;
}
export const members = {
  read(id) { return (memberStoreKind() === 'blob' ? blobMembers : pgMembers).read(id); },
  change(id, reduce) { return (memberStoreKind() === 'blob' ? blobMembers : pgMembers).change(id, reduce); },
};
