// Bulk anonymous participants: a researcher generates COUNT accounts in one export, as they would
// before mailing out magic links. Measures end-to-end time and accounts/second, and saves the links
// to out/links.csv so participants.js can sign those phones in.
//
//   source out/local.env && k6 run -e COUNT=50000 bulk-anonymous.js
import http from 'k6/http';
import { sleep, fail } from 'k6';
import { Trend } from 'k6/metrics';
import { BASE_URL, PARTICIPANT_ROLE, jsonHeaders, mustOk, researcherToken } from './lib/common.js';

const study = JSON.parse(open('./out/study.json'));
const STUDY_ID = __ENV.STUDY_ID || study.studyId;
const COUNT = Number(__ENV.COUNT || 1000);
const TIMEOUT_S = Number(__ENV.TIMEOUT_S || 3 * 3600);

const exportDuration = new Trend('bulk_export_duration', true);
const accountsPerSecond = new Trend('bulk_accounts_per_second');

// The work runs in setup() because only its return value reaches handleSummary (which writes the
// CSV). The poll loop can legitimately run for hours at 100k accounts.
export const options = { iterations: 1, vus: 1, setupTimeout: `${TIMEOUT_S + 600}s` };

export function setup() {
    const base = `${BASE_URL}/api/studies/${STUDY_ID}/exports`;
    const started = Date.now();
    const created = mustOk(http.post(`${base}/anonymous-participants`, JSON.stringify({
        amountOfAccounts: COUNT,
        expirationSeconds: Number(__ENV.LINK_EXPIRATION_S || 7 * 86400),
        clientId: required('APP_CLIENT_ID'),
        redirectUri: required('APP_REDIRECT_URI'),
        participantRoleName: PARTICIPANT_ROLE,
        subdomain: __ENV.SUBDOMAIN || null,
    }), { headers: jsonHeaders(researcherToken()), tags: { name: 'start anonymous export' } }), 'start export').json();

    let status = created.status;
    while (status === 'IN_PROGRESS' || status === 'UNKNOWN') {
        if ((Date.now() - started) / 1000 > TIMEOUT_S) fail(`export ${created.id} still ${status} after ${TIMEOUT_S}s`);
        sleep(5);
        const all = mustOk(http.get(base, {
            headers: jsonHeaders(researcherToken()), tags: { name: 'poll exports' },
        }), 'poll exports').json();
        status = (all.find((e) => e.id === created.id) || {}).status;
    }
    const seconds = (Date.now() - started) / 1000;
    if (status !== 'AVAILABLE') fail(`export ${created.id} ended as ${status} after ${seconds}s`);

    exportDuration.add(seconds * 1000);
    accountsPerSecond.add(COUNT / seconds);
    console.log(`${COUNT} anonymous participants in ${seconds.toFixed(1)}s (${(COUNT / seconds).toFixed(1)}/s)`);

    const csv = mustOk(http.get(`${base}/${created.id}`, {
        headers: jsonHeaders(researcherToken()), responseType: 'text', tags: { name: 'download export' },
    }), 'download export').body;
    return { csv };
}

export default function () {}

function required(name) {
    if (!__ENV[name]) throw new Error(`${name} is required`);
    return __ENV[name];
}

export function handleSummary(data) {
    const out = { stdout: summaryLine(data) };
    if (data.setup_data && data.setup_data.csv) out['out/links.csv'] = data.setup_data.csv;
    return out;
}

function summaryLine(data) {
    const d = data.metrics.bulk_export_duration;
    return d ? `bulk export: ${(d.values.max / 1000).toFixed(1)}s for ${COUNT} accounts\n` : 'bulk export did not finish\n';
}
