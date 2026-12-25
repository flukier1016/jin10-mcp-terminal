import assert from 'node:assert/strict';
import test from 'node:test';

import { Attendance } from '../dist/core/attendance.js';

test('一直有人要的东西：断开重连不算离开过，走开超过一分钟才从头算', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 1_000_000 });
  const pass = (seconds) => t.mock.timers.tick(seconds * 1000);
  const guests = new Attendance();
  guests.update(['A', 'B']);
  pass(300);
  assert.equal(guests.lasted('A'), 300_000);
  assert.equal(guests.lasted('没人要过'), 0);

  guests.update(['B']);
  assert.equal(guests.has('A'), false);
  assert.equal(guests.lasted('A'), 0, '眼下没人要');
  pass(30);
  guests.update(['A', 'B']);
  assert.equal(guests.lasted('A'), 330_000, '半分钟就回来了，接着原来的算');

  guests.update(['B']);
  pass(61);
  guests.update(['A', 'B']);
  assert.equal(guests.lasted('A'), 0, '走开了一分多钟，从头算');
  assert.equal(guests.lasted('B'), 391_000);
});
