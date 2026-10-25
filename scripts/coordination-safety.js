'use strict';

// A successful integration-branch fetch proves access, not fresh team claims.
// Explicitly missing registry is fresh evidence of a new/cleared registry.
function freshness(store, hasRemote = store.hasRemote()) {
  const result = store.lastFetchResult || {};
  const unchanged = result.registryVerified === true && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.registryTip || '') &&
    typeof store.remoteTip === 'function' && store.remoteTip() === result.registryTip;
  return {
    registry: !hasRemote || result.registryFetched === true || result.registryMissing === true || unchanged,
    integration: !hasRemote || result.integrationFetched === true,
    verified: result.accessProven === true,
  };
}
function maintenanceAllowed(store, hasRemote = store.hasRemote()) {
  return !hasRemote || (store.lastFetchResult?.registryFetched === true && store.lastFetchResult?.integrationFetched === true);
}
module.exports = { freshness, maintenanceAllowed };
