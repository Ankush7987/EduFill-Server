'use strict';

const pdfParseRaw = require('pdf-parse');
const parsePDF = typeof pdfParseRaw === 'function' ? pdfParseRaw : pdfParseRaw.default;

const CATEGORIES = ['General', 'OBC', 'EWS', 'SC', 'ST'];

// Ordered longest/most specific first so compound city/state patterns match before abbreviations.
const STATE_KEYWORDS = [
  ['Andaman & Nicobar', /\b(?:andaman|nicobar|port blair)\b/i],
  ['Andhra Pradesh', /\b(?:andhra pradesh|visakhapatnam|vishakhapatnam|vijayawada|guntur|nellore|kurnool|tirupati|kakinada|rajahmundry|anantapur|kadapa|eluru|ongole|srikakulam)\b/i],
  ['Arunachal Pradesh', /\b(?:arunachal pradesh|itanagar|naharlagun)\b/i],
  ['Assam', /\b(?:assam|guwahati|dibrugarh|silchar|jorhat|tezpur|barpeta|diphu|lakhimpur|dhubri)\b/i],
  ['Bihar', /\b(?:bihar|patna|gaya|bhagalpur|muzaffarpur|darbhanga|nalanda|purnia|madhepura|saharsa|bettiah|katihar|sasaram|rohtas)\b/i],
  ['Chandigarh', /\b(?:chandigarh)\b/i],
  ['Chhattisgarh', /\b(?:chhattisgarh|raipur|bhilai|bilaspur|jagdalpur|korba|rajnandgaon|ambikapur|raigarh|durg)\b/i],
  ['Dadra & Nagar Haveli', /\b(?:dadra|nagar haveli|silvassa|daman|diu)\b/i],
  ['Delhi', /\b(?:new delhi|delhi|ansari nagar|rohini|dwarka|shahdara)\b/i],
  ['Goa', /\b(?:goa|bambolim|panaji|panjim|margao)\b/i],
  ['Gujarat', /\b(?:gujarat|ahmedabad|surat|vadodara|baroda|rajkot|bhavnagar|jamnagar|gandhinagar|karamsad|anand|valsad|patan|junagadh|bhuj|navsari|porbandar|mehsana|dahod|palanpur)\b/i],
  ['Haryana', /\b(?:haryana|gurugram|gurgaon|faridabad|panipat|ambala|rohtak|hisar|karnal|kalpana chawla|nalhar|mewat|sonipat|bahadurgarh|jhajjar|rewari|bhiwani)\b/i],
  ['Himachal Pradesh', /\b(?:himachal pradesh|shimla|mandi|dharamshala|tanda|kangra|solan|hamirpur|chamba|nahan|kullu|una)\b/i],
  ['Jammu & Kashmir', /\b(?:jammu\s*(?:&|and)\s*kashmir|jammu|srinagar|anantnag|baramulla|doda|kathua|rajouri|vijaypur|udhampur)\b/i],
  ['Jharkhand', /\b(?:jharkhand|ranchi|jamshedpur|dhanbad|bokaro|hazaribagh|deoghar|palamu|dumka)\b/i],
  ['Karnataka', /\b(?:karnataka|bengaluru|bangalore|mysuru|mysore|mangaluru|mangalore|hubballi|hubli|dharwad|belagavi|belgaum|kalaburagi|gulbarga|manipal|tumkur|shivamogga|shimoga|bellary|ballari|raichur|hassan|mandya|bijapur|vijayapura|davangere|bidar|kolar|udupi|gadag|chamarajanagar|kodagu|karwar|koppal|yadgir)\b/i],
  ['Kerala', /\b(?:kerala|thiruvananthapuram|trivandrum|kochi|ernakulam|kozhikode|calicut|thrissur|trichur|kollam|kottayam|alappuzha|alleppey|palakkad|malappuram|manjeri|kannur|pariyaram|idukki|konni|wayanad|kasaragod)\b/i],
  ['Madhya Pradesh', /\b(?:madhya pradesh|bhopal|indore|gwalior|jabalpur|ujjain|rewa|sagar|satna|ratlam|vidisha|chhindwara|shahdol|shivpuri|datia|khandwa|seoni|neemuch|mandsaur)\b/i],
  ['Maharashtra', /\b(?:maharashtra|mumbai|pune|nagpur|nashik|aurangabad|chhatrapati sambhajinagar|thane|navi mumbai|solapur|kolhapur|sangli|miraj|akola|amravati|yavatmal|nanded|latur|wardha|sevagram|jalgaon|dhule|satara|ratnagiri|karad|loni|chandrapur|gondia|baramati|alibag|sindhudurg|osmanabad|parbhani|ahmednagar)\b/i],
  ['Manipur', /\b(?:manipur|imphal|churachandpur|lamphelpat)\b/i],
  ['Meghalaya', /\b(?:meghalaya|shillong|neigrihms|tura)\b/i],
  ['Mizoram', /\b(?:mizoram|aizawl|falkawn)\b/i],
  ['Nagaland', /\b(?:nagaland|kohima|dimapur)\b/i],
  ['Odisha', /\b(?:odisha|orissa|bhubaneswar|cuttack|rourkela|berhampur|brahmapur|sambalpur|burla|balasore|baripada|koraput|bolangir|balangir|puri|khordha|kalahandi|keonjhar|sundargarh|talcher|angul)\b/i],
  ['Puducherry', /\b(?:puducherry|pondicherry|jipmer|karaikal|yanam|mahe)\b/i],
  ['Punjab', /\b(?:punjab|ludhiana|amritsar|jalandhar|patiala|bathinda|faridkot|mohali|sas nagar|sangrur|kapurthala|hoshiarpur|firozpur|pathankot)\b/i],
  ['Rajasthan', /\b(?:rajasthan|jaipur|jodhpur|udaipur|kota|ajmer|bikaner|jhalawar|bharatpur|bhilwara|churu|pali|barmer|sikar|dungarpur|alwar|sri ganganagar|dausa|karauli|hanumangarh|bundi|banswara)\b/i],
  ['Sikkim', /\b(?:sikkim|gangtok|tadong)\b/i],
  ['Tamil Nadu', /\b(?:tamil nadu|tamilnadu|chennai|madras|coimbatore|madurai|tiruchirappalli|trichy|salem|tirunelveli|vellore|thanjavur|thoothukudi|tuticorin|kancheepuram|kanchipuram|tiruvallur|chengalpattu|erode|dharmapuri|villupuram|cuddalore|karur|namakkal|virudhunagar|pudukkottai|sivaganga|dindigul|ramanathapuram|tiruppur|nagapattinam|krishnagiri|nilgiris|ooty|kanyakumari|asaripllam|perambalur)\b/i],
  ['Telangana', /\b(?:telangana|hyderabad|warangal|nizamabad|karimnagar|bibinagar|yadadri|khammam|adilabad|mahabubnagar|mahbubnagar|nalgonda|siddipet|suryapet|sangareddy|nirmal|mancherial|bhadradri|kothagudem|vikarabad|wanaparthy|jagtial|nagarkurnool|secunderabad)\b/i],
  ['Tripura', /\b(?:tripura|agartala)\b/i],
  ['Uttar Pradesh', /\b(?:uttar pradesh|lucknow|kanpur|varanasi|banaras|bhu|agra|prayagraj|allahabad|meerut|gorakhpur|raebareli|rae bareli|aligarh|amu|jhansi|saifai|etawah|noida|greater noida|ghaziabad|bareilly|moradabad|muzaffarnagar|saharanpur|ayodhya|faizabad|basti|bahraich|firozabad|shahjahanpur|hardoi|deoria|siddharthnagar|pratapgarh|mirzapur|jaunpur|ghazipur|fatehpur|etah|kannauj|azamgarh|ambedkar nagar|banda|budaun|bulandshahr)\b/i],
  ['Uttarakhand', /\b(?:uttarakhand|dehradun|haridwar|roorkee|haldwani|rishikesh|srinagar garhwal|almora|rudrapur)\b/i],
  ['West Bengal', /\b(?:west bengal|kolkata|calcutta|howrah|darjeeling|siliguri|asansol|burdwan|bardhaman|purba bardhaman|kalyani|nadia|bankura|midnapore|medinipur|murshidabad|malda|rampurhat|raiganj|cooch behar|purulia|diamond harbour|uluberia|barasat|tamluk|jalpaiguri|krishnanagar|jhargram|arambagh|birbhum|santragachi|sagar dutta|kamarhati)\b/i],
];

