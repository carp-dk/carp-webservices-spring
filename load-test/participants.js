// Many phones signing in at once and then uploading data.
//
// Each VU is one phone. It signs in once (self-signup, or a magic link from bulk-anonymous.js),
// deploys itself, then uploads a batch of measurements every UPLOAD_INTERVAL seconds until the test
// ends. The VU ramp is the "everyone opens the app at the same time" burst; the hold phase is the
// steady upload load.
//
// Upload request rate ~= PHONES / UPLOAD_INTERVAL. A real study of N phones uploading every T
// seconds is the same server load as PHONES = N * UPLOAD_INTERVAL / T, so a shorter interval lets a
// laptop stand in for a much bigger study (see README).
//
//   k6 run -e PHONES=500 -e RAMP=2m -e HOLD=10m -e UPLOAD_INTERVAL=30 \
//          -e APP_CLIENT_ID=... -e APP_REDIRECT_URI=... participants.js
import { sleep } from 'k6';
import exec from 'k6/execution';
import { SharedArray } from 'k6/data';
import { selfSignup, redeemMagicLink, ensureFresh, onboard, upload } from './lib/participant.js';

const MODE = __ENV.SIGNIN || 'self-signup'; // or 'links'
const PHONES = Number(__ENV.PHONES || 200);
const UPLOAD_INTERVAL = Number(__ENV.UPLOAD_INTERVAL || 30);
const BATCH_SIZE = Number(__ENV.BATCH_SIZE || 60);
const CLIENT_ID = __ENV.APP_CLIENT_ID;
const REDIRECT_URI = __ENV.APP_REDIRECT_URI;

const study = MODE === 'self-signup' ? JSON.parse(open('./out/study.json')) : {};
const SHORT_CODE = __ENV.SHORT_CODE || study.shortCode;

// "username,study_deployment_id,access_link,expiry_date" as written by bulk-anonymous.js.
const links = new SharedArray('links', () => {
    if (MODE !== 'links') return [];
    return open(__ENV.LINKS_CSV || './out/links.csv')
        .split('\n').slice(1).filter((l) => l.trim())
        .map((l) => l.match(/"([^"]+)"/)[1]); // the access_link column is the only quoted one
});

export const options = {
    scenarios: {
        phones: {
            executor: 'ramping-vus',
            startVUs: 0,
            stages: [
                { target: PHONES, duration: __ENV.RAMP || '2m' },
                { target: PHONES, duration: __ENV.HOLD || '10m' },
            ],
            gracefulRampDown: '30s',
        },
    },
    thresholds: {
        http_req_failed: ['rate<0.01'],
        'http_req_duration{name:AppendToDataStreams}': ['p(95)<1000'],
        'http_req_duration{name:self-signup}': ['p(95)<3000'],
        participant_login_duration: ['p(95)<3000'],
        participant_onboard_duration: ['p(95)<3000'],
    },
};

if (!CLIENT_ID || !REDIRECT_URI) throw new Error('APP_CLIENT_ID and APP_REDIRECT_URI are required');

// Per-VU state survives across iterations: one VU = one phone. The session is kept separately so a
// failed onboarding is retried with the same account rather than signing up a new one.
let phone = null;
let session = null;

export default function () {
    if (!phone) {
        try {
            phone = signIn();
        } catch (e) {
            // Back off instead of hammering a server that is already failing sign-ins.
            sleep(5 + Math.random() * 5);
            throw e;
        }
        // Spread first uploads so phones don't stay in lock-step after the sign-in burst.
        sleep(Math.random() * UPLOAD_INTERVAL);
        return;
    }
    ensureFresh(phone.session);
    phone.next = upload(phone.session, phone.deploymentId, phone.next, BATCH_SIZE);
    sleep(UPLOAD_INTERVAL * (0.8 + Math.random() * 0.4));
}

function signIn() {
    if (!session) session = redeemMagicLink(magicLink(), CLIENT_ID, REDIRECT_URI);
    ensureFresh(session);
    const deploymentId = onboard(session);
    return { session, deploymentId, next: 0 };
}

function magicLink() {
    let link;
    if (MODE === 'links') {
        const i = exec.vu.idInTest - 1;
        if (i >= links.length) throw new Error(`only ${links.length} magic links for ${PHONES} phones`);
        link = links[i];
    } else {
        link = selfSignup(SHORT_CODE);
        if (!link) throw new Error('self-signup failed');
    }
    return link;
}
