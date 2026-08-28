#!/usr/bin/env node
// X OAuth 2.0 PKCE smoke test — proves client credentials, callback wiring,
// and a users/me lookup end to end. Zero dependencies. Costs ~one metered read.
//
// Usage: node tools/auth-smoke.mjs
// Reads X_CLIENT_ID / X_CLIENT_SECRET (or NPHARD_X_-prefixed) from the
// environment, falling back to the nearest .env up the tree.
// Requires http://localhost:8787/auth/callback registered as a callback URI
// in the app's User authentication settings.

import { createServer } from "node:http";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync, existsSync } from "node:fs";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const here = dirname(fileURLToPath(import.meta.url));
for (const p of [join(here, "../.env"), join(here, "../../.env"), join(here, "../../../.env")]) {
  if (!existsSync(p)) continue;
  for (const line of readFileSync(p, "utf8").split("\n")) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !(m[1] in process.env)) process.env[m[1]] = m[2];
  }
}

const CLIENT_ID = process.env.X_CLIENT_ID || process.env.NPHARD_X_CLIENT_ID;
const CLIENT_SECRET = process.env.X_CLIENT_SECRET || process.env.NPHARD_X_CLIENT_SECRET;
if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error("missing X_CLIENT_ID / X_CLIENT_SECRET (or NPHARD_X_-prefixed) in env or .env");
  process.exit(1);
}

const PORT = 8787;
const REDIRECT = `http://localhost:${PORT}/auth/callback`;
const b64url = (buf) => buf.toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const verifier = b64url(randomBytes(32));
const challenge = b64url(createHash("sha256").update(verifier).digest());
const state = b64url(randomBytes(16));

const authorize = new URL("https://x.com/i/oauth2/authorize");
authorize.searchParams.set("response_type", "code");
authorize.searchParams.set("client_id", CLIENT_ID);
authorize.searchParams.set("redirect_uri", REDIRECT);
authorize.searchParams.set("scope", "tweet.read users.read");
authorize.searchParams.set("state", state);
authorize.searchParams.set("code_challenge", challenge);
authorize.searchParams.set("code_challenge_method", "S256");

const server = createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  if (url.pathname !== "/auth/callback") {
    res.writeHead(404).end();
    return;
  }
  const fail = (msg) => {
    res.writeHead(200, { "Content-Type": "text/plain" }).end(`✗ ${msg} — see terminal`);
    console.error(`✗ ${msg}`);
    process.exit(1);
  };
  const denied = url.searchParams.get("error");
  if (denied) return fail(`authorization denied: ${denied}`);
  if (url.searchParams.get("state") !== state) return fail("state mismatch");

  const tokenRes = await fetch("https://api.x.com/2/oauth2/token", {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Authorization: "Basic " + Buffer.from(`${CLIENT_ID}:${CLIENT_SECRET}`).toString("base64"),
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code: url.searchParams.get("code"),
      redirect_uri: REDIRECT,
      code_verifier: verifier,
    }),
  });
  const token = await tokenRes.json();
  if (!token.access_token) return fail(`token exchange failed: ${JSON.stringify(token)}`);

  const meRes = await fetch("https://api.x.com/2/users/me", {
    headers: { Authorization: `Bearer ${token.access_token}` },
  });
  const me = await meRes.json();
  if (!me.data) return fail(`users/me failed: ${JSON.stringify(me)}`);

  res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
  res.end(`✓ verified as @${me.data.username} (${me.data.name}). The polycule sees you. You can close this tab.`);
  console.log(`✓ full loop verified — logged in as @${me.data.username} (id ${me.data.id})`);
  console.log(`  scopes granted: ${token.scope}`);
  server.close();
  process.exit(0);
});

server.listen(PORT, () => {
  console.log(`listening on ${REDIRECT}`);
  console.log(`open to authorize:\n  ${authorize.href}`);
  execFile("open", [authorize.href], () => {});
});

setTimeout(() => {
  console.error("✗ timed out after 10 minutes without a callback");
  process.exit(1);
}, 600_000).unref?.();
