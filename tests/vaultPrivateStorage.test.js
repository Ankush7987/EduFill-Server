'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

process.env.NODE_ENV = 'test';
process.env.CLOUDINARY_CLOUD_NAME = 'dvocl6wvq';
process.env.CLOUDINARY_API_KEY = '123456789012345';
process.env.CLOUDINARY_API_SECRET = 'test_cloudinary_secret_abcdef';
process.env.AGENT_OTP_SECRET = 'test-otp-secret';

const backendDir = path.resolve(__dirname, '..');

// Clear cache before loading mocked dependencies
const TOKEN_USERS = {
  'stu-a-token': { uid: 'stu-A', email: 'stua@test.com', email_verified: true, firebase: { sign_in_provider: 'password' } },
  'stu-b-token': { uid: 'stu-B', email: 'stub@test.com', email_verified: true, firebase: { sign_in_provider: 'password' } },
  'agent-a-token': { uid: 'agent_empA', email: 'agenta@test.com', email_verified: true, agent: true, employeeId: 'empA', mfaVerified: true, firebase: { sign_in_provider: 'custom' } },
  'agent-b-token': { uid: 'agent_empB', email: 'agentb@test.com', email_verified: true, agent: true, employeeId: 'empB', mfaVerified: true, firebase: { sign_in_provider: 'custom' } },
  'admin-token': { uid: 'adm-1', email: 'admin@edufill.com', email_verified: true, admin: true, firebase: { sign_in_provider: 'google.com' } },
};

const usersMap = new Map([
  ['stu-A', {
    uid: 'stu-A',
    documents: {
      aadharUrl: 'edufills-vault://private/image/jpg/edufills_private_vault/stu-A/aadhar_1',
      tenthUrl: 'https://res.cloudinary.com/dvocl6wvq/image/upload/v170000/edufill_vault/stu-A/tenth.jpg',
    },
  }],
  ['stu-B', { uid: 'stu-B', documents: {} }],
]);

const slotsMap = new Map([
  ['slot-A-shared', {
    bookingId: 'slot-A-shared',
    userId: 'stu-A',
    status: 'Confirmed',
    assignedAgentId: 'empA',
    assignedAgentName: 'Agent A',
    sharedWithAgent: true,
    documents: {
      aadharUrl: 'edufills-vault://private/image/jpg/edufills_private_vault/stu-A/aadhar_1',
      legacyDoc: 'https://res.cloudinary.com/dvocl6wvq/raw/upload/v170000/edufill_vault/stu-A/caste.pdf',
    },
  }],
  ['slot-A-unshared', {
    bookingId: 'slot-A-unshared',
    userId: 'stu-A',
    status: 'Pending',
    assignedAgentId: 'empA',
    sharedWithAgent: false,
    documents: {
      secretDoc: 'edufills-vault://private/image/jpg/edufills_private_vault/stu-A/secret_1',
    },
  }],
]);

function clone(v) { return v === undefined ? undefined : JSON.parse(JSON.stringify(v)); }

function makeFsCol(map) {
  return {
    where: () => ({ limit: () => ({ get: async () => ({ empty: true, docs: [] }) }), get: async () => ({ empty: true, docs: [] }) }),
    doc: (id) => ({
      id,
      async get() { return { exists: map.has(id), id, data: () => (map.has(id) ? clone(map.get(id)) : undefined) }; },
      async set(p, o = {}) {
        if (o.merge && map.has(id)) {
          const prev = map.get(id);
          const merged = { ...prev, ...p };
          if (prev.documents && p.documents) {
            merged.documents = { ...prev.documents, ...p.documents };
          }
          map.set(id, merged);
        } else {
          map.set(id, clone(p));
        }
      },
    }),
    async get() {
      const docs = [...map.entries()].map(([id, data]) => ({ id, data: () => clone(data) }));
      return { empty: docs.length === 0, docs };
    },
  };
}

const firestoreMock = {
  collection(name) {
    if (name === 'Users' || name === 'users') return makeFsCol(usersMap);
    if (name === 'Slot_Bookings') return makeFsCol(slotsMap);
    return makeFsCol(new Map());
  },
};

