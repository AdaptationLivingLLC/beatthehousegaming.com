import {mkdirSync,cpSync,readdirSync,rmSync} from 'node:fs';
if (process.env.VERCEL_ENV === 'production') {
  // Bring the database up to date before anything depends on it. The
  // migrations only add tables (CREATE TABLE IF NOT EXISTS) and each
  // file runs once, tracked in schema_migrations. A failure stops the
  // build, so the previous version of the site stays live.
  if (process.env.DATABASE_URL?.trim()) {
    const {execFileSync} = await import('node:child_process');
    execFileSync(process.execPath,['scripts/migrate.mjs'],{stdio:'inherit'});
  }
  await import('./verify-membership-store.mjs');
  if (process.exitCode) process.exit(process.exitCode);
}
const output = 'dist';
rmSync(output,{recursive:true,force:true});
mkdirSync(output+'/js',{recursive:true});
for (const file of readdirSync('.')) {
  if (/\.(html|mp4|m4a|txt|xml|webp|pdf)$/i.test(file) || ['images','css'].includes(file))
    cpSync(file, output+'/'+file, {recursive:true});
}
for (const file of ['utils','storage','paywall','boot-guard','admin-keygen','ui-shell','billing','launch','account','sync','login','track','admin'])
  cpSync('js/'+file+'.js',output+'/js/'+file+'.js');
