// What one study phone does: redeem its magic link, deploy itself, and upload data.
import http from 'k6/http';
import { check, fail } from 'k6';
import { Counter, Trend } from 'k6/metrics';
import {
    BASE_URL, TOKEN_URL, V, PHONE_ROLE, STEP_TYPE,
    coreCall, mustOk, jwtClaims, uuid, randomClientIp,
} from './common.js';

export const loginDuration = new Trend('participant_login_duration', true);
export const onboardDuration = new Trend('participant_onboard_duration', true);
export const uploadedMeasurements = new Counter('uploaded_measurements');

const DEPLOYMENT = '/api/deployment-service';
const PARTICIPATION = '/api/participation-service';
const DATA_PLAIN = '/api/data-stream-service';

// Mirrors core's PrimaryDeviceDeployment.lastUpdatedOn, a computed property that isn't serialized:
// the latest registration time across the primary and its connected devices.
function lastUpdatedOn(deployment) {
    const times = [deployment.registration.registrationCreatedOn]
        .concat(Object.values(deployment.connectedDeviceRegistrations || {}).map((r) => r.registrationCreatedOn));
    return times.reduce((a, b) => (Date.parse(b) > Date.parse(a) ? b : a));
}
const DATA = __ENV.UPLOAD_GZIP === 'false' ? DATA_PLAIN : '/api/data-stream-service-zip';

/** POST /api/self-signup/{code} and return the magic link. */
export function selfSignup(shortCode) {
    const res = http.post(`${BASE_URL}/api/self-signup/${shortCode}`, null, {
        headers: { 'X-Forwarded-For': randomClientIp() },
        tags: { name: 'self-signup' },
    });
    check(res, { 'self-signup 200': (r) => r.status === 200 });
    return res.status === 200 ? res.json('magicLink') : null;
}

/**
 * Follow a Keycloak magic link through its redirects until it lands on the client's redirect URI,
 * then exchange the authorization code for tokens, like the app does.
 */