const PIN_PREFIX_TO_STATE = [
  [/^11/, 'Delhi'],
  [/^12|^13/, 'Haryana'],
  [/^14|^15/, 'Punjab'],
  [/^16/, 'Chandigarh'],
  [/^17/, 'Himachal Pradesh'],
  [/^18|^19/, 'Jammu & Kashmir'],
  [/^2[0-35-8]|^24[0-35-7]/, 'Uttar Pradesh'],
  [/^24[4689]|^26[23]/, 'Uttarakhand'],
  [/^3[0-4]/, 'Rajasthan'],
  [/^3[6-9]/, 'Gujarat'],
  [/^403/, 'Goa'],
  [/^4[0-4]/, 'Maharashtra'],
  [/^4[5-8]/, 'Madhya Pradesh'],
  [/^49/, 'Chhattisgarh'],
  [/^50/, 'Telangana'],
  [/^5[1-3]/, 'Andhra Pradesh'],
  [/^5[6-9]/, 'Karnataka'],
  [/^605/, 'Puducherry'],
  [/^6[0-4]/, 'Tamil Nadu'],
  [/^6[7-9]/, 'Kerala'],
  [/^7[0-3]|^74[0-35-9]/, 'West Bengal'],
  [/^744/, 'Andaman & Nicobar'],
  [/^7[5-7]/, 'Odisha'],
  [/^78/, 'Assam'],
  [/^79[0-2]/, 'Arunachal Pradesh'],
  [/^79[34]/, 'Meghalaya'],
  [/^795/, 'Manipur'],
  [/^796/, 'Mizoram'],
  [/^797|^798/, 'Nagaland'],
  [/^799/, 'Tripura'],
  [/^737/, 'Sikkim'],
  [/^8[0145]/, 'Bihar'],
  [/^8[23]/, 'Jharkhand'],
];

