import test from 'node:test';
import assert from 'node:assert/strict';
import {weeklyFloorWindow,weeklyFloorWindowForPeriod} from '../weekly-floors.js';
const cases=[
 ['2026-12-08T20:00:00Z','2026-12-03','2026-12-02T09:00:00.000Z'],
 ['2026-12-09T08:59:59.999Z','2026-12-03','2026-12-02T09:00:00.000Z'],
 ['2026-12-09T09:00:00Z','2026-12-10','2026-12-09T09:00:00.000Z'],
 ['2026-12-10T15:00:00Z','2026-12-10','2026-12-09T09:00:00.000Z'],
 ['2026-12-16T09:00:00Z','2026-12-17','2026-12-16T09:00:00.000Z'],
 ['2026-12-30T09:00:00Z','2026-12-31','2026-12-30T09:00:00.000Z'],
 ['2027-01-06T09:00:00Z','2027-01-07','2027-01-06T09:00:00.000Z']
];
for(const [now,key,at] of cases)test('Wednesday noon boundary '+now,()=>{
 const w=weeklyFloorWindow(now);assert.equal(w.periodKey,key);assert.equal(w.scheduledAt,at);
 assert.equal(Date.parse(w.scheduledAt)-Date.parse(w.startAt),7*86400000);
 assert.equal(new Date(w.scheduledAt).getUTCDay(),3);
 assert.equal(new Date(w.calendarStartAt).getUTCDay(),4); // Friday midnight Jordan = Thursday 21:00 UTC.
 assert.equal(weeklyFloorWindowForPeriod(key).scheduledAt,at);
});
test('invalid dates and non-Thursday accounting periods are rejected',()=>{
 assert.throws(()=>weeklyFloorWindow('invalid'),/invalid_date/);
 for(const key of ['invalid','2026-12-09','2026-99-99'])assert.throws(()=>weeklyFloorWindowForPeriod(key),/invalid_floor_period/);
});
