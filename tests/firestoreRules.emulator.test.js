'use strict';

/**
 * Firestore Security Rules Verification Suite (Firebase Local Emulator).
 * Requires Java JDK 11+ and `@firebase/rules-unit-testing` + `firebase-tools`:
 *   firebase emulators:exec --only firestore "node tests/firestoreRules.emulator.test.js"
 *
 * Safely skips cleanly when run offline without FIRESTORE_EMULATOR_HOST unless
 * REQUIRE_FIRESTORE_EMULATOR=1 is set.
 */

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

async function run() {
  if (!process.env.FIRESTORE_EMULATOR_HOST) {
    if (process.env.REQUIRE_FIRESTORE_EMULATOR === '1') {
      throw new Error('FIRESTORE_EMULATOR_HOST is not set. Run via `firebase emulators:exec --only firestore`.');
    }
    console.log('SKIP | firestoreRules.emulator.test.js (no FIRESTORE_EMULATOR_HOST / Java emulator running on this host)');
    return;
  }

  let rulesUnitTesting;
  try {
    rulesUnitTesting = require('@firebase/rules-unit-testing');
  } catch {
    throw new Error('Install @firebase/rules-unit-testing as devDependency to execute Firestore rules tests.');
  }

  const { initializeTestEnvironment, assertFails, assertSucceeds } = rulesUnitTesting;
  const { doc, getDoc, setDoc, updateDoc } = require('firebase/firestore');

  const candidateRulePaths = [
    path.resolve(__dirname, '../firestore.rules'),
    path.resolve(__dirname, '../../firestore.rules'),
  ];
  const rulesPath = candidateRulePaths.find((p) => fs.existsSync(p));
  if (!rulesPath) {
    throw new Error(`Could not locate firestore.rules in: ${candidateRulePaths.join(', ')}`);
  }
  const rules = fs.readFileSync(rulesPath, 'utf8');
  const testEnv = await initializeTestEnvironment({
    projectId: 'edufills-rules-test',
    firestore: { rules },
  });

  try {
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      const db = ctx.firestore();
      await setDoc(doc(db, 'Users/stuA'), { uid: 'stuA', name: 'Student A', role: 'student' });
      await setDoc(doc(db, 'Users/stuB'), { uid: 'stuB', name: 'Student B', role: 'student' });
      await setDoc(doc(db, 'Slot_Bookings/bookA'), { userId: 'stuA', status: 'Pending', paymentStatus: 'Pending' });
      await setDoc(doc(db, 'Employees/emp1'), { name: 'Agent One', active: true });
      await setDoc(doc(db, 'MockTests/neet-2025'), { title: 'NEET 2025', status: 'active' });
    });

    const unauthDb = testEnv.unauthenticatedContext().firestore();
    const stuADb = testEnv.authenticatedContext('stuA', { email: 'a@test.com', email_verified: true }).firestore();
    const stuBDb = testEnv.authenticatedContext('stuB', { email: 'b@test.com', email_verified: true }).firestore();
    const agentDb = testEnv.authenticatedContext('agent1', { email: 'ag@test.com', email_verified: true, agent: true }).firestore();
    const adminDb = testEnv.authenticatedContext('adm1', { email: 'admin@edufill.com', email_verified: true, admin: true }).firestore();

    // Public MockTests readable, non-admin write denied
    await assertSucceeds(getDoc(doc(unauthDb, 'MockTests/neet-2025')));
    await assertFails(setDoc(doc(stuADb, 'MockTests/hack'), { title: 'Hack' }));

    // Cross-user Users & Slot_Bookings denied
    await assertSucceeds(getDoc(doc(stuADb, 'Users/stuA')));
    await assertFails(getDoc(doc(stuBDb, 'Users/stuA')));
    await assertFails(getDoc(doc(stuBDb, 'Slot_Bookings/bookA')));
    await assertSucceeds(getDoc(doc(stuADb, 'Slot_Bookings/bookA')));

    // Role escalation on Users/{uid} denied
    await assertFails(updateDoc(doc(stuADb, 'Users/stuA'), { role: 'admin' }));
    await assertFails(updateDoc(doc(stuADb, 'Users/stuA'), { admin: true }));

    // Employees locked from students & unauthenticated; readable by agent/admin
    await assertFails(getDoc(doc(unauthDb, 'Employees/emp1')));
    await assertFails(getDoc(doc(stuADb, 'Employees/emp1')));
    await assertSucceeds(getDoc(doc(agentDb, 'Employees/emp1')));

    // Booking paymentStatus spoofing on create denied
    await assertFails(setDoc(doc(stuADb, 'Slot_Bookings/fakePaid'), { userId: 'stuA', paymentStatus: 'Paid' }));

    // Admin allowed full management
    await assertSucceeds(getDoc(doc(adminDb, 'Slot_Bookings/bookA')));
    await assertSucceeds(setDoc(doc(adminDb, 'Employees/emp2'), { name: 'Agent Two' }));

    console.log('ALL_FIRESTORE_RULES_EMULATOR_TESTS_PASSED');
  } finally {
    await testEnv.cleanup();
  }
}

run().catch((err) => {
  console.error('FIRESTORE_RULES_TEST_FAILED:', err);
  process.exit(1);
});
