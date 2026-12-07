// Self-signup burst: many people scanning the study QR code at the same moment.
// Each request creates a Keycloak account + deployment + participant, so this is the write-heaviest
// endpoint per call. Measures how many signups/second the server sustains and where latency breaks.
//
//   k6 run -e RATE=30 -e RAMP=1m -e HOLD=3m signup-burst.js
import { selfSignup } from './lib/participant.js';

const study = JSON.parse(open('./out/study.json'));
const SHORT_CODE = __ENV.SHORT_CODE || study.shortCode;
const RATE = Number(__ENV.RATE || 20);

export const options = {
    scenarios: {
        burst: {
            executor: 'ramping-arrival-rate',
            startRate: 1,
            timeUnit: '1s',
            preAllocatedVUs: Math.max(50, RATE * 5),
            maxVUs: Math.max(200, RATE * 30),
            stages: [
                { target: RATE, duration: __ENV.RAMP || '1m' },
                { target: RATE, duration: __ENV.HOLD || '3m' },
                { target: 0, duration: '30s' },
            ],
        },
    },
    thresholds: {
        'http_req_failed{name:self-signup}': ['rate<0.01'],
        'http_req_duration{name:self-signup}': ['p(95)<2000', 'p(99)<5000'],
        // If k6 cannot start iterations fast enough the server is falling behind the target rate.
        dropped_iterations: ['count<10'],
    },
};

export default function () {
    selfSignup(SHORT_CODE);
}
