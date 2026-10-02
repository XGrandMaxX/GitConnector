'use strict';

/** Reuse token buckets: no additional transcript scan. Union overlapping sessions rather
 * than doubling simultaneous agents of the same provider. This is an explicitly labelled
 * five-minute activity estimate, NOT connected time, billed time, or exact turn duration. */
function activityOf(slots, from, now, partial = false) {
  const bucketMs = 5 * 60 * 1000;
  let durationMs = 0;
  for (const slot of slots) {
    durationMs += Math.max(0, Math.min(now, slot + bucketMs) - Math.max(from, slot));
  }
  return { durationMs, bucketMs, from, until: now, partial, estimated: true, scope: 'repository' };
}
module.exports = { activityOf };