function detectIndianState(rawText = '') {
  const input = String(rawText || '');
  if (!input.trim()) return 'India';

  for (const [stateName, regex] of STATE_KEYWORDS) {
    if (regex.test(input)) return stateName;
  }

  // Fallback to 6-digit Indian PIN code if present anywhere in the institute string
  const pinMatch = input.match(/\b([1-8]\d{5})\b/);
  if (pinMatch) {
    const pin = pinMatch[1];
    for (const [prefixRegex, stateName] of PIN_PREFIX_TO_STATE) {
      if (prefixRegex.test(pin)) return stateName;
    }
  }

  return 'India';
}

function canonicalCourse(course = '') {
  const raw = String(course || '').trim();
  const lower = raw.toLowerCase().replace(/\s+/g, ' ');
  if (/b\.?\s*sc\.?(?:\s*\(?hons\.?\)?)?\s*nursing|b\.?sc\.?\s*\(n\)/i.test(lower)) {
    return 'B.Sc. Nursing';
  }
  if (lower === 'mbbs') return 'MBBS';
  if (lower === 'bds') return 'BDS';
  if (lower === 'bams') return 'BAMS';
  if (lower === 'bhms') return 'BHMS';
  if (lower === 'bvsc' || lower === 'b.v.sc' || lower === 'b.v.sc.') return 'BVSc';
  if (lower === 'bsc' || lower === 'b.sc' || lower === 'b.sc.') return 'B.Sc';
  if (lower === 'ba' || lower === 'b.a' || lower === 'b.a.') return 'B.A';
  if (lower === 'bcom' || lower === 'b.com' || lower === 'b.com.') return 'B.Com';
  if (lower === 'bca') return 'BCA';
  if (lower === 'bba') return 'BBA';
  if (lower === 'btech' || lower === 'b.tech' || lower === 'b.e' || lower === 'be') return 'B.Tech';
  return raw.replace(/\s+/g, ' ').trim();
}

