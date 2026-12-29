#!/usr/bin/env node
// One-time (and repeatable) move of a plant's root files into its site folder on the data branch.
//
//   GH_TOKEN=<token> node migrate_to_sites.js --dashboard ../OSLU_PlantRound_Dashboard.html [--site oslu] [--name "ONNI South Lake Union"] [--dry-run]
//   GH_TOKEN=<token> node migrate_to_sites.js --dashboard ../OSLU_PlantRound_Dashboard.html --add-only --site cambie-gardens --name "Cambie Gardens" --site-json sites/cambie-gardens.site.json [--dry-run]
//
// What it does, for site <id> (default oslu):
//   data-YYYY-MM.json, notes-YYYY-MM.json, metrics-YYYY-MM.json, limits.json, settings.json  ->  sites/<id>/<same name>
//     * merged by record id: a record already in the site folder is kept as it is, a record only in the root file is added
//     * every record that is added gets "site_id" stamped in (right after its id)
//   sites/<id>/site.json   written only if it does not exist yet (built from the dashboard's built-in OSLU config; an existing one is never overwritten)
//   With --add-only --site-json <file> (a new plant): no root files are moved; only sites/<id>/site.json (from the file) and the sites.json entry are written.
//   sites.json             the site is added to the list (created if missing)
// The root files are never changed or deleted. It can be run again at any time (for example after the last iPad has updated, to pick up a round an old
// copy of the app filed at the root): a second run with nothing new writes nothing. Every write is the apps' own fetch-merge-PUT with its safety guard.
// The token is read from the environment and is never printed.
'use strict';
const fs = require('fs');

const FILE_RE = /^(data|notes|metrics)-\d{4}-\d{2}\.json$/;
const FIXED = ['limits.json', 'settings.json'];

// the apps' own GitHub code, taken out of the page between its markers
function loadCore(html, fetchImpl, repo, branch, token) {
  const i = html.indexOf('// ===== GH CORE BEGIN'), j = html.indexOf('// ===== GH CORE END =====');
  if (i < 0 || j < 0) throw new Error('GH CORE markers not found in the dashboard file');
  const body = html.slice(i, j) + '\nreturn {STORE, setStoreSite, ghFetchRemote, ghMutate, storeLoadObject, storeList, ghExplain, ghRequest, ghPutUrl, ghHdr, utf8ToB64, branch: GH_BRANCH};';
  return new Function('fetch', 'GH_REPO', 'GH_BRANCH', 'GH_TOKEN', 'setTimeout', body)(fetchImpl, repo, branch, token, setTimeout);
}

// OSLU's built-in config as the dashboard defines it (so site.json can never drift from the page)
function builtinSite(html) {
  const r0 = html.indexOf('// ===== RULES BEGIN'), r1 = html.indexOf('// ===== RULES END =====');
  const s0 = html.indexOf('var SITE_OSLU='), s1 = html.indexOf('defaultRules:DEFAULT_RULES};', s0);
  if (r0 < 0 || r1 < 0 || s0 < 0 || s1 < 0) throw new Error('site config not found in the dashboard file');
  return new Function(html.slice(r0, r1) + '\n' + html.slice(s0, s1 + 'defaultRules:DEFAULT_RULES};'.length) + '\nreturn SITE_OSLU;')();
}

function stampSite(rec, site) {              // site_id goes right after id, where new rounds have it
  if (!rec || typeof rec !== 'object' || Array.isArray(rec) || rec.site_id) return rec;
  const o = {}; let done = false;
  for (const k of Object.keys(rec)) { o[k] = rec[k]; if (k === 'id') { o.site_id = site; done = true; } }
  if (!done) o.site_id = site;
  return o;
}
const keyOf = r => (r && typeof r === 'object' && r.id !== undefined) ? 'id:' + r.id : 'json:' + JSON.stringify(r);

// what the site folder is missing from the root copy -> a plan the apps' ghMutate can apply to the FRESH copy, or null
function planMerge(src, site, stamp) {
  return function (dest) {
    const seen = new Set(dest.map(keyOf)), add = [];
    for (const r of src) { const k = keyOf(r); if (!seen.has(k)) { seen.add(k); add.push(stamp ? stampSite(r, site) : r); } }
    return add.length ? { list: dest.concat(add), added: add.length, removed: 0 } : null;
  };
}

