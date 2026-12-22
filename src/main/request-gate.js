'use strict';
// Who may talk to the proxy (3.5.1). It listens on 127.0.0.1 only, and that
// keeps other machines out — but not the web. A page open in the user's
// browser can send requests to http://127.0.0.1:4610, and llama-server tells
// the browser that any site may read its answers: a preflight from
// https://example.com came back 200 with `Access-Control-Allow-Origin:
// https://example.com` and `Allow-Headers: *` (live, 2026-12-14). The proxy
// copies those headers back. Until this file, a site the user merely visited
// could unload their models or hold the GPU with one POST, and with one model
// loaded could send it prompts and read the answers.
//
// Three checks on every request, before its body is read or it is routed:
//
//   Host            must name this PC. A page that points its own domain at
//                   127.0.0.1 (DNS rebinding) still sends that domain as Host.
//   Origin          browsers send it on every cross-origin POST. No header
//                   means not a web page (curl, an SDK, an app's back end):
//                   allowed. A page served from this PC is allowed. Any other
//                   page is refused, and so is `null` (a sandboxed frame).
//   Sec-Fetch-Site  catches the cross-site GET that carries no Origin (an
//                   <img> or <script> tag). A link the user clicks is allowed.
//
// Measured before it went in: of more than 100,000 logged requests from desktop
// programs, none carried an Origin or a Referer.
//
// Two settings widen it, both a list separated by commas or spaces, and `*`
// allows everything: `proxy_allowed_hosts` (another name this PC is reached by)
// and `proxy_allowed_origins` (a web app or browser extension, spelled exactly
// as the browser sends it: `https://chat.example.com`, `chrome-extension://…`).
//
// Not covered: a llama-server's own port. It answers every origin by itself,
// with Sindri or without; that is llama.cpp's behaviour (`--api-key` is its
// answer).

const net = require('node:net');
const { getSetting } = require('./db');

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '[::1]']);
// Names a container on this PC reaches the host by (Docker Desktop, Podman).
// Nobody outside can make a browser send them for a server of their own.
const LOCAL_HOSTS = new Set([...LOOPBACK, 'host.docker.internal', 'gateway.docker.internal', 'host.containers.internal']);

const SETTING_HOSTS = 'proxy_allowed_hosts';
const SETTING_ORIGINS = 'proxy_allowed_origins';

function listSetting(key) {
  return String(getSetting(key, '') || '').split(/[\s,;]+/).map((s) => s.trim().toLowerCase()).filter(Boolean);
}

// "127.0.0.1:4610" -> "127.0.0.1", "[::1]:4610" -> "[::1]", "LocalHost" -> "localhost".
// A header that is not exactly a name and an optional port comes back whole,
// and so matches no allowed name: "127.0.0.1:4610.example.com", "a@127.0.0.1".
function hostName(header) {
  const h = String(header || '').trim().toLowerCase();
  const m = /^(\[[0-9a-f:.]+\]|[a-z0-9._-]+)(?::\d{1,5})?$/.exec(h);
  return m ? m[1] : h;
}

// A Host that is a bare IP address is always allowed. The rebinding attack
// needs a NAME the attacker's DNS answers for — the browser sends that name —
// so an address can only be this proxy reached directly: 127.0.0.2, Docker
// Desktop's host address (192.168.65.254), an IPv4-mapped loopback. (The
// socket itself only ever listens on 127.0.0.1.) Host was never logged, so
// unlike Origin there is no history to measure a stricter rule against.
function isIpLiteral(name) {
  return net.isIP(name.startsWith('[') && name.endsWith(']') ? name.slice(1, -1) : name) !== 0;
}

function hostAllowed(header, extra = []) {
  const name = hostName(header);
  return LOCAL_HOSTS.has(name) || isIpLiteral(name) || extra.includes(name) || extra.includes('*');
}

function originAllowed(origin, extra = []) {
  const o = String(origin || '').trim().toLowerCase();
  if (extra.includes('*') || extra.includes(o)) return true;
  let u;
  try { u = new URL(o); } catch { return false; } // "null" ends here
  return (u.protocol === 'http:' || u.protocol === 'https:') && LOOPBACK.has(u.hostname);
}

// null when the request may go on, else { why, who, message }. `settings`
// is the seam the gate's table test uses; the proxy passes nothing.
function check(req, settings = listSetting) {
  const h = (req && req.headers) || {};

  if (h.host != null && !hostAllowed(h.host, [])) {
    if (!hostAllowed(h.host, settings(SETTING_HOSTS))) {
      const who = hostName(h.host).slice(0, 120);
      return {
        why: 'host', who,
        message: `refused: this request was addressed to "${who}", not to this PC (127.0.0.1 or localhost). `
          + `Sindri answers no other name, so a web page cannot reach it by pointing a domain at 127.0.0.1. `
          + `If "${who}" really is this PC, add it to the ${SETTING_HOSTS} setting.`,
      };
    }
  }

  if (h.origin != null) {
    if (originAllowed(h.origin, [])) return null;
    if (originAllowed(h.origin, settings(SETTING_ORIGINS))) return null;
    const who = String(h.origin).slice(0, 120);
    return {
      why: 'origin', who,
      message: `refused: this request came from a web page (${who}). `
        + 'Sindri answers pages served from this PC and programs that are not web pages; '
        + 'a site you visit cannot use or unload your models. '
        + `To let this one in, add ${who} to the ${SETTING_ORIGINS} setting.`,
    };
  }

  const site = String(h['sec-fetch-site'] || '').toLowerCase();
  const clickedLink = req.method === 'GET' && String(h['sec-fetch-mode'] || '').toLowerCase() === 'navigate';
  if (site === 'cross-site' && !clickedLink && !settings(SETTING_ORIGINS).includes('*')) {
    const who = String(h.referer || '').slice(0, 120);
    return {
      why: 'cross-site', who: who || 'another site',
      message: `refused: this request was made by a web page on another site${who ? ` (${who})` : ''}. `
        + 'Sindri answers pages served from this PC and programs that are not web pages.',
    };
  }
  return null;
}

module.exports = { check, hostName, hostAllowed, originAllowed, SETTING_HOSTS, SETTING_ORIGINS };
