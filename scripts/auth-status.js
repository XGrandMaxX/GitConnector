'use strict';

// Only explicit credential failures justify asking a person to sign in. A denied
// project/branch, unavailable server or slow local Git read is not a login verdict.
function needsSignIn(detail) {
  const text = String(detail || '');
  return /cannot prompt|terminal prompts? (?:have been |are )?disabled|could not read (?:username|password)|authentication failed|http basic[^\r\n]*access denied|\b401\s+unauthorized\b|(?:http(?:\/[\d.]+)?(?:\s+status)?|status(?:\s+code)?|returned\s+error)\s*[:=]?\s*401\b/i.test(text);
}

module.exports = { needsSignIn };
