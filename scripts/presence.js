'use strict';

/**
 * "Somebody is at their machine", recorded on purpose rather than inferred.
 *
 * THE BUG THIS EXISTS FOR. The team roster dated each person by the newest lock or queue
 * record carrying their name. That is not presence, it is "the last time they claimed or
 * released something" - and a teammate who holds nothing writes nothing, so their clock
 * stops. Reported with a screenshot: the roster said a colleague was last seen 15 hours ago
 * while the two of them were talking on Discord with his app open, and pressing Synchronise
 * changed nothing, because synchronising READS other people's records and writes none of
 * their own. Checked against the real registry afterwards: his newest record was a release
 * from 15.3 hours earlier, and the row beside his name said "nothing held" - which is exactly
 * why there was nothing newer to date him by.
 *
 * It is not only a wrong label. The same figure decides `away`, and `away` is what tells
 * somebody a lock "may be abandoned" and invites a force-unlock. Reading it as absence when
 * a colleague is sitting there working is how a live lock gets taken.
 *
 * WHY A HEARTBEAT AND NOT SOMETHING CLEVERER. There is no server to ask. The registry is the
 * only thing every machine can see, so being present has to be written down like everything
 * else. One record per person, overwritten in place: the registry gains a fixed number of
 * paths, not a growing history.
 *
 * WHY IT IS RATE LIMITED. Every registry write mints an orphan commit and abandons the
 * previous one, so writing on each poll - every eight seconds - would multiply the loose
 * objects git then has to pack. Measured on the Unity project this is built for: 9104 loose
 * objects against a threshold of 6700, from ordinary claim traffic alone. Once every four
 * minutes is frequent enough to stay inside the twelve-minute away threshold with room to
 * spare, and rare enough to be a rounding error next to a working session's claims.
 */

const { pathKey, nowIso } = require('./util');

const PRESENCE_PREFIX = 'presence/';
/** Comfortably inside the default 12-minute away threshold, without writing on every poll. */
const EVERY_MS = 4 * 60 * 1000;

function presenceStorePath(owner) {
  return `${PRESENCE_PREFIX}${pathKey(owner)}.json`;
}

function parse(text) {
  if (!text) return null;
  try { return JSON.parse(text); } catch { return null; }
}

/** Every presence record in the registry. */
function allRecords(store) {
  const out = [];
  for (const p of store.listPrefix(PRESENCE_PREFIX)) {
    const versioned = typeof store.readVersioned === 'function'
      ? store.readVersioned(p)
      : { content: store.read(p), oid: null };
    const rec = parse(versioned.content);
    if (rec && rec.owner) {
      if (versioned.oid) {
        Object.defineProperty(rec, '_storeOid', {
          value: versioned.oid,
          enumerable: false,
          configurable: false,
        });
      }
      out.push(rec);
    }
  }
  return out;
}

/**
 * Record that this machine is here, unless it said so recently enough.
 *
 * Returns the change for the caller to write, or null when nothing is due - the caller is
 * mid-sync and already pushing, so this rides that push rather than starting its own.
 */
function touch(store, cfg, everyMs = EVERY_MS, opts = {}) {
  if (!cfg || !cfg.owner) return null;
  const path = presenceStorePath(cfg.owner);
  const prev = parse(store.read(path));
  const last = prev ? Date.parse(prev.at || 0) || 0 : 0;
  // A record dated in the future is a clock disagreement, not a recent visit; overwrite it.
  // An inactive lease is also always overwritten: this is how somebody who still has
  // repository access rejoins after their machine was offline beyond the lease window.
  if (prev && prev.active !== false && (!opts.verified || prev.verifiedAt) &&
      last && last <= Date.now() && Date.now() - last < everyMs) return null;
  const at = nowIso();
  const rec = {
    owner: cfg.owner,
    at,
    // Presence is an access lease: this record reaches the shared registry only when the
    // same sync can still push to the repository. A revoked client can update its local
    // copy, but cannot renew the lease seen by teammates.
    active: true,
    updatedAt: at,
    // Separate from "the app is alive". Only a successful remote exchange may advance
    // this clock, so DNS/timeout/offline cannot masquerade as repository membership.
    verifiedAt: opts.verified ? at : (prev && prev.verifiedAt) || null,
    integrationBranch: cfg.integrationBranch || null,
  };
  return { path, content: JSON.stringify(rec, null, 2) + '\n' };
}

/** Retire a presence lease without deleting it (a deletion can be resurrected by union). */
function deactivate(ownerOrRecord, reason = 'access-lease-expired') {
  const prev = typeof ownerOrRecord === 'object' && ownerOrRecord ? ownerOrRecord : {};
  const owner = typeof ownerOrRecord === 'string' ? ownerOrRecord : prev.owner;
  if (!owner) return null;
  const at = nowIso();
  const rec = {
    ...prev,
    owner,
    at,
    active: false,
    reason,
    updatedAt: at,
  };
  return { path: presenceStorePath(owner), content: JSON.stringify(rec, null, 2) + '\n' };
}

module.exports = { PRESENCE_PREFIX, EVERY_MS, presenceStorePath, allRecords, touch, deactivate };