async function migrate({ core, site = 'oslu', name = 'ONNI South Lake Union', siteJson, dryRun = false, addOnly = false, log = () => {} }) {
  const out = { files: [], added: 0, wrote: 0, problems: [], siteJson: 'kept', sitesJson: 'kept' };
  const fail = (what, r) => { out.problems.push(what + ': ' + core.ghExplain(r)); log('  PROBLEM ' + what + ': ' + core.ghExplain(r)); };
  const atRoot = fn => { const keep = core.STORE.dir; core.STORE.dir = ''; return fn().finally(() => { core.STORE.dir = keep; }); };
  if (!core.setStoreSite(site)) throw new Error('"' + site + '" is not a valid site id (lowercase letters, digits and single dashes)');

  let names = [];
  if (!addOnly) {
    const ls = await atRoot(() => core.storeList(''));
    if (!ls.ok) { fail('listing the repo root', ls); return out; }
    names = ls.names.filter(n => FILE_RE.test(n) || FIXED.includes(n)).sort();
  }
  if (addOnly) log('Adding a new plant: no root files are moved.');
  else log('Found ' + names.length + ' root file(s) to move into sites/' + site + '/');

  for (const f of names) {
    const src = await atRoot(() => core.ghFetchRemote(f));
    if (!src.ok) { fail('reading ' + f, src); continue; }
    const stamp = true;                       // every record in the site folder says which plant it belongs to
    const dest = await core.ghFetchRemote(f);
    if (!dest.ok) { fail('reading sites/' + site + '/' + f, dest); continue; }
    const plan = planMerge(src.list, site, stamp)(dest.list), n = plan ? plan.added : 0;
    out.files.push({ file: f, root: src.list.length, site: dest.list.length, add: n });
    log('  ' + f + ': ' + src.list.length + ' at root, ' + dest.list.length + ' in site folder, ' + n + ' to add');
    if (!n || dryRun) { out.added += n; continue; }
    const res = await core.ghMutate(f, planMerge(src.list, site, stamp), 'Move ' + f + ' into sites/' + site);
    if (!res.ok) { fail('writing sites/' + site + '/' + f, res); continue; }
    out.added += n; out.wrote++;
  }

  // verify: every id at the root is now in the site folder
  if (!dryRun) {
    for (const f of names) {
      const src = await atRoot(() => core.ghFetchRemote(f)), dest = await core.ghFetchRemote(f);
      if (!src.ok || !dest.ok) { out.problems.push('verify ' + f + ': could not read'); continue; }
      const have = new Set(dest.list.map(keyOf)), miss = src.list.filter(r => !have.has(keyOf(r))).length;
      if (miss) out.problems.push('verify ' + f + ': ' + miss + ' record(s) from the root file are not in the site folder');
    }
    log(out.problems.length ? 'VERIFY FAILED' : 'Verified: every record at the root is in sites/' + site + '/');
  }

  // site.json: never overwritten
  const sj = await core.storeLoadObject('site.json');
  if (!sj.ok) fail('reading site.json', sj);
  else if (sj.missing) {
    out.siteJson = dryRun ? 'would create' : 'created';
    if (!dryRun) {
      const w = await putObject(core, 'sites/' + site + '/site.json', siteJson, null, 'Add site.json for ' + site);
      if (!w.ok) { out.siteJson = 'FAILED'; fail('writing site.json', w); }
    }
  }
  log('  site.json: ' + out.siteJson);

  // sites.json (root): add this site to the list
  const sl = await atRoot(() => core.storeLoadObject('sites.json', true));
  if (!sl.ok) fail('reading sites.json', sl);
  else {
    const list = sl.missing ? { sites: [] } : sl.obj;
    if (!Array.isArray(list.sites)) { out.problems.push('sites.json exists but has no "sites" list; left alone'); }
    else if (!list.sites.some(x => x && x.id === site)) {
      out.sitesJson = dryRun ? 'would add' : 'added';
      if (!dryRun) {
        const w = await putObject(core, 'sites.json', Object.assign({}, list, { sites: list.sites.concat([{ id: site, name }]) }), sl.sha, 'Add ' + site + ' to sites.json');
        if (!w.ok) { out.sitesJson = 'FAILED'; fail('writing sites.json', w); }
      }
    }
  }
  log('  sites.json: ' + out.sitesJson);
  return out;
}

async function putObject(core, path, obj, sha, message) {
  try {
    const body = { message, content: core.utf8ToB64(JSON.stringify(obj, null, 2) + '\n'), branch: core.branch };
    if (sha) body.sha = sha;
    const url = core.ghPutUrl(path);
    const r = await core.ghRequest(url, { method: 'PUT', headers: core.ghHdr(null, true), body: JSON.stringify(body) }, 20000);
    return r.ok ? { ok: true } : { ok: false, reason: 'http', status: r.status };
  } catch (e) { return { ok: false, reason: 'network', error: String(e) }; }
}

module.exports = { migrate, loadCore, builtinSite, planMerge, stampSite };

if (require.main === module) {
  const a = process.argv.slice(2), opt = k => { const i = a.indexOf('--' + k); return i >= 0 ? a[i + 1] : undefined; };
  const token = process.env.GH_TOKEN;
  if (!token) { console.error('Set GH_TOKEN in the environment (the token is never printed).'); process.exit(2); }
  const dash = opt('dashboard'); if (!dash) { console.error('Give --dashboard <path to OSLU_PlantRound_Dashboard.html>'); process.exit(2); }
  const html = fs.readFileSync(dash, 'utf8');
  const repo = /GH_REPO='([^']+)'/.exec(html)[1], branch = /GH_BRANCH='([^']+)'/.exec(html)[1];
  const core = loadCore(html, fetch, repo, branch, token), site = opt('site') || 'oslu', name = opt('name') || 'ONNI South Lake Union';
  const addOnly = a.includes('--add-only'); if (addOnly && !opt('site-json')) { console.error('--add-only needs --site-json <file>'); process.exit(2); }
  if (addOnly && !opt('site')) { console.error('--add-only needs --site <id>'); process.exit(2); }
  const dry = a.includes('--dry-run'); console.log((dry ? 'DRY RUN. ' : '') + 'Repo ' + repo + ', branch ' + branch + ', site ' + site);
  migrate({ core, site, name, siteJson: addOnly ? JSON.parse(fs.readFileSync(opt('site-json'), 'utf8')) : builtinSite(html), dryRun: dry, addOnly, log: console.log })
    .then(r => { console.log('Done: ' + r.added + ' record(s) ' + (dry ? 'to add' : 'added') + ', ' + r.wrote + ' file(s) written, ' + r.problems.length + ' problem(s).'); r.problems.forEach(p => console.log('  - ' + p)); process.exit(r.problems.length ? 1 : 0); })
    .catch(e => { console.error('Stopped: ' + e.message); process.exit(1); });
}
