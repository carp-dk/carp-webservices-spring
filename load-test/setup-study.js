// One-off: create a live load-test study with self-signup enabled.
//
//   source out/local.env && k6 run setup-study.js   (needs the RESEARCHER_USERNAME/PASSWORD login)
//
// Writes the study id and self-signup short code to out/study.json for the other scripts.
import http from 'k6/http';
import {
    BASE_URL, V, PHONE_ROLE, PARTICIPANT_ROLE, STEP_TYPE,
    coreCall, mustOk, jsonHeaders, jwtClaims, researcherToken, uuid,
} from './lib/common.js';

// The work runs in setup() because only its return value reaches handleSummary.
export const options = { iterations: 1, vus: 1, setupTimeout: '5m' };

const STUDY = '/api/study-service';
export function setup() {
    let token = researcherToken();
    const ownerId = jwtClaims(token).sub;

    const status = mustOk(coreCall(STUDY, {
        __type: 'dk.cachet.carp.studies.infrastructure.StudyServiceRequest.CreateStudy',
        apiVersion: V.studies,
        ownerId,
        name: `Load test ${new Date().toISOString()}`,
        description: 'Created by load-test/setup-study.js',
    }, token, 'CreateStudy'), 'CreateStudy').json();
    const studyId = status.studyId;
    // The ManageStudy claim for the new study is only in a token issued after CreateStudy, which a
    // fixed RESEARCHER_TOKEN can't provide.
    if (__ENV.RESEARCHER_TOKEN) {
        throw new Error(`study ${studyId} created, but RESEARCHER_TOKEN can't manage it: use RESEARCHER_USERNAME/PASSWORD`);
    }
    token = researcherToken(true);

    mustOk(coreCall(STUDY, {
        __type: 'dk.cachet.carp.studies.infrastructure.StudyServiceRequest.SetProtocol',
        apiVersion: V.studies,
        studyId,
        protocol: {
            id: uuid(),
            createdOn: new Date().toISOString(),
            version: 0,
            ownerId,
            name: 'Load test protocol',
            description: 'One smartphone uploading step counts, one participant role.',
            primaryDevices: [{
                __type: 'dk.cachet.carp.common.application.devices.Smartphone',
                isPrimaryDevice: true,
                roleName: PHONE_ROLE,
            }],
            // A step-count stream on the phone: CAWS opens each deployment's data streams from the
            // protocol's measures once the device is deployed, so this is what the phones upload to.
            tasks: [{
                __type: 'dk.cachet.carp.common.application.tasks.BackgroundTask',
                name: 'Steps',
                measures: [{ __type: 'dk.cachet.carp.common.application.tasks.Measure.DataStream', type: STEP_TYPE }],
            }],
            triggers: {
                0: {
                    __type: 'dk.cachet.carp.common.application.triggers.ElapsedTimeTrigger',
                    sourceDeviceRoleName: PHONE_ROLE,
                    elapsedTime: 'PT0S',
                },
            },
            taskControls: [{ triggerId: 0, taskName: 'Steps', destinationDeviceRoleName: PHONE_ROLE, control: 'Start' }],
            participantRoles: [{ role: PARTICIPANT_ROLE, isOptional: false }],
            assignedDevices: { [PHONE_ROLE]: [PARTICIPANT_ROLE] },
        },
    }, token, 'SetProtocol'), 'SetProtocol');

    mustOk(coreCall(STUDY, {
        __type: 'dk.cachet.carp.studies.infrastructure.StudyServiceRequest.GoLive',
        apiVersion: V.studies,
        studyId,
    }, token, 'GoLive'), 'GoLive');

    const signup = mustOk(http.put(`${BASE_URL}/api/studies/${studyId}/self-signup`, JSON.stringify({
        maxParticipants: Number(__ENV.MAX_PARTICIPANTS || 1000000),
        participantRoleName: PARTICIPANT_ROLE,
        clientId: required('APP_CLIENT_ID'),
        redirectUri: required('APP_REDIRECT_URI'),
        subdomain: __ENV.SUBDOMAIN || null,
        expirationSeconds: 86400,
    }), { headers: jsonHeaders(token), tags: { name: 'enable self-signup' } }), 'enable self-signup').json();

    console.log(`study ${studyId}, self-signup code ${signup.shortCode}`);
    return { studyId, shortCode: signup.shortCode, createdAt: new Date().toISOString() };
}

export default function () {}

function required(name) {
    if (!__ENV[name]) throw new Error(`${name} is required`);
    return __ENV[name];
}

export function handleSummary(data) {
    return { 'out/study.json': JSON.stringify(data.setup_data, null, 2) + '\n' };
}
