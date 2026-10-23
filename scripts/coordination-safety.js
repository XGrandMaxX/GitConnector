'use strict';

// A successful integration-branch fetch proves access, not fresh team claims.
// Explicitly missing registry is fresh evidence of a new/cleared registry.
function freshness(store, hasRemote = store.hasRemote()) {
  const result = store.lastFetchResult || {};
  return {
    registry: !hasRemote || result.registryFetched === true || result.registryMissing === true,
    integration: !hasRemote || result.integrationFetched === true,
    verified: result.accessProven === true,
  };
}
module.exports = { freshness };