function cleanInstituteDisplayName(rawInstitute = '') {
  let s = String(rawInstitute || '');
  // Remove bracketed codes / pin markers / round remarks
  s = s.replace(/\([^)]*\)/g, ' ');
  // Remove standalone 6-digit pincodes and trailing punctuation
  s = s.replace(/[,;:\-]+\s*\b\d{6}\b/g, ' ');
  s = s.replace(/\b\d{6}\b/g, ' ');
  s = s.replace(/,/g, ' ');
  s = s.replace(/\s+/g, ' ').trim();
  // Strip leading serial numbers if leaked into capture (e.g. "12 4567 ...")
  s = s.replace(/^[,\-.\s]+|[,\-.\s]+$/g, '');
  return s;
}

/**
 * Produces a deterministic comparison key used to prevent duplicates across uploads
 * and during database deduplication without falsely collapsing distinct cities.
 */
function canonicalCollegeName(name = '') {
  return String(name || '')
    .toLowerCase()
    .replace(/\([^)]*\)/g, ' ')
    .replace(/\b\d{6}\b/g, ' ')
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildCanonicalSignature(name = '', course = '', exam = 'NEET') {
  const cName = canonicalCollegeName(name);
  const cCourse = canonicalCourse(course).toLowerCase();
  const cExam = String(exam || 'NEET').trim().toUpperCase();
  return `${cExam}::${cCourse}::${cName}`;
}

function mapCategory(rawCategory = '') {
  const cat = String(rawCategory || '').toUpperCase();
  if (cat.includes('OB') || cat.includes('BC')) return 'OBC';
  if (cat.includes('EW')) return 'EWS';
  if (cat.includes('SC') || cat.includes('SCHEDULE CASTE') || cat.includes('SCHEDULED CASTE')) return 'SC';
  if (cat.includes('ST') || cat.includes('SCHEDULE TRIBE') || cat.includes('SCHEDULED TRIBE')) return 'ST';
  return 'General';
}

function sanitizeCutoffs(raw = {}) {
  const out = { General: 0, OBC: 0, EWS: 0, SC: 0, ST: 0 };
  for (const cat of CATEGORIES) {
    const val = Number(raw?.[cat] ?? 0);
    out[cat] = Number.isFinite(val) && val > 0 ? Math.round(val * 100) / 100 : 0;
  }
  return out;
}

function isHeaderNoiseLine(line = '') {
  const l = line.trim().toLowerCase();
  if (!l) return true;
  if (/^page\s+\d+(?:\s+of\s+\d+)?$/.test(l)) return true;
  if (/^(?:sno|s\.?\s*no\.?|sr\.?\s*no\.?)\s+rank\b/.test(l)) return true;
  if (/^rank\s+allotted\s+quota\b/.test(l)) return true;
  if (/^final\s+result\s+of\b/.test(l)) return true;
  if (/^provisional\s+result\s+of\b/.test(l)) return true;
  if (/^medical\s+counselling\s+committee\b/.test(l)) return true;
  if (/^directorate\s+general\s+of\s+health\s+services\b/.test(l)) return true;
  return false;
}

