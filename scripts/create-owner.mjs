#!/usr/bin/env node
// ============================================================
// scripts/create-owner.mjs — create (or update) the owner login
//
//   DATABASE_URL=... node scripts/create-owner.mjs you@example.com
//
// The owner account always has app access, with or without a
// subscription, on every device it signs in from.
//
// The password is typed at a hidden prompt, twice. It is never taken
// from the command line (so it cannot land in shell history, and a
// "$" in it cannot be altered by the shell) and never written to disk:
// only its scrypt hash is stored.
//
// Run migrations first:  DATABASE_URL=... node scripts/migrate.mjs
// ============================================================

import { neon } from '@neondatabase/serverless';
import { randomBytes } from 'node:crypto';
import { hashPassword, validateEmail } from '../lib/security.js';

const email = validateEmail(process.argv[2] || '');
if (!email) {
  console.error('Usage: DATABASE_URL=... node scripts/create-owner.mjs you@example.com');
  process.exit(1);
}
if (!process.env.DATABASE_URL) {
  console.error('ERROR: DATABASE_URL not set.');
  process.exit(1);
}
if (!process.stdin.isTTY) {
  console.error('Run this in a terminal so the password can be typed at the prompt.');
  process.exit(1);
}

function ask(label) {
  return new Promise((resolve) => {
    process.stdout.write(label);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (chunk) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          stdin.setRawMode(false);
          stdin.pause();
          stdin.removeListener('data', onData);
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') { process.stdout.write('\n'); process.exit(130); }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

console.log(`Owner login: ${email}`);
const first = await ask('Password (hidden): ');
if (first.length < 10 || first.length > 200) {
  console.error('Use a password of 10 to 200 characters. Nothing was changed.');
  process.exit(1);
}
const second = await ask('Type it again:     ');
if (first !== second) {
  console.error('The two entries did not match. Nothing was changed.');
  process.exit(1);
}

const sql = neon(process.env.DATABASE_URL);
const id = 'u_' + randomBytes(12).toString('hex');
const rows = await sql`
  INSERT INTO users (id, email, password_hash, email_verified_at, role)
  VALUES (${id}, ${email}, ${hashPassword(first)}, NOW(), 'owner')
  ON CONFLICT (email) DO UPDATE
     SET password_hash = EXCLUDED.password_hash,
         email_verified_at = COALESCE(users.email_verified_at, NOW()),
         role = 'owner',
         session_version = users.session_version + 1
RETURNING id, (xmax = 0) AS created`;
console.log(rows[0].created ? 'Owner account created.' : 'Owner account updated (other devices were signed out).');
console.log('Sign in at /login.html with that email and password.');
