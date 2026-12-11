// Test fixture: a tiny synthetic GTFS feed (bus, light rail, a rapid bus line without a shape).
// node scripts/test/transit-feed.mjs out.zip
import { zipSync, strToU8 } from 'fflate';
import fs from 'node:fs';
const f = {};
f['agency.txt'] = 'agency_id,agency_name\n1,"Test Transit, Inc."\n';
f['routes.txt'] = 'route_id,route_short_name,route_long_name,route_type,route_color\n5,5,Route 5,3,\n901,Blue,METRO Blue Line,0,\n921,A,METRO A Line,3,\n';
f['calendar.txt'] = 'service_id,monday,tuesday,wednesday,thursday,friday,saturday,sunday,start_date,end_date\nWK,1,1,1,1,1,0,0,20260101,20271231\n';
f['stops.txt'] = 'stop_id,stop_name,stop_lat,stop_lon\nA,"Downtown, East",44.9778,-93.2650\nB,Mid,44.95,-93.20\nC,End,44.9537,-93.0900\nD,Airport,44.8848,-93.2223\n';
f['shapes.txt'] = 'shape_id,shape_pt_lat,shape_pt_lon,shape_pt_sequence\nS1,44.9778,-93.2650,1\nS1,44.96,-93.23,2\nS1,44.95,-93.20,3\nS1,44.952,-93.15,4\nS1,44.9537,-93.0900,5\nS2,44.9778,-93.2650,1\nS2,44.93,-93.24,2\nS2,44.8848,-93.2223,3\n';
let trips = 'route_id,service_id,trip_id,shape_id\n', st = 'trip_id,arrival_time,departure_time,stop_id,stop_sequence\n';
const hm = s => `${String(Math.floor(s/3600)).padStart(2,'0')}:${String(Math.floor(s/60)%60).padStart(2,'0')}:00`;
let n = 0;
for (let t = 5*3600; t < 25*3600; t += 600) {
  trips += `5,WK,b${n},S1\n`; st += `b${n},${hm(t)},${hm(t)},A,1\nb${n},${hm(t+900)},${hm(t+900)},B,2\nb${n},${hm(t+1800)},${hm(t+1800)},C,3\n`; n++;
  if (t < 23*3600) { trips += `901,WK,r${n},S2\n`; st += `r${n},${hm(t)},${hm(t)},A,1\nr${n},${hm(t+1500)},${hm(t+1500)},D,2\n`; n++; }
  if (t > 6*3600 && t < 20*3600) { trips += `921,WK,x${n},\n`; st += `x${n},${hm(t)},${hm(t)},C,1\nx${n},${hm(t+1200)},${hm(t+1200)},B,2\n`; n++; }
}
f['trips.txt'] = trips; f['stop_times.txt'] = st;
fs.writeFileSync(process.argv[2], zipSync(Object.fromEntries(Object.entries(f).map(([k, v]) => [k, strToU8(v)]))));
