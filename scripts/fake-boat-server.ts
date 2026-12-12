// The stand-in boat API from the tests, as a server on a fixed port, with one "small" sandbox in
// it. For trying the CLI or the Worker by hand without a boat account:
//
//   node scripts/fake-boat-server.ts            # listens on 127.0.0.1:8790
//   BOAT_API_BASE=http://127.0.0.1:8790/api/v1 BOAT_API_KEY=boat_test_0123456789abcdefSECRETKEY \
//     node dist/theseus.mjs grow bx_demo0001
import { FakeBoat } from '../test/fake-boat.ts';

const port = Number(process.env['PORT'] ?? 8790);
const boat = await new FakeBoat().start(port);
boat.stopMs = 2000;
boat.resumeMs = 2000;
boat.add('bx_demo0001', 'small');
boat.onStopped = (s) => console.log(new Date().toISOString().slice(11, 19) + ' ' + s.id + ' is stopped');
boat.onReady = (s) => console.log(new Date().toISOString().slice(11, 19) + ' ' + s.id + ' is ready on ' + s.type);
console.log('fake boat API on ' + boat.url + ' (key ' + boat.apiKey + ', sandbox bx_demo0001)');
let seen = 0;
setInterval(() => {
  for (const r of boat.requests.slice(seen)) if (r.method !== 'GET') console.log(new Date().toISOString().slice(11, 19) + ' ' + r.method + ' ' + r.path + ' ' + JSON.stringify(r.body ?? {}).slice(0, 120));
  seen = boat.requests.length;
}, 200);