export function redeemMagicLink(link, clientId, redirectUri) {
    const start = Date.now();
    let url = link;
    let code = null;
    for (let hop = 0; hop < 10 && !code; hop++) {
        const res = http.get(url, { redirects: 0, tags: { name: 'kc magic link' } });
        const location = res.headers.Location || res.headers.location;
        if (!location) {
            fail(`magic link stopped at HTTP ${res.status} without a redirect: ${String(res.body).slice(0, 300)}`);
        }
        const m = location.match(/[?#&]code=([^&#]+)/);
        if (m) code = decodeURIComponent(m[1]);
        else url = location.startsWith('http') ? location : url.match(/^https?:\/\/[^/]+/)[0] + location;
    }
    if (!code) fail('magic link never produced an authorization code');

    const tokenRes = mustOk(http.post(TOKEN_URL, {
        grant_type: 'authorization_code',
        client_id: clientId,
        redirect_uri: redirectUri,
        code,
    }, { tags: { name: 'kc code exchange' } }), 'code exchange');
    loginDuration.add(Date.now() - start);
    return session(tokenRes, clientId);
}

function session(tokenRes, clientId) {
    const access = tokenRes.json('access_token');
    return {
        clientId,
        access,
        refresh: tokenRes.json('refresh_token'),
        exp: jwtClaims(access).exp,
        accountId: jwtClaims(access).sub,
    };
}

/** Refresh the access token shortly before it expires (Keycloak default lifespan is 15 min). */
export function ensureFresh(s) {
    if (s.exp - 60 > Date.now() / 1000) return s;
    const res = mustOk(http.post(TOKEN_URL, {
        grant_type: 'refresh_token',
        client_id: s.clientId,
        refresh_token: s.refresh,
    }, { tags: { name: 'kc refresh' } }), 'token refresh');
    return Object.assign(s, session(res, s.clientId));
}

/**
 * Invitation lookup, device registration and deployment. CAWS opens the data streams itself once the
 * device is deployed. Returns the deployment id to upload to.
 */
export function onboard(s) {
    const start = Date.now();

    const inv = mustOk(coreCall(PARTICIPATION, {
        __type: 'dk.cachet.carp.deployments.infrastructure.ParticipationServiceRequest.GetActiveParticipationInvitations',
        apiVersion: V.deployments,
        accountId: s.accountId,
    }, s.access, 'GetActiveParticipationInvitations'), 'GetActiveParticipationInvitations').json();
    if (!inv.length) fail(`no active invitation for account ${s.accountId}`);
    const deploymentId = inv[0].participation.studyDeploymentId;

    mustOk(coreCall(DEPLOYMENT, {
        __type: 'dk.cachet.carp.deployments.infrastructure.DeploymentServiceRequest.GetStudyDeploymentStatus',
        apiVersion: V.deployments,
        studyDeploymentId: deploymentId,
    }, s.access, 'GetStudyDeploymentStatus'), 'GetStudyDeploymentStatus');

    mustOk(coreCall(DEPLOYMENT, {
        __type: 'dk.cachet.carp.deployments.infrastructure.DeploymentServiceRequest.RegisterDevice',
        apiVersion: V.deployments,
        studyDeploymentId: deploymentId,
        deviceRoleName: PHONE_ROLE,
        registration: {
            __type: 'dk.cachet.carp.common.application.devices.DefaultDeviceRegistration',
            registrationCreatedOn: new Date().toISOString(),
            deviceId: uuid(),
        },
    }, s.access, 'RegisterDevice'), 'RegisterDevice');

    const deployment = mustOk(coreCall(DEPLOYMENT, {
        __type: 'dk.cachet.carp.deployments.infrastructure.DeploymentServiceRequest.GetDeviceDeploymentFor',
        apiVersion: V.deployments,
        studyDeploymentId: deploymentId,
        primaryDeviceRoleName: PHONE_ROLE,
    }, s.access, 'GetDeviceDeploymentFor'), 'GetDeviceDeploymentFor').json();

    mustOk(coreCall(DEPLOYMENT, {
        __type: 'dk.cachet.carp.deployments.infrastructure.DeploymentServiceRequest.DeviceDeployed',
        apiVersion: V.deployments,
        studyDeploymentId: deploymentId,
        primaryDeviceRoleName: PHONE_ROLE,
        deviceDeploymentLastUpdatedOn: lastUpdatedOn(deployment),
    }, s.access, 'DeviceDeployed'), 'DeviceDeployed');

    onboardDuration.add(Date.now() - start);
    return deploymentId;
}

/** Append one batch of `count` step-count measurements, continuing from `nextSequenceId`. */
export function upload(s, deploymentId, nextSequenceId, count) {
    const nowMicros = Date.now() * 1000;
    const measurements = [];
    for (let i = 0; i < count; i++) {
        measurements.push({
            sensorStartTime: nowMicros - (count - i) * 1_000_000,
            data: { __type: STEP_TYPE, steps: Math.floor(Math.random() * 40) },
        });
    }
    const body = {
        __type: 'dk.cachet.carp.data.infrastructure.DataStreamServiceRequest.AppendToDataStreams',
        apiVersion: V.data,
        studyDeploymentId: deploymentId,
        batch: [{
            dataStream: { studyDeploymentId: deploymentId, deviceRoleName: PHONE_ROLE, dataType: STEP_TYPE },
            firstSequenceId: nextSequenceId,
            measurements,
            triggerIds: [0],
            syncPoint: {
                synchronizedOn: new Date().toISOString(),
                sensorTimestampAtSyncPoint: nowMicros,
                relativeClockSpeed: 1.0,
            },
        }],
    };
    const opts = DATA === DATA_PLAIN ? {} : { compression: 'gzip' };
    const res = coreCall(DATA, body, s.access, 'AppendToDataStreams', opts);
    const ok = check(res, { 'AppendToDataStreams 2xx': (r) => r.status >= 200 && r.status < 300 });
    if (ok) uploadedMeasurements.add(count);
    return ok ? nextSequenceId + count : nextSequenceId;
}
