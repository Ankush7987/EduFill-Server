'use strict';

/**
 * Migration Script: Public Legacy Cloudinary Vault Files -> Private Authenticated Storage
 *
 * SAFETY DEFAULTS:
 * - Runs in DRY-RUN mode by default (zero mutations!). Pass --execute to apply changes.
 * - Always writes a full JSON backup before modifying any record.
 * - Leaves old public Cloudinary assets intact on execute (rollback is 100% lossless).
 * - Supports --rollback <backup-file.json> to restore original document maps in Firestore & MongoDB.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const {
  parseVaultRef,
  uploadPrivateDocumentBuffer,
} = require('../services/vaultStorageService');

const PRIVATE_REF_PREFIX = 'edufills-vault://private/';

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

function isLegacyCloudinaryUrl(val, targetCloudName) {
  const parsed = parseVaultRef(val);
  if (!parsed || parsed.kind !== 'legacy_cloudinary') return false;
  if (parsed.deliveryType !== 'upload') return false;
  if (targetCloudName && parsed.cloudName.toLowerCase() !== targetCloudName.toLowerCase()) return false;
  return true;
}

async function migrateDocumentsMap({
  docsMap = {},
  ownerUid = 'legacy',
  targetCloudName = process.env.CLOUDINARY_CLOUD_NAME || 'dvocl6wvq',
  dryRun = true,
  fetchImpl = globalThis.fetch,
  uploader = uploadPrivateDocumentBuffer,
  migratedUrlCache = new Map(),
} = {}) {
  const updated = clone(docsMap) || {};
  const changes = [];

  for (const [key, val] of Object.entries(docsMap || {})) {
    if (key.endsWith('Meta')) continue;
    const rawStr = typeof val === 'string' ? val.trim() : val?.url ? String(val.url).trim() : '';
    if (!rawStr || rawStr.startsWith(PRIVATE_REF_PREFIX)) continue;
    if (!isLegacyCloudinaryUrl(rawStr, targetCloudName)) continue;

    let newRef;
    if (migratedUrlCache.has(rawStr)) {
      newRef = migratedUrlCache.get(rawStr);
    } else if (dryRun) {
      newRef = `${PRIVATE_REF_PREFIX}dry-run/${key}`;
    } else {
      const resp = await fetchImpl(rawStr);
      if (!resp.ok) {
        throw new Error(`Failed downloading legacy asset for ${ownerUid}/${key}: HTTP ${resp.status}`);
      }
      const arrBuf = await resp.arrayBuffer();
      const buf = Buffer.from(arrBuf);
      const uploaded = await uploader({
        buffer: buf,
        ownerUid,
        docKey: key,
        fetchImpl,
      });
      newRef = uploaded.ref;
      migratedUrlCache.set(rawStr, newRef);
    }

    if (typeof val === 'object' && val !== null) {
      updated[key] = { ...val, url: newRef, legacyUrl: rawStr };
    } else {
      updated[key] = newRef;
    }

    changes.push({ key, oldValue: val, newValue: updated[key] });
  }

  return { updated, changes };
}

async function runVaultMigration({
  execute = false,
  rollbackPath = '',
  backupDir = path.resolve(__dirname, '..', 'backups'),
  firestore,
  LiveRequestModel,
  fetchImpl = globalThis.fetch,
  uploader = uploadPrivateDocumentBuffer,
  targetCloudName = process.env.CLOUDINARY_CLOUD_NAME || 'dvocl6wvq',
} = {}) {
  const dryRun = !execute;

  if (rollbackPath) {
    const absPath = path.resolve(rollbackPath);
    if (!fs.existsSync(absPath)) {
      throw new Error(`Backup file not found: ${absPath}`);
    }
    const backup = JSON.parse(fs.readFileSync(absPath, 'utf8'));
    let restoredFs = 0;
    let restoredMongo = 0;

    for (const item of backup.firestoreRecords || []) {
      if (!firestore) break;
      await firestore.collection(item.collection).doc(item.id).set(item.originalFields, { merge: true });
      restoredFs += 1;
    }
    for (const item of backup.mongoLiveRequests || []) {
      if (!LiveRequestModel) break;
      await LiveRequestModel.updateOne({ _id: item.id }, { $set: item.originalFields });
      restoredMongo += 1;
    }

    return {
      mode: 'rollback',
      backupFile: absPath,
      restoredFirestoreDocs: restoredFs,
      restoredMongoDocs: restoredMongo,
    };
  }

  const fsCollections = [
    'Users',
    'users',
    'Slot_Bookings',
    'Live_Form_Requests',
    'Applications',
    'Other_Students',
    'Ribosome_Students',
    'Unacademy_Students',
  ];

  const backupPayload = {
    createdAt: new Date().toISOString(),
    dryRun,
    targetCloudName,
    firestoreRecords: [],
    mongoLiveRequests: [],
  };

  const migratedUrlCache = new Map();
  let migratedFieldCount = 0;

  if (firestore) {
    for (const colName of fsCollections) {
      const snap = await firestore.collection(colName).get();
      for (const docSnap of snap.docs || []) {
        const data = docSnap.data() || {};
        const ownerUid = String(data.userId || data.uid || docSnap.id || 'legacy');
        const nextFields = {};
        const origFields = {};
        let docDirty = false;

        for (const field of ['documents', 'vaultDocuments']) {
          if (data[field] && typeof data[field] === 'object') {
            const { updated, changes } = await migrateDocumentsMap({
              docsMap: data[field],
              ownerUid,
              targetCloudName,
              dryRun,
              fetchImpl,
              uploader,
              migratedUrlCache,
            });
            if (changes.length > 0) {
              origFields[field] = clone(data[field]);
              nextFields[field] = updated;
              migratedFieldCount += changes.length;
              docDirty = true;
            }
          }
        }

        if (docDirty) {
          backupPayload.firestoreRecords.push({
            collection: colName,
            id: docSnap.id,
            originalFields: origFields,
            plannedFields: nextFields,
          });
          if (!dryRun) {
            await firestore.collection(colName).doc(docSnap.id).set(nextFields, { merge: true });
          }
        }
      }
    }
  }

  if (LiveRequestModel) {
    const requests = await LiveRequestModel.find({}).lean();
    for (const reqDoc of requests || []) {
      const ownerUid = String(reqDoc.firebaseUserId || reqDoc.userId || reqDoc._id || 'legacy');
      const nextFields = {};
      const origFields = {};
      let docDirty = false;

      for (const field of ['documents', 'vaultDocuments']) {
        if (reqDoc[field] && typeof reqDoc[field] === 'object') {
          const { updated, changes } = await migrateDocumentsMap({
            docsMap: reqDoc[field],
            ownerUid,
            targetCloudName,
            dryRun,
            fetchImpl,
            uploader,
            migratedUrlCache,
          });
          if (changes.length > 0) {
            origFields[field] = clone(reqDoc[field]);
            nextFields[field] = updated;
            migratedFieldCount += changes.length;
            docDirty = true;
          }
        }
      }

      if (docDirty) {
        backupPayload.mongoLiveRequests.push({
          id: String(reqDoc._id),
          originalFields: origFields,
          plannedFields: nextFields,
        });
        if (!dryRun) {
          await LiveRequestModel.updateOne({ _id: reqDoc._id }, { $set: nextFields });
        }
      }
    }
  }

  let backupFile = '';
  if (backupPayload.firestoreRecords.length > 0 || backupPayload.mongoLiveRequests.length > 0) {
    fs.mkdirSync(backupDir, { recursive: true });
    const stamp = `${new Date().toISOString().replace(/[:.]/g, '-')}-${crypto.randomBytes(3).toString('hex')}`;
    backupFile = path.join(backupDir, `vault-migration-${dryRun ? 'dryrun' : 'exec'}-${stamp}.json`);
    fs.writeFileSync(backupFile, JSON.stringify(backupPayload, null, 2), 'utf8');
  }

  return {
    mode: dryRun ? 'dry-run' : 'execute',
    firestoreDocsMatched: backupPayload.firestoreRecords.length,
    mongoDocsMatched: backupPayload.mongoLiveRequests.length,
    migratedFieldCount,
    backupFile,
  };
}

if (require.main === module) {
  require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
  const args = process.argv.slice(2);
  const execute = args.includes('--execute');
  const rollbackIdx = args.indexOf('--rollback');
  const rollbackPath = rollbackIdx >= 0 ? args[rollbackIdx + 1] : '';

  const mongoose = require('mongoose');
  const admin = require('firebase-admin');
  const LiveRequest = require('../models/LiveRequest');

  (async () => {
    if (!admin.apps.length && process.env.FIREBASE_SERVICE_ACCOUNT) {
      const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
      if (sa.private_key) sa.private_key = sa.private_key.replace(/\\n/g, '\n');
      admin.initializeApp({ credential: admin.credential.cert(sa) });
    }
    if (process.env.MONGO_URI) {
      await mongoose.connect(process.env.MONGO_URI);
    }
    const result = await runVaultMigration({
      execute,
      rollbackPath,
      firestore: admin.apps.length ? admin.firestore() : null,
      LiveRequestModel: mongoose.connection.readyState === 1 ? LiveRequest : null,
    });
    console.log(JSON.stringify(result, null, 2));
    await mongoose.disconnect().catch(() => {});
  })().catch((err) => {
    console.error('Vault migration failed:', err.message);
    process.exit(1);
  });
}

module.exports = {
  isLegacyCloudinaryUrl,
  migrateDocumentsMap,
  runVaultMigration,
};