const firebaseAdminMock = {
  apps: [{ name: 'vault-test' }],
  firestore: () => firestoreMock,
  auth: () => ({
    async verifyIdToken(t) {
      if (!TOKEN_USERS[t]) throw new Error('Invalid');
      return TOKEN_USERS[t];
    },
  }),
};

const liveRequestsStore = [];
function makeSimpleModel(store) {
  const wrap = (arr) => ({
    sort: () => wrap(arr),
    limit: () => wrap(arr),
    select: () => wrap(arr),
    lean: async () => arr.map(clone),
    then: (r, j) => Promise.resolve(arr.map(clone)).then(r, j),
  });
  return {
    STATUS: { SEARCHING: 'Searching', OFFERED: 'Offered', ACCEPTED: 'Accepted', IN_PROGRESS: 'In Progress', COMPLETED: 'Completed', CANCELLED: 'Cancelled', BUSY_TIMEOUT: 'BusyTimeout' },
    find: () => wrap(store),
    findOne: (q = {}) => {
      const found = store.find((d) => !q._id || String(d._id) === String(q._id)) || null;
      return { sort: () => ({ lean: async () => clone(found) }), lean: async () => clone(found), then: (r, j) => Promise.resolve(clone(found)).then(r, j) };
    },
    findById: () => ({ lean: async () => null, then: (r, j) => Promise.resolve(null).then(r, j) }),
    updateOne: async (q = {}, upd = {}) => {
      const found = store.find((d) => String(d._id) === String(q._id));
      if (found && upd.$set) Object.assign(found, clone(upd.$set));
      return { modifiedCount: found ? 1 : 0 };
    },
  };
}

require.cache[require.resolve('firebase-admin', { paths: [backendDir] })] = { loaded: true, exports: firebaseAdminMock };
require.cache[require.resolve(path.join(backendDir, 'models/LiveRequest.js'))] = { loaded: true, exports: makeSimpleModel(liveRequestsStore) };
require.cache[require.resolve(path.join(backendDir, 'models/LiveAgent.js'))] = { loaded: true, exports: makeSimpleModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/LiveOffer.js'))] = { loaded: true, exports: makeSimpleModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/AgentLoginOtp.js'))] = { loaded: true, exports: makeSimpleModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/Exam.js'))] = { loaded: true, exports: makeSimpleModel([]) };
require.cache[require.resolve(path.join(backendDir, 'models/PaymentConfig.js'))] = { loaded: true, exports: makeSimpleModel([]) };

const {
  buildCloudinaryPrivateDownloadUrl,
  verifyCloudinaryPrivateDownloadUrl,
  uploadPrivateDocumentBuffer,
} = require(path.join(backendDir, 'services/vaultStorageService.js'));
const { runVaultMigration } = require(path.join(backendDir, 'scripts/migrateVaultPublicToPrivate.js'));
const liveConnectRoutes = require(path.join(backendDir, 'routes/liveConnectRoutes.js'));

const VALID_PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);
const VALID_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<<>>\nendobj\n');

