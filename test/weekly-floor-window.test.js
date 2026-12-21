import test from 'node:test';
import assert from 'node:assert/strict';
import {weeklyFloorWindow,weeklyFloorWindowForPeriod,WEEKLY_FLOOR_SCHEDULE} from '../weekly-floors.js';
const cases=[
 ['2026-12-09T08:59:59.999Z','2026-12-03','2026-12-02T09:00:00.000Z'],
 ['2026-12-09T09:00:00Z','2026-12-10','2026-12-09T09:00:00.000Z'],
 ['2026-12-23T09:00:00Z','2026-12-17','2026-12-16T09:00:00.000Z'],
 ['2026-12-23T20:59:59.999Z','2026-12-17','2026-12-16T09:00:00.000Z'],
 ['2026-12-23T21:00:00Z','2026-12-24','2026-12-23T21:00:00.000Z'],
 ['2026-12-24T09:00:00Z','2026-12-24','2026-12-23T21:00:00.000Z'],
 ['2026-12-30T20:59:59.999Z','2026-12-24','2026-12-23T21:00:00.000Z'],
 ['2026-12-30T21:00:00Z','2026-12-31','2026-12-30T21:00:00.000Z'],
 ['2027-01-06T21:00:00Z','2027-01-07','2027-01-06T21:00:00.000Z']
];
for(const [now,key,at] of cases)test('floor schedule boundary '+now,()=>{
 const w=weeklyFloorWindow(now);
 assert.equal(w.periodKey,key);assert.equal(w.scheduledAt,at);
 const hours=key==='2026-12-24'?180:168;
 assert.equal(Date.parse(w.scheduledAt)-Date.parse(w.startAt),hours*3600000);
 assert.equal(weeklyFloorWindowForPeriod(key).scheduledAt,at);
});
test('new midnight schedule retains old weekly keys and closes the transition activity gap',()=>{
 assert.equal(WEEKLY_FLOOR_SCHEDULE,'Thursday 00:00 Asia/Amman');
 const first=weeklyFloorWindowForPeriod('2026-12-24');
 assert.equal(first.startAt,'2026-12-16T09:00:00.000Z');
 assert.equal(first.scheduledAt,'2026-12-23T21:00:00.000Z');
 assert.equal(weeklyFloorWindowForPeriod('2026-12-17').scheduledAt,'2026-12-16T09:00:00.000Z');
 assert.equal(weeklyFloorWindowForPeriod('2026-12-31').startAt,first.scheduledAt);
});
test('invalid dates and non-Thursday periods are rejected',()=>{
 assert.throws(()=>weeklyFloorWindow('invalid'),/invalid_date/);
 for(const key of ['invalid','2026-12-09','2026-99-99'])assert.throws(()=>weeklyFloorWindowForPeriod(key),/invalid_floor_period/);
});
