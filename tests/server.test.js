const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifestream-test-'));
process.env.LIFESTREAM_DB_PATH = path.join(tempDir, 'db.json');

const {
  getDistanceMiles,
  calculateMatchScore,
  filterEligibleDonors,
} = require('../src/services/matchingEngine');
const { updateDispatchPosition } = require('../src/services/telemetry');
const app = require('../src/server');

describe('matchingEngine', () => {
  it('enforces ABO/Rh compatibility and 56-day cooldown unless critical', () => {
    const recentDate = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const oldDate = new Date(Date.now() - 90 * 24 * 60 * 60 * 1000).toISOString();

    const donors = [
      { id: 1, bloodType: 'O-', lastDonation: recentDate, lat: 37.77, lng: -122.42, isVerified: true, reliabilityScore: 95 },
      { id: 2, bloodType: 'O-', lastDonation: oldDate, lat: 37.78, lng: -122.41, isVerified: true, reliabilityScore: 90 },
      { id: 3, bloodType: 'A+', lastDonation: oldDate, lat: 37.77, lng: -122.42, isVerified: true, reliabilityScore: 99 },
    ];

    const normalO = filterEligibleDonors(donors, 'O-', 37.7749, -122.4194, false);
    assert.deepEqual(normalO.map(d => d.id), [2]);

    const criticalO = filterEligibleDonors(donors, 'O-', 37.7749, -122.4194, true);
    assert.equal(criticalO.length, 2);
    assert.ok(criticalO[0].aiScore >= criticalO[1].aiScore);
  });

  it('bounds match scores between 35 and 99 and computes Haversine distance', () => {
    const dist = getDistanceMiles(37.7749, -122.4194, 37.7749, -122.4194);
    assert.equal(dist, 0);

    const farScore = calculateMatchScore({ lat: 0, lng: 0, reliabilityScore: 10, isVerified: false }, 37.7749, -122.4194, false);
    assert.equal(farScore.score, 35);

    const nearScore = calculateMatchScore({ lat: 37.7749, lng: -122.4194, reliabilityScore: 100, isVerified: true }, 37.7749, -122.4194, true);
    assert.equal(nearScore.score, 99);
  });
});

describe('telemetry', () => {
  it('advances toward destination, clamps cold-chain temperature, and marks arrival', () => {
    const dispatch = {
      transportType: 'Autonomous Drone',
      currentLat: 37.77,
      currentLng: -122.42,
      targetLat: 37.7702,
      targetLng: -122.4201,
      tempCelsius: 4.0,
      batteryPct: 98,
      status: 'En Route',
    };

    const updated = updateDispatchPosition(dispatch);
    assert.ok(updated.tempCelsius >= 2.1 && updated.tempCelsius <= 5.9);
    assert.equal(updated.status, 'Arrived');
    assert.equal(updated.etaMinutes, 0);
    assert.equal(updated.currentLat, updated.targetLat);
  });
});

describe('Express HTTP API', () => {
  let server;
  let baseUrl;

  before(async () => {
    await new Promise(resolve => {
      server = app.listen(0, '127.0.0.1', () => {
        const { port } = server.address();
        baseUrl = `http://127.0.0.1:${port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('GET /health and /api/hospitals return seeded data', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.service, 'blood-match-api');

    const hospRes = await fetch(`${baseUrl}/api/hospitals`);
    assert.equal(hospRes.status, 200);
    const hospitals = await hospRes.json();
    assert.ok(Array.isArray(hospitals) && hospitals.length >= 3);
  });

  it('POST /api/donors validates input and persists a new donor', async () => {
    const badRes = await fetch(`${baseUrl}/api/donors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Incomplete' }),
    });
    assert.equal(badRes.status, 400);

    const createRes = await fetch(`${baseUrl}/api/donors`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Test Donor', bloodType: 'o-' }),
    });
    assert.equal(createRes.status, 201);
    const donor = await createRes.json();
    assert.equal(donor.bloodType, 'O-');

    const matchRes = await fetch(`${baseUrl}/api/donors/matches/O-?urgency=critical`);
    assert.equal(matchRes.status, 200);
    const matchData = await matchRes.json();
    assert.ok(matchData.matches.some(d => d.id === donor.id));
  });

  it('POST /api/dispatch and GET /api/dispatch/track/:id track live cold-chain telemetry', async () => {
    const dispRes = await fetch(`${baseUrl}/api/dispatch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ donorId: 1, hospitalId: 'HOSP-02', transportType: 'Autonomous Drone' }),
    });
    assert.equal(dispRes.status, 201);
    const created = await dispRes.json();
    assert.equal(created.status, 'En Route');

    const trackRes = await fetch(`${baseUrl}/api/dispatch/track/${created.id}`);
    assert.equal(trackRes.status, 200);
    const tracked = await trackRes.json();
    assert.ok(tracked.tempCelsius >= 2.1 && tracked.tempCelsius <= 5.9);

    const activeRes = await fetch(`${baseUrl}/api/dispatch/active`);
    assert.equal(activeRes.status, 200);
    const active = await activeRes.json();
    assert.ok(active.some(d => d.id === created.id));
  });

  it('returns 404 JSON for unknown /api/* routes', async () => {
    const res = await fetch(`${baseUrl}/api/nonexistent`);
    assert.equal(res.status, 404);
    const body = await res.json();
    assert.equal(body.error, 'Not Found');
  });
});
