import {mkdirSync,cpSync,readdirSync,rmSync} from 'node:fs';
if (process.env.VERCEL_ENV === 'production') {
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
for (const file of ['utils','storage','paywall','boot-guard','admin-keygen','ui-shell','billing','launch'])
  cpSync('js/'+file+'.js',output+'/js/'+file+'.js');
