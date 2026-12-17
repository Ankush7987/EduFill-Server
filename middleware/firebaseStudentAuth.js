'use strict';

const { firebaseAuth } = require('./firebaseAuth');

// All student endpoints enforce strict verified Firebase ID tokens.
module.exports = firebaseAuth;
