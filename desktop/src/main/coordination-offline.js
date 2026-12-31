'use strict';

const eng = require('./engine');

function result(op, args) {
  switch (op) {
    case 'isInitialized': return false;
    case 'lockMap': return {};
    case 'editGuard': return { conflict: false, offline: true };
    case 'summary': return { initialized: false, offline: true, mine: [], others: [], queue: [], waitersByPath: {}, grantedToMe: [] };
    case 'conflictForecast': return { offline: true, risks: [] };
    case 'incoming': return [];
    case 'unpublishedPaths': return [];
    case 'rulesGet': return '';
    case 'teamHints': return [];
    case 'invalidateContext': return null;
    case 'getConfig': return eng.config.isInitialized(args[0]) ? eng.config.loadLocalConfig(args[0]) : null;
    case 'setProfile': return eng.config.updateProfile(args[0], args[1]);
    default: return { ok: false, offline: true, errorCode: 'COORDINATION_OFFLINE', error: 'Team coordination is paused in Offline mode. Local Git remains available.' };
  }
}

module.exports = { result };