const QUOTA_PATTERNS = [
  'All India',
  'Open Seat Quota',
  'Deemed\\/Paid Seats Quota',
  'Deemed\\/Paid Quota',
  'Paid Seats Quota',
  'IP University Quota',
  'Non-Resident Indian(?: Quota)?',
  'NRI Quota',
  'B\\.?Sc\\.?\\s*Nursing All India',
  'B\\.?Sc\\.?\\s*Nursing Delhi NCR CW Quota',
  'B\\.?Sc\\.?\\s*Nursing Delhi NCR',
  'B\\.?Sc\\.?\\s*Nursing IP CW Quota',
  'B\\.?Sc\\.?\\s*Nursing ESIC Quota',
  'Delhi NCR Children\\/Widows.*?DU Quota',
  'Delhi NCR Children\\/Widows.*?IP Quota',
  'Delhi University Quota',
  'Employees State Insurance Scheme Nursing Quota.*?',
  'Employees State Insurance Scheme(?: \\(ESI\\))?',
  'ESIC(?: Quota)?',
  'Foreign Country Quota',
  'Internal\\s*-?\\s*Puducherry UT Domicile',
  'Puducherry Domicile',
  'Jain Minority Quota',
  'Jamia Internal Quota',
  'Muslim Minority Quota',
  'Muslim OBC Quota',
  'Muslim Quota',
  'Muslim ST Quota',
  'Muslim Women Quota',
  'Non-Resident Indian.*?Quota',
  'Aligarh Muslim University \\(AMU\\) Quota',
  '\\(AMU\\) Self finance All India',
  '\\(AMU\\) Self finance internal',
  'BHU Quota',
  'Banaras Hindu University.*?Quota',
  'CW Quota',
];

const CATEGORY_PATTERNS = [
  'Open PwD',
  'Open',
  'UR PwD',
  'UR',
  'General-EWS PwD',
  'General-EWS',
  'Gen-EWS PwD',
  'Gen-EWS',
  'EWS PwD',
  'EWS',
  'OBC-NCL PwD',
  'OBC-NCL',
  'OBC PwD',
  'OBC',
  'SC PwD',
  'SC',
  'Scheduled? Caste.*?',
  'ST PwD',
  'ST',
  'Scheduled? Tribe.*?',
  'General PwD',
  'General',
  'GN PwD',
  'GN',
];

const COURSE_PATTERN =
  'MBBS|BDS|BAMS|BHMS|BVSc|B\\.?Sc\\.?\\s*(?:\\(?Hons\\.?\\)?\\s*)?Nursing|B\\.?Sc\\.?\\(N\\)';

const STATUS_PATTERN =
  'Allotted|Reported|Retained|Upgraded|Fresh\\s+Allotment|Allotted-Fresh|Re-Allotted|Joined';

/**
 * Extracts text from a PDF buffer cleanly per page while removing headers/footers.
 */
