// Time-window selection for the Current section. Times are explicit Unix seconds.
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory(require('./ordering.js'));
  else root.ExperimentCurrent = factory(root.ExperimentOrdering);
})(globalThis, function (ordering) {
  'use strict';
  const WINDOW_SECONDS = 7 * 24 * 60 * 60;
  const list = value => Array.isArray(value) ? value : [];

  function isRecent(value, nowSeconds) {
    if (!Number.isFinite(value) || !Number.isFinite(nowSeconds)) return false;
    const age = nowSeconds - value;
    return age >= 0 && age < WINDOW_SECONDS;
  }

  function select(groups, nowSeconds) {
    return ordering.groups(list(groups).filter(group => isRecent(group?.modified, nowSeconds)), undefined, 'modified');
  }

  // Return the next membership change as an absolute time, not a timer delay.
  // Future dates become eligible at their timestamp; current dates expire after seven days.
  function nextExpiry(groups, nowSeconds) {
    if (!Number.isFinite(nowSeconds)) return null;
    let next = null;
    for (const group of list(groups)) {
      const modified = group?.modified;
      if (!Number.isFinite(modified)) continue;
      const change = modified > nowSeconds ? modified : isRecent(modified, nowSeconds) ? modified + WINDOW_SECONDS : null;
      if (Number.isFinite(change) && change > nowSeconds && (next === null || change < next)) next = change;
    }
    return next;
  }

  return {WINDOW_SECONDS, isRecent, select, nextExpiry};
});
