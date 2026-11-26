'use strict';
const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const current = require('./media/current.js');
const ordering = require('./media/ordering.js');
const tests = [];
const test = (name, fn) => tests.push([name, fn]);
const ids = values => Array.from(values, value => value?.id);
const week = 7 * 24 * 60 * 60;
const now = 1800000000;
function frozen(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(frozen); }
  return value;
}

test('the current window is exactly seven elapsed days', () => {
  assert.equal(current.WINDOW_SECONDS, week);
  assert.equal(current.isRecent(now, now), true);
  assert.equal(current.isRecent(now - week + 0.001, now), true);
  assert.equal(current.isRecent(now - week, now), false);
  assert.equal(current.isRecent(now - week - 0.001, now), false);
  assert.equal(current.isRecent(now + 0.001, now), false);
});
test('Unix epoch and pre-1970 timestamps are dates rather than missing values', () => {
  assert.equal(current.isRecent(0, 0), true);
  assert.equal(current.isRecent(0, week - 1), true);
  assert.equal(current.isRecent(0, week), false);
  assert.equal(current.isRecent(-100, -50), true);
  assert.equal(current.isRecent(-100, -101), false);
  assert.equal(current.nextExpiry([{modified:0}], 0), week);
  assert.equal(current.nextExpiry([{modified:-100}], -50), week - 100);
});
test('unknown, nonnumeric and nonfinite dates never enter Current', () => {
  for (const value of [undefined, null, '', '1800000000', new Date(now * 1000), false, {}, [], NaN, Infinity, -Infinity]) {
    assert.equal(current.isRecent(value, now), false);
    assert.deepEqual(current.select([{id:'invalid', modified:value}], now), []);
    assert.equal(current.nextExpiry([{modified:value}], now), null);
  }
});
test('invalid current time gives an empty selection and no next update', () => {
  const groups = [{id:'recent', modified:now}];
  for (const value of [undefined, null, '1800000000', new Date(now * 1000), {}, NaN, Infinity, -Infinity]) {
    assert.equal(current.isRecent(now, value), false);
    assert.deepEqual(current.select(groups, value), []);
    assert.equal(current.nextExpiry(groups, value), null);
  }
});
test('selection excludes older, future and unknown groups and sorts newest first', () => {
  const groups = [
    {id:'old', modified:now-week}, {id:'older-current', modified:now-week+1},
    {id:'unknown'}, {id:'future', modified:now+1},
    {id:'newest', modified:now}, {id:'middle', modified:now-100}
  ];
  assert.deepEqual(ids(current.select(groups, now)), ['newest', 'middle', 'older-current']);
});
test('equal timestamps use shared deterministic ordering ties', () => {
  const groups = [
    {id:'g10', label:'Same', entry_path:'same.py', modified:now},
    {id:'g2', label:'same', entry_path:'same.py', modified:now},
    {id:'g1', label:'Alpha', entry_path:'other.py', modified:now}
  ];
  assert.deepEqual(ids(current.select(groups, now)), ids(ordering.groups(groups, undefined, 'modified')));
  assert.deepEqual(ids(current.select(groups.slice().reverse(), now)), ids(current.select(groups, now)));
});
test('next update chooses the earliest current expiration', () => {
  const groups = [{modified:now}, {modified:now-100}, {modified:now-week}, {modified:now-week-10}];
  assert.equal(current.nextExpiry(groups, now), now - 100 + week);
  assert.equal(current.nextExpiry([{modified:now-week}], now), null);
  assert.equal(current.nextExpiry([{modified:now-week+0.25}], now), now + 0.25);
});
test('future timestamps schedule entry into Current and later schedule expiration', () => {
  const future = now + 30;
  const groups = [{id:'future', modified:future}];
  assert.deepEqual(current.select(groups, now), []);
  assert.equal(current.nextExpiry(groups, now), future);
  assert.deepEqual(ids(current.select(groups, future)), ['future']);
  assert.equal(current.nextExpiry(groups, future), future + week);
  assert.deepEqual(current.select(groups, future + week), []);
  assert.equal(current.nextExpiry(groups, future + week), null);
});
test('future entry and present expiry compete for the nearest strictly future update', () => {
  assert.equal(current.nextExpiry([{modified:now-week+10}, {modified:now+20}], now), now+10);
  assert.equal(current.nextExpiry([{modified:now-week+30}, {modified:now+20}], now), now+20);
  assert.equal(current.nextExpiry([{modified:now-week}, {modified:now+20}], now), now+20);
});
test('empty and malformed lists are safe and never produce current entries', () => {
  for (const groups of [undefined, null, {}, 'groups', 3]) {
    assert.deepEqual(current.select(groups, now), []);
    assert.equal(current.nextExpiry(groups, now), null);
  }
  assert.deepEqual(current.select([null, undefined, {}, {modified:'invalid'}], now), []);
  assert.equal(current.nextExpiry([null, undefined, {}, {modified:'invalid'}], now), null);
});
test('selection and scheduling never change group objects or input order', () => {
  const groups = frozen([
    {id:'older', modified:now-10, members:['r1']},
    {id:'newer', modified:now, members:['r2']},
    {id:'future', modified:now+5}, {id:'old', modified:now-week}
  ]);
  const before = JSON.stringify(groups);
  const selected = current.select(groups, now);
  assert.notEqual(selected, groups);
  assert.equal(selected.every(group => groups.includes(group)), true);
  assert.equal(current.nextExpiry(groups, now), now+5);
  assert.equal(JSON.stringify(groups), before);
});
test('the helper uses explicit time and never reads the local clock', () => {
  const browser = vm.createContext({Date:{now(){throw new Error('unexpected local clock');}}});
  for (const file of ['ordering.js', 'current.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'media', file), 'utf8'), browser, {filename:file});
  }
  assert.equal(browser.ExperimentCurrent.isRecent(now-10, now), true);
  assert.deepEqual(ids(browser.ExperimentCurrent.select([{id:'a', modified:now}], now)), ['a']);
  assert.equal(browser.ExperimentCurrent.nextExpiry([{modified:now}], now), now+week);
});
test('browser UMD and CommonJS match for selection, boundaries and scheduling', () => {
  const browser = vm.createContext({});
  for (const file of ['ordering.js', 'current.js']) {
    vm.runInContext(fs.readFileSync(path.join(__dirname, 'media', file), 'utf8'), browser, {filename:file});
  }
  const groups = [
    {id:'b', label:'Beta', modified:now-50}, {id:'a', label:'Alpha', modified:now-50},
    {id:'future', modified:now+10}, {id:'old', modified:now-week}, {id:'unknown'}
  ];
  assert.equal(browser.ExperimentCurrent.WINDOW_SECONDS, current.WINDOW_SECONDS);
  for (const time of [now, now+10, now+week, NaN]) {
    assert.deepEqual(ids(browser.ExperimentCurrent.select(groups, time)), ids(current.select(groups, time)));
    assert.equal(browser.ExperimentCurrent.nextExpiry(groups, time), current.nextExpiry(groups, time));
  }
  for (const value of [now, now-week, now+1, undefined, null, '1800000000']) {
    assert.equal(browser.ExperimentCurrent.isRecent(value, now), current.isRecent(value, now));
  }
});
for (const [name, fn] of tests) { fn(); process.stdout.write('ok - '+name+'\n'); }
process.stdout.write(tests.length+' Current window checks passed.\n');