async function extractStructuredPdfText(dataBuffer) {
  const pagesText = [];
  const options = {
    max: 0,
    pagerender: async (pageData) => {
      const content = await pageData.getTextContent({
        normalizeWhitespace: true,
        disableCombineTextItems: false,
      });
      let lastY;
      let pageStr = '';
      for (const item of content.items) {
        const str = item.str || '';
        const y = Array.isArray(item.transform) ? item.transform[5] : undefined;
        if (lastY === y || lastY === undefined) {
          pageStr += (pageStr.endsWith(' ') || str.startsWith(' ') ? '' : ' ') + str;
        } else {
          pageStr += '\n' + str;
        }
        lastY = y;
      }
      pagesText.push(pageStr);
      return pageStr;
    },
  };

  const parsed = await parsePDF(dataBuffer, options);
  const rawCombined = pagesText.length > 0 ? pagesText.join('\n') : String(parsed?.text || '');
  const cleanLines = rawCombined
    .split(/\r?\n/)
    .map((l) => l.replace(/"/g, ' ').replace(/\s+/g, ' ').trim())
    .filter((l) => l && !isHeaderNoiseLine(l));

  return {
    totalPages: Number(parsed?.numpages) || pagesText.length || 1,
    lines: cleanLines,
    flatText: cleanLines.join(' ').replace(/\s+/g, ' ').trim(),
  };
}

/**
 * Extracts college cutoffs from MCC PDF text lines (pure function — unit-testable without PDF binary).
 */
function parseMccPdfText(flatText, lines = [], opts = {}) {
  const examName = String(opts.exam || 'NEET').trim() || 'NEET';
  const normalizedFlat = String(flatText || '')
    .replace(/\r?\n/g, ' ')
    .replace(/"/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  const quotas = QUOTA_PATTERNS.join('|');
  const categories = CATEGORY_PATTERNS.join('|');

  // Pass 1: Strict MCC Allotment Row Regex (handles optional leading S.No, optional PIN code, optional Option No.)
  const mccRegex = new RegExp(
    `(?:^|\\s)(?:\\d{1,6}\\s+)?(\\d{1,8})\\s+(${quotas})\\s+(.+?)\\s+(${COURSE_PATTERN})\\s+(${categories})\\s+(${categories})(?:\\s+\\d{1,4})?\\s+(${STATUS_PATTERN})(?=\\s|$)`,
    'gi'
  );

  const uniqueCollegesMap = new Map();
  let matchCount = 0;
  let detectedFormat = 'MCC_ALLOTMENT';

  const upsertParsedRow = ({ rawInstitute, course, categoryRaw, cutoffsObj, explicitState }) => {
    const cleanName = cleanInstituteDisplayName(rawInstitute);
    if (!cleanName || cleanName.length < 3) return;
    // Reject accidental junk captures starting purely with keywords
    if (/^(?:rank|sno|sr\s*no|quota|allotted)\b/i.test(cleanName)) return;

    const normCourse = canonicalCourse(course);
    const sig = buildCanonicalSignature(cleanName, normCourse, examName);
    const inferredState =
      explicitState && explicitState !== 'India'
        ? explicitState
        : detectIndianState(`${rawInstitute} ${cleanName}`);

    if (!uniqueCollegesMap.has(sig)) {
      uniqueCollegesMap.set(sig, {
        name: cleanName,
        course: normCourse,
        exam: examName,
        state: inferredState,
        cutoffs: { General: 0, OBC: 0, EWS: 0, SC: 0, ST: 0 },
      });
    }

    const entry = uniqueCollegesMap.get(sig);
    if (entry.state === 'India' && inferredState !== 'India') {
      entry.state = inferredState;
    }

    if (cutoffsObj) {
      for (const cat of CATEGORIES) {
        const val = Number(cutoffsObj[cat] || 0);
        if (val > 0) {
          if (examName === '12th') {
            entry.cutoffs[cat] =
              entry.cutoffs[cat] === 0 ? val : Math.min(entry.cutoffs[cat], val);
          } else if (val > entry.cutoffs[cat]) {
            entry.cutoffs[cat] = val;
          }
        }
      }
    } else if (categoryRaw !== undefined && cutoffsObj === undefined) {
      // Handled by caller rank
    }
  };

  let match;
  while ((match = mccRegex.exec(normalizedFlat)) !== null) {
    const rank = Number.parseInt(match[1], 10);
    if (!Number.isFinite(rank) || rank <= 0 || rank > 5_000_000) continue;

    const rawInstitute = match[3];
    const course = match[4];
    const allottedCat = mapCategory(match[5]);

    matchCount++;
    const cutoffsObj = { General: 0, OBC: 0, EWS: 0, SC: 0, ST: 0 };
    cutoffsObj[allottedCat] = rank;
    upsertParsedRow({ rawInstitute, course, cutoffsObj });
  }

  // Pass 2: Summary / Exported Cutoff Table PDF parser (if Pass 1 matched nothing, e.g., Edufills Cutoff Sheet)
  if (uniqueCollegesMap.size === 0 && Array.isArray(lines) && lines.length > 0) {
    const summaryRegex = new RegExp(
      `^(?:\\d+\\s+)?(.+?)\\s+(NEET|12th)\\s+(${COURSE_PATTERN}|B\\.?Sc\\.?|B\\.?A\\.?|B\\.?Com\\.?|BCA|BBA|B\\.?Tech\\.?)\\s+([A-Za-z&\\s]{3,32})\\s+(\\d+(?:\\.\\d+)?%?|-)\\s+(\\d+(?:\\.\\d+)?%?|-)\\s+(\\d+(?:\\.\\d+)?%?|-)\\s+(\\d+(?:\\.\\d+)?%?|-)\\s+(\\d+(?:\\.\\d+)?%?|-)$`,
      'i'
    );
    const parseCellNum = (v) => {
      if (!v || v === '-') return 0;
      const n = parseFloat(String(v).replace('%', ''));
      return Number.isFinite(n) && n > 0 ? n : 0;
    };

    for (const line of lines) {
      const m = line.match(summaryRegex);
      if (!m) continue;
      matchCount++;
      detectedFormat = 'SUMMARY_TABLE';
      const cutoffsObj = {
        General: parseCellNum(m[5]),
        OBC: parseCellNum(m[6]),
        EWS: parseCellNum(m[7]),
        SC: parseCellNum(m[8]),
        ST: parseCellNum(m[9]),
      };
      upsertParsedRow({
        rawInstitute: m[1],
        course: m[3],
        explicitState: m[4].trim(),
        cutoffsObj,
      });
    }
  }

  const colleges = Array.from(uniqueCollegesMap.values());
  const courseBreakdown = {};
  const categoryCounts = { General: 0, OBC: 0, EWS: 0, SC: 0, ST: 0 };

  for (const col of colleges) {
    courseBreakdown[col.course] = (courseBreakdown[col.course] || 0) + 1;
    for (const cat of CATEGORIES) {
      if (col.cutoffs[cat] > 0) categoryCounts[cat]++;
    }
  }

  return {
    detectedFormat,
    matchedRows: matchCount,
    colleges,
    courseBreakdown,
    categoryCounts,
  };
}

async function parseCollegePdfBuffer(dataBuffer, opts = {}) {
  if (!parsePDF) throw new Error('PDF parser library missing.');
  const { totalPages, lines, flatText } = await extractStructuredPdfText(dataBuffer);
  const parsed = parseMccPdfText(flatText, lines, opts);
  return {
    totalPages,
    ...parsed,
  };
}

/**
 * Classifies extracted colleges against existing MongoDB documents by canonical signature.
 */
function classifyUploadConflicts(extractedColleges = [], existingDocs = []) {
  const existingMap = new Map();
  for (const doc of existingDocs) {
    const sig = buildCanonicalSignature(doc.name, doc.course, doc.exam || 'NEET');
    if (!existingMap.has(sig)) {
      existingMap.set(sig, {
        id: doc._id ? String(doc._id) : String(doc.id || ''),
        name: doc.name,
        course: doc.course,
        exam: doc.exam || 'NEET',
        state: doc.state || 'India',
        cutoffs: sanitizeCutoffs(doc.cutoffs),
      });
    }
  }

  const newColleges = [];
  const conflicts = [];
  let exactSameCount = 0;
  let valueChangedCount = 0;

  for (const incoming of extractedColleges) {
    const sig = buildCanonicalSignature(incoming.name, incoming.course, incoming.exam || 'NEET');
    const existing = existingMap.get(sig);
    if (!existing) {
      newColleges.push(incoming);
    } else {
      const hasDiff =
        CATEGORIES.some((cat) => Number(incoming.cutoffs?.[cat] || 0) !== Number(existing.cutoffs?.[cat] || 0)) ||
        (incoming.state !== 'India' && existing.state === 'India');

      if (hasDiff) valueChangedCount++;
      else exactSameCount++;

      conflicts.push({
        signature: sig,
        hasDiff,
        incoming,
        existing,
      });
    }
  }

  return {
    newColleges,
    conflicts,
    exactSameCount,
    valueChangedCount,
  };
}

/**
 * Scans all MongoDB college docs for canonical duplicates and computes safe merged survivor records.
 */
function planDatabaseDeduplication(allDocs = []) {
  const groups = new Map();

  for (const doc of allDocs) {
    const exam = String(doc.exam || 'NEET').trim() || 'NEET';
    const sig = buildCanonicalSignature(doc.name, doc.course, exam);
    if (!groups.has(sig)) groups.set(sig, []);
    groups.get(sig).push(doc);
  }

  const updates = [];
  const deleteIds = [];
  const sampleGroups = [];

  for (const [signature, docs] of groups.entries()) {
    if (docs.length <= 1) continue;

    // Pick best primary doc: prefer non-'India' state, cleaner name without leftover 6-digit pin, most non-zero cutoffs
    const sorted = [...docs].sort((a, b) => {
      const stateScoreA = a.state && a.state !== 'India' ? 1 : 0;
      const stateScoreB = b.state && b.state !== 'India' ? 1 : 0;
      if (stateScoreB !== stateScoreA) return stateScoreB - stateScoreA;

      const pinPenaltyA = /\b\d{6}\b/.test(String(a.name || '')) ? 1 : 0;
      const pinPenaltyB = /\b\d{6}\b/.test(String(b.name || '')) ? 1 : 0;
      if (pinPenaltyA !== pinPenaltyB) return pinPenaltyA - pinPenaltyB;

      const filledA = CATEGORIES.filter((c) => Number(a.cutoffs?.[c] || 0) > 0).length;
      const filledB = CATEGORIES.filter((c) => Number(b.cutoffs?.[c] || 0) > 0).length;
      return filledB - filledA;
    });

    const survivor = sorted[0];
    const redundant = sorted.slice(1);
    const exam = String(survivor.exam || 'NEET').trim() || 'NEET';
    const mergedCutoffs = { General: 0, OBC: 0, EWS: 0, SC: 0, ST: 0 };

    for (const d of docs) {
      for (const cat of CATEGORIES) {
        const val = Number(d.cutoffs?.[cat] || 0);
        if (val <= 0) continue;
        if (exam === '12th') {
          mergedCutoffs[cat] =
            mergedCutoffs[cat] === 0 ? val : Math.min(mergedCutoffs[cat], val);
        } else {
          mergedCutoffs[cat] = Math.max(mergedCutoffs[cat], val);
        }
      }
    }

    const bestStateDoc = sorted.find((d) => d.state && d.state !== 'India');
    const resolvedState =
      bestStateDoc?.state ||
      detectIndianState(survivor.name);

    const cleanedName = cleanInstituteDisplayName(survivor.name) || survivor.name;
    const normCourse = canonicalCourse(survivor.course);

    updates.push({
      id: survivor._id,
      name: cleanedName,
      course: normCourse,
      state: resolvedState,
      cutoffs: mergedCutoffs,
    });

    for (const r of redundant) {
      deleteIds.push(r._id);
    }

    if (sampleGroups.length < 15) {
      sampleGroups.push({
        signature,
        keptName: cleanedName,
        course: normCourse,
        exam,
        state: resolvedState,
        duplicateCount: docs.length,
        mergedCutoffs,
      });
    }
  }

  return {
    totalScanned: allDocs.length,
    duplicateGroupsCount: updates.length,
    redundantCount: deleteIds.length,
    updates,
    deleteIds,
    sampleGroups,
  };
}

module.exports = {
  CATEGORIES,
  detectIndianState,
  canonicalCourse,
  cleanInstituteDisplayName,
  canonicalCollegeName,
  buildCanonicalSignature,
  parseMccPdfText,
  parseCollegePdfBuffer,
  classifyUploadConflicts,
  planDatabaseDeduplication,
};