async function run() {
  // 1. Test private_download_url signature & expiration failure
  const nowSec = 1_800_000_000;
  const { url: signedUrl, expiresAt } = buildCloudinaryPrivateDownloadUrl({
    publicId: 'edufills_private_vault/stu-A/aadhar_1',
    format: 'jpg',
    resourceType: 'image',
    expiresInSeconds: 300,
    nowSeconds: nowSec,
  });
  assert.ok(signedUrl.includes('/image/download?'));
  assert.ok(signedUrl.includes(`expires_at=${expiresAt}`));

  const activeCheck = verifyCloudinaryPrivateDownloadUrl(signedUrl, { nowSeconds: nowSec + 60 });
  assert.equal(activeCheck.valid, true);

  const expiredCheck = verifyCloudinaryPrivateDownloadUrl(signedUrl, { nowSeconds: expiresAt + 5 });
  assert.equal(expiredCheck.valid, false);
  assert.equal(expiredCheck.status, 401);
  assert.equal(expiredCheck.code, 'URL_EXPIRED', 'Expired private_download_url must fail with 401 URL_EXPIRED');

  const tamperedUrl = signedUrl.replace(`expires_at=${expiresAt}`, `expires_at=${expiresAt + 99999}`);
  const tamperedCheck = verifyCloudinaryPrivateDownloadUrl(tamperedUrl, { nowSeconds: nowSec + 10 });
  assert.equal(tamperedCheck.valid, false);
  assert.equal(tamperedCheck.code, 'INVALID_SIGNATURE');
  console.log('PASS | 1. Cloudinary private_download_url enforces expires_at & HMAC/SHA1 signature (expired fails 401)');

  // 2. Test uploadPrivateDocumentBuffer magic bytes + size + private upload payload
  let capturedFormType = null;
  const uploadedPng = await uploadPrivateDocumentBuffer({
    buffer: VALID_PNG,
    ownerUid: 'stu-A',
    docKey: 'profilePicUrl',
    fetchImpl: async (_endpoint, opts) => {
      capturedFormType = opts.body.get('type');
      return {
        ok: true,
        async json() {
          return {
            public_id: `${opts.body.get('folder')}/${opts.body.get('public_id')}`,
            resource_type: 'image',
            format: 'png',
            bytes: VALID_PNG.length,
          };
        },
      };
    },
  });
  assert.equal(capturedFormType, 'private');
  assert.ok(uploadedPng.ref.startsWith('edufills-vault://private/image/png/'));

  await assert.rejects(
    () => uploadPrivateDocumentBuffer({ buffer: Buffer.from('<script>alert(1)</script>'), ownerUid: 'stu-A', docKey: 'bad' }),
    (err) => err.status === 400
  );
  console.log('PASS | 2. Backend upload validates magic bytes (rejects non-image/PDF) and enforces Cloudinary type=private');

  // 3. Express /api/live/documents/upload & /api/live/documents/signed-url access control
  const origFetch = globalThis.fetch;
  // Stub outbound Cloudinary upload when called from route
  globalThis.fetch = async (url, opts) => {
    if (String(url).includes('api.cloudinary.com/v1_1/')) {
      return {
        ok: true,
        async json() {
          return {
            public_id: `${opts.body.get('folder')}/${opts.body.get('public_id')}`,
            resource_type: String(url).includes('/raw/') ? 'raw' : 'image',
            format: String(url).includes('/raw/') ? 'pdf' : 'png',
            bytes: 32,
          };
        },
      };
    }
    return origFetch(url, opts);
  };

  const app = express();
  app.locals.firestore = firestoreMock;
  app.use(express.json());
  app.use('/api/live', liveConnectRoutes);

  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/api/live`;

  try {
    // Unauth rejected
    const unauthSign = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl`);
    assert.equal(unauthSign.status, 401);

    // Owner gets expiring private_download_url for own Vault doc
    const ownerSign = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl`, {
      headers: { Authorization: 'Bearer stu-a-token' },
    });
    const ownerSignJson = await ownerSign.json();
    assert.equal(ownerSign.status, 200);
    assert.equal(ownerSignJson.storage, 'private');
    assert.ok(ownerSignJson.url.includes('expires_at='));

    // Student B CANNOT access Student A's Vault doc (private OR legacy!)
    const crossVaultPrivate = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl&targetUid=stu-A`, {
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.equal(crossVaultPrivate.status, 403);

    const crossVaultLegacy = await origFetch(`${base}/documents/signed-url?docKey=tenthUrl&targetUid=stu-A`, {
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.equal(crossVaultLegacy.status, 403);

    // Student A accessing own legacy URL works cleanly AFTER ownership passes
    const ownerLegacy = await origFetch(`${base}/documents/signed-url?docKey=tenthUrl`, {
      headers: { Authorization: 'Bearer stu-a-token' },
    });
    const ownerLegacyJson = await ownerLegacy.json();
    assert.equal(ownerLegacy.status, 200);
    assert.equal(ownerLegacyJson.storage, 'legacy_public');

    // Booking: Student B blocked 403; Unassigned Agent B blocked 403; Unshared doc blocked 403 for Agent A; Shared doc allowed 200 for Agent A
    const crossBookingStuB = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl&bookingId=slot-A-shared&bookingCollection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer stu-b-token' },
    });
    assert.equal(crossBookingStuB.status, 403);

    const unassignedAgentB = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl&bookingId=slot-A-shared&bookingCollection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer agent-b-token' },
    });
    assert.equal(unassignedAgentB.status, 403);

    const unsharedAgentA = await origFetch(`${base}/documents/signed-url?docKey=secretDoc&bookingId=slot-A-unshared&bookingCollection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer agent-a-token' },
    });
    assert.equal(unsharedAgentA.status, 403);

    const sharedAgentA = await origFetch(`${base}/documents/signed-url?docKey=aadharUrl&bookingId=slot-A-shared&bookingCollection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer agent-a-token' },
    });
    assert.equal(sharedAgentA.status, 200);

    // Shared legacy doc belonging to booking also verifies ownership first
    const sharedLegacyAgentA = await origFetch(`${base}/documents/signed-url?docKey=legacyDoc&bookingId=slot-A-shared&bookingCollection=Slot_Bookings`, {
      headers: { Authorization: 'Bearer agent-a-token' },
    });
    assert.equal(sharedLegacyAgentA.status, 200);

    // Backend authenticated upload rejects non-PDF/image and saves PDF privately when valid
    const formBad = new FormData();
    formBad.append('docKey', 'tenthUrl');
    formBad.append('file', new Blob([Buffer.from('not-an-image')], { type: 'application/pdf' }), 'fake.pdf');
    const badUploadRes = await origFetch(`${base}/documents/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stu-a-token' },
      body: formBad,
    });
    assert.equal(badUploadRes.status, 400);

    const formGood = new FormData();
    formGood.append('docKey', 'twelfthUrl');
    formGood.append('saveToVault', 'true');
    formGood.append('file', new Blob([VALID_PDF], { type: 'application/pdf' }), 'marksheet.pdf');
    const goodUploadRes = await origFetch(`${base}/documents/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer stu-a-token' },
      body: formGood,
    });
    const goodUploadJson = await goodUploadRes.json();
    assert.equal(goodUploadRes.status, 201);
    assert.ok(goodUploadJson.ref.startsWith('edufills-vault://private/raw/pdf/'));
    assert.equal(usersMap.get('stu-A').documents.twelfthUrl, goodUploadJson.ref);
    console.log('PASS | 3. Backend /documents/upload & /documents/signed-url enforce auth, magic bytes, ownership (private + legacy)');

    // 4. Migration script dry-run, backup, execute, and rollback
    const tmpBackupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'edufills-vault-mig-'));
    const dryRes = await runVaultMigration({
      execute: false,
      backupDir: tmpBackupDir,
      firestore: firestoreMock,
    });
    assert.equal(dryRes.mode, 'dry-run');
    assert.ok(dryRes.migratedFieldCount >= 2);
    assert.ok(fs.existsSync(dryRes.backupFile));
    // Verify dry-run did NOT mutate DB
    assert.ok(usersMap.get('stu-A').documents.tenthUrl.startsWith('https://res.cloudinary.com/'));

    const execRes = await runVaultMigration({
      execute: true,
      backupDir: tmpBackupDir,
      firestore: firestoreMock,
      fetchImpl: async () => ({ ok: true, async arrayBuffer() { return VALID_PDF.buffer.slice(VALID_PDF.byteOffset, VALID_PDF.byteOffset + VALID_PDF.byteLength); } }),
      uploader: async ({ ownerUid, docKey }) => ({ ref: `edufills-vault://private/raw/pdf/edufills_private_vault/${ownerUid}/${docKey}_migrated` }),
    });
    assert.equal(execRes.mode, 'execute');
    assert.ok(usersMap.get('stu-A').documents.tenthUrl.startsWith('edufills-vault://private/'));

    const rollbackRes = await runVaultMigration({
      rollbackPath: execRes.backupFile,
      firestore: firestoreMock,
    });
    assert.equal(rollbackRes.mode, 'rollback');
    assert.ok(usersMap.get('stu-A').documents.tenthUrl.startsWith('https://res.cloudinary.com/'));
    fs.rmSync(tmpBackupDir, { recursive: true, force: true });
    console.log('PASS | 4. Migration dry-run, backup, execute & rollback verified cleanly');
    console.log('\nALL_VAULT_PRIVATE_STORAGE_TESTS_PASSED');
  } finally {
    globalThis.fetch = origFetch;
    server.close();
  }
}

run().catch((err) => {
  console.error('VAULT_PRIVATE_STORAGE_TEST_FAILED:', err);
  process.exit(1);
});
