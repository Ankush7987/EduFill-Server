const mongoose = require('mongoose');

const collegeSchema = new mongoose.Schema({
    name: { type: String, required: true },
    course: { type: String, required: true },
    state: { type: String, default: "India" },
    exam: { type: String, default: "NEET" },
    // 🌟 NAYA SCHEMA: Ek hi college me saari categories!
    cutoffs: {
        General: { type: Number, default: 0 },
        OBC: { type: Number, default: 0 },
        EWS: { type: Number, default: 0 },
        SC: { type: Number, default: 0 },
        ST: { type: Number, default: 0 }
    }
});

// These indexes support the public predictor's first-pass filters. Create them
// in Atlas during a low-traffic window if the collection is already large.
for (const category of ['General', 'OBC', 'EWS', 'SC', 'ST']) {
  collegeSchema.index({ exam: 1, state: 1, course: 1, [`cutoffs.${category}`]: 1 });
}
collegeSchema.index({ exam: 1, name: 1, course: 1 });

module.exports = mongoose.model('College', collegeSchema);
