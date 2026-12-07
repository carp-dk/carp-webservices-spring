// Shared configuration and helpers for the CAWS load tests.
import http from 'k6/http';
import { check, fail } from 'k6';
import encoding from 'k6/encoding';

export const BASE_URL = (__ENV.BASE_URL || 'http://localhost:8080').replace(/\/$/, '');
export const KC_URL = (__ENV.KC_URL || 'http://localhost:8090').replace(/\/$/, '');
export const REALM = __ENV.KC_REALM || 'Carp';
export const TOKEN_URL = `${KC_URL}/realms/${REALM}/protocol/openid-connect/token`;

// Core API versions understood by carp.core 1.3.
export const V = { deployments: '1.3', data: '1.1', studies: '1.1', protocols: '1.1' };

export const PHONE_ROLE = __ENV.PHONE_ROLE || 'Phone';
export const PARTICIPANT_ROLE = __ENV.PARTICIPANT_ROLE || 'Participant';
export const STEP_TYPE = 'dk.cachet.carp.stepcount';

export function uuid() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
        const r = (Math.random() * 16) | 0;
        return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
    });
}

export function jsonHeaders(token, extra) {
    const h = { 'Content-Type': 'application/json', Accept: 'application/json' };
    if (token) h.Authorization = `Bearer ${token}`;
    return Object.assign(h, extra || {});
}

/** Decode the payload of a JWT (no verification - only used to read `sub`/`exp`). */
export function jwtClaims(token) {
    return JSON.parse(encoding.b64decode(token.split('.')[1], 'rawurl', 's'));
}

/** POST a core service request (kotlinx-serialized, `__type` discriminated). */
export function coreCall(path, body, token, name, opts) {
    const params = Object.assign({ headers: jsonHeaders(token), tags: { name } }, opts || {});
    return http.post(`${BASE_URL}${path}`, JSON.stringify(body), params);
}

export function mustOk(res, what) {
    const ok = check(res, { [`${what} 2xx`]: (r) => r.status >= 200 && r.status < 300 });
    if (!ok) fail(`${what} failed: HTTP ${res.status} ${String(res.body).slice(0, 500)}`);
    return res;
}

/** A random private-range address, so each simulated phone has its own self-signup rate-limit window. */
export function randomClientIp() {
    const b = () => Math.floor(Math.random() * 254) + 1;
    return `10.${b()}.${b()}.${b()}`;
}

// ---------------------------------------------------------------------------------------------
// Researcher authentication: either a pre-issued RESEARCHER_TOKEN, or a password grant with
// RESEARCHER_USERNAME / RESEARCHER_PASSWORD on KC_CLIENT_ID (+ KC_CLIENT_SECRET for a confidential
// client). The password grant is refreshed automatically, which long bulk runs need.
// ---------------------------------------------------------------------------------------------
let researcher = null;

// Study claims live in the JWT, so after creating a study pass `forceNew` to pick up the new claim.
export function researcherToken(forceNew) {
    if (__ENV.RESEARCHER_TOKEN) return __ENV.RESEARCHER_TOKEN;
    const now = Date.now() / 1000;
    if (!forceNew && researcher && researcher.exp - 60 > now) return researcher.token;

    if (!__ENV.RESEARCHER_USERNAME || !__ENV.RESEARCHER_PASSWORD || !__ENV.KC_CLIENT_ID) {
        fail('Set RESEARCHER_TOKEN, or RESEARCHER_USERNAME + RESEARCHER_PASSWORD + KC_CLIENT_ID.');
    }
    const form = {
        grant_type: 'password',
        client_id: __ENV.KC_CLIENT_ID,
        username: __ENV.RESEARCHER_USERNAME,
        password: __ENV.RESEARCHER_PASSWORD,
        scope: 'openid',
    };
    if (__ENV.KC_CLIENT_SECRET) form.client_secret = __ENV.KC_CLIENT_SECRET;
    const res = mustOk(http.post(TOKEN_URL, form, { tags: { name: 'kc researcher token' } }), 'researcher login');
    const token = res.json('access_token');
    researcher = { token, exp: jwtClaims(token).exp };
    return token;
}
