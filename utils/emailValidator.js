'use strict';

const dns = require('node:dns');
const { URL } = require('node:url');

const EMAIL_REGEX = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)+$/i;

// Well-known real mail providers skip DNS MX roundtrip for fast, reliable signup
const TRUSTED_REAL_DOMAINS = new Set([
  'gmail.com',
  'googlemail.com',
  'outlook.com',
  'hotmail.com',
  'live.com',
  'msn.com',
  'yahoo.com',
  'yahoo.co.in',
  'yahoo.in',
  'ymail.com',
  'icloud.com',
  'me.com',
  'mac.com',
  'proton.me',
  'protonmail.com',
  'pm.me',
  'zoho.com',
  'zohomail.in',
  'rediffmail.com',
  'aol.com',
  'gmx.com',
  'gmx.net',
  'edufill.com',
  'edufills.com',
]);

// Comprehensive disposable / temporary email provider domains
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  '10minutemail.com',
  '10minutemail.net',
  '10minutemail.org',
  '10minutemail.co.uk',
  '10minutesmail.com',
  '10minmail.com',
  '10mail.org',
  '20minutemail.com',
  '20email.eu',
  '33mail.com',
  'agedmail.com',
  'akapost.com',
  'amilegit.com',
  'anonbox.net',
  'anonymbox.com',
  'antichef.com',
  'antispam.de',
  'armyspy.com',
  'bcaoo.com',
  'binkmail.com',
  'bio-muesli.net',
  'bobmail.info',
  'bofthew.com',
  'brefmail.com',
  'bsnow.net',
  'bugmenot.com',
  'bumpymail.com',
  'burnermail.io',
  'byom.de',
  'chammy.info',
  'chogmail.com',
  'clrmail.com',
  'cool.fr.nf',
  'courriel.fr.nf',
  'crazymailing.com',
  'cubiclink.com',
  'curryworld.de',
  'cust.in',
  'cuvox.de',
  'dacoolest.com',
  'dayrep.com',
  'dcemail.com',
  'deadaddress.com',
  'despam.it',
  'devnullmail.com',
  'dfgh.net',
  'digitalsanctuary.com',
  'discard.email',
  'discardmail.com',
  'discardmail.de',
  'disposable.com',
  'disposableaddress.com',
  'disposableemailaddresses.com',
  'disposableinbox.com',
  'dispose.it',
  'disposeamail.com',
  'disposemail.com',
  'dispostable.com',
  'dm.w3internet.co.uk',
  'dodgeit.com',
  'dodgit.com',
  'donemail.ru',
  'dontreg.com',
  'dontsendmespam.de',
  'dropmail.me',
  'dump-email.info',
  'dumpmail.de',
  'dumpyemail.com',
  'e4ward.com',
  'easytrashmail.com',
  'einrot.com',
  'email60.com',
  'emaildienst.de',
  'emailfake.com',
  'emailgo.de',
  'emailias.com',
  'emailigo.de',
  'emailinfive.com',
  'emailmiser.com',
  'emailnator.com',
  'emailondeck.com',
  'emailproxsy.com',
  'emailsensei.com',
  'emailtemporanea.com',
  'emailtemporanea.net',
  'emailtemporar.ro',
  'emailtemporario.com.br',
  'emailthe.net',
  'emailtmp.com',
  'emailwarden.com',
  'emailx.at.hm',
  'emailxfer.com',
  'emz.net',
  'enterto.com',
  'ephemail.net',
  'etranquil.com',
  'etranquil.net',
  'etranquil.org',
  'evopo.com',
  'explodemail.com',
  'express.net.ua',
  'eyepaste.com',
  'fake-box.com',
  'fake-mail.cf',
  'fake-mail.ga',
  'fake-mail.ml',
  'fakeinbox.com',
  'fakeinformation.com',
  'fakemail.fr',
  'fakemail.net',
  'fakemailgenerator.com',
  'fansworldwide.de',
  'fastacura.com',
  'fastchevy.com',
  'fastchrysler.com',
  'fastkawasaki.com',
  'fastmazda.com',
  'fastmitsubishi.com',
  'fastnissan.com',
  'fastsubaru.com',
  'fastsuzuki.com',
  'fasttoyota.com',
  'fastyamaha.com',
  'filzmail.com',
  'fizmail.com',
  'fleckens.hu',
  'fr33mail.info',
  'frapmail.com',
  'front14.org',
  'fux0ringduh.com',
  'garliclife.com',
  'get1mail.com',
  'get2mail.fr',
  'getairmail.com',
  'getmails.eu',
  'getnada.com',
  'getonemail.com',
  'getonemail.net',
  'ghosttexter.de',
  'girlsundertheinfluence.com',
  'gishpuppy.com',
  'gmailnator.com',
  'goemailgo.com',
  'gorillaswithdirtyarmpits.com',
  'gotmail.com',
  'gotmail.net',
  'gotmail.org',
  'gotti.otherinbox.com',
  'great-host.in',
  'greensloth.com',
  'grr.la',
  'gsrv.co.uk',
  'guerillamail.biz',
  'guerillamail.com',
  'guerillamail.de',
  'guerillamail.info',
  'guerillamail.net',
  'guerillamail.org',
  'guerrillamail.biz',
  'guerrillamail.com',
  'guerrillamail.de',
  'guerrillamail.info',
  'guerrillamail.net',
  'guerrillamail.org',
  'guerrillamailblock.com',
  'gustr.com',
  'harakirimail.com',
  'hat-geld.de',
  'hatespam.org',
  'herp.in',
  'hidemail.de',
  'hidzz.com',
  'hmamail.com',
  'hochsitze.com',
  'hotpop.com',
  'hulapla.de',
  'ieatspam.eu',
  'ieatspam.info',
  'ieh-mail.de',
  'ihateyoualot.info',
  'iheartspam.org',
  'imails.info',
  'inboxalias.com',
  'inboxbear.com',
  'inboxclean.com',
  'inboxclean.org',
  'inboxkitten.com',
  'incognitomail.com',
  'incognitomail.net',
  'incognitomail.org',
  'insorg-mail.info',
  'instant-mail.de',
  'ipoo.org',
  'irish2me.com',
  'iwi.net',
  'jetable.com',
  'jetable.fr.nf',
  'jetable.net',
  'jetable.org',
  'jnxjn.com',
  'jourrapide.com',
  'jsrsolutions.com',
  'kasmail.com',
  'kaspop.com',
  'keepmymail.com',
  'killmail.com',
  'killmail.net',
  'kir.ch.tc',
  'klassmaster.com',
  'klzlk.com',
  'koszmail.pl',
  'kulturbetrieb.info',
  'kurzepost.de',
  'letthemeatspam.com',
  'lhsdv.com',
  'lifebyfood.com',
  'link2mail.net',
  'linshiyouxiang.net',
  'litedrop.com',
  'lol.ovpn.to',
  'lortemail.dk',
  'lovemeleaveme.com',
  'lr78.com',
  'lroid.com',
  'lukop.dk',
  'luxusmail.org',
  'm4ilweb.info',
  'maboard.com',
  'mail-temporaire.fr',
  'mail.by',
  'mail.gw',
  'mail.mezimages.net',
  'mail.tm',
  'mail2rss.org',
  'mail333.com',
  'mail4trash.com',
  'mailbidon.com',
  'mailbiz.biz',
  'mailblocks.com',
  'mailcatch.com',
  'mailde.de',
  'mailde.info',
  'maildrop.cc',
  'maileater.com',
  'mailexpire.com',
  'mailfa.tk',
  'mailforspam.com',
  'mailfreeonline.com',
  'mailfs.com',
  'mailguard.me',
  'mailimate.com',
  'mailin8r.com',
  'mailinater.com',
  'mailinator.com',
  'mailinator.net',
  'mailinator.org',
  'mailinator2.com',
  'mailincubator.com',
  'mailismagic.com',
  'mailme.lv',
  'mailme24.com',
  'mailmetrash.com',
  'mailmoat.com',
  'mailms.com',
  'mailnesia.com',
  'mailnull.com',
  'mailorg.org',
  'mailpick.biz',
  'mailproxsy.com',
  'mailquack.com',
  'mailrock.biz',
  'mailsac.com',
  'mailscrap.com',
  'mailshell.com',
  'mailsiphon.com',
  'mailtemp.info',
  'mailtome.de',
  'mailtothis.com',
  'mailtrash.net',
  'mailtv.net',
  'mailtv.tv',
  'mailzilla.com',
  'mailzilla.org',
  'makemetheking.com',
  'manybrain.com',
  'mbx.cc',
  'mega.zik.dj',
  'meinspamschutz.de',
  'meltmail.com',
  'messagebeamer.de',
  'mezimages.net',
  'mierdamail.com',
  'mintemail.com',
  'misterpinball.de',
  'moakt.cc',
  'moakt.co',
  'moakt.com',
  'mohmal.com',
  'mohmal.im',
  'mohmal.in',
  'mohmal.tech',
  'moncourrier.fr.nf',
  'monemail.fr.nf',
  'monmail.fr.nf',
  'msa.minsmail.com',
  'mt2009.com',
  'mt2014.com',
  'mx0.wwwnew.eu',
  'mycard.net.ua',
  'mycleaninbox.net',
  'mypartyclip.de',
  'myphantomemail.com',
  'mysamp.de',
  'mytemp.email',
  'mytempemail.com',
  'mytempmail.com',
  'mytrashmail.com',
  'nada.email',
  'nada.ltd',
  'neomailbox.com',
  'nepwk.com',
  'nervmich.net',
  'nervtmich.net',
  'netmails.com',
  'netmails.net',
  'netzidiot.de',
  'neverbox.com',
  'no-spam.ws',
  'noblepioneer.com',
  'nomail.pw',
  'nomail.xl.cx',
  'nomail2me.com',
  'nomorespamemails.com',
  'nospam.ze.tc',
  'nospam4.us',
  'nospamfor.us',
  'nospammail.net',
  'nowmymail.com',
  'nurfuerspam.de',
  'nus.edu.sg',
  'nwldx.com',
  'objectmail.com',
  'obobbo.com',
  'odaymail.com',
  'one-time.email',
  'oneoffemail.com',
  'onewaymail.com',
  'online.ms',
  'oopi.org',
  'ordinaryamerican.net',
  'otherinbox.com',
  'ourklips.com',
  'outlawspam.com',
  'ovpn.to',
  'owlpic.com',
  'pancakemail.com',
  'pimpedupmyspace.com',
  'pjjkp.com',
  'plexolan.de',
  'poczta.onet.pl',
  'politikerclub.de',
  'poofy.org',
  'pookmail.com',
  'privacy.net',
  'proxymail.eu',
  'prtnx.com',
  'putthisinyourspamdatabase.com',
  'quickinbox.com',
  'rcpt.at',
  'reallymymail.com',
  'recode.me',
  'recursor.net',
  'regbypass.com',
  'regbypass.comsafe-mail.net',
  'rejectmail.com',
  'rhyta.com',
  'rklips.com',
  'rmqkr.net',
  'royal.net',
  'rppkn.com',
  'rtrtr.com',
  's0ny.net',
  'safe-mail.net',
  'safersignup.de',
  'safetymail.info',
  'safetypost.de',
  'sandelf.de',
  'saynotospams.com',
  'selfdestructingmail.com',
  'sendspamhere.com',
  'sharklasers.com',
  'shieldedmail.com',
  'shiftmail.com',
  'shitmail.me',
  'shitmail.org',
  'shortmail.net',
  'sibmail.com',
  'skeefmail.com',
  'slaskpost.se',
  'slopsbox.com',
  'smailpro.com',
  'smashmail.de',
  'smellfear.com',
  'snakemail.com',
  'sneakemail.com',
  'snkmail.com',
  'sofimail.com',
  'sofort-mail.de',
  'sogetthis.com',
  'soodonims.com',
  'spam.la',
  'spam.su',
  'spam4.me',
  'spamavert.com',
  'spambob.com',
  'spambob.net',
  'spambob.org',
  'spambog.com',
  'spambog.de',
  'spambog.ru',
  'spambox.info',
  'spambox.us',
  'spamcannon.com',
  'spamcannon.net',
  'spamcon.org',
  'spamcorptastic.com',
  'spamcowboy.com',
  'spamcowboy.net',
  'spamcowboy.org',
  'spamday.com',
  'spamex.com',
  'spamfree24.com',
  'spamfree24.de',
  'spamfree24.eu',
  'spamfree24.info',
  'spamfree24.net',
  'spamfree24.org',
  'spamgoes.in',
  'spamgourmet.com',
  'spamgourmet.net',
  'spamgourmet.org',
  'spamherelots.com',
  'spamhereplease.com',
  'spamhole.com',
  'spamify.com',
  'spaminator.de',
  'spamkill.info',
  'spaml.com',
  'spaml.de',
  'spammotel.com',
  'spamobox.com',
  'spamoff.de',
  'spamslicer.com',
  'spamspot.com',
  'spamthis.co.uk',
  'spamthisplease.com',
  'spamtrail.com',
  'speed.1s.fr',
  'spoofmail.de',
  'stuffmail.de',
  'supergreatmail.com',
  'supermailer.jp',
  'superrito.com',
  'suremail.info',
  'tafmail.com',
  'teewars.org',
  'teleworm.com',
  'teleworm.us',
  'temp-mail.com',
  'temp-mail.de',
  'temp-mail.io',
  'temp-mail.org',
  'temp-mail.ru',
  'temp.emeraldwebmail.com',
  'tempail.com',
  'tempalias.com',
  'tempe-mail.com',
  'tempemail.biz',
  'tempemail.co.za',
  'tempemail.com',
  'tempemail.net',
  'tempinbox.co.uk',
  'tempinbox.com',
  'tempmail.co',
  'tempmail.de',
  'tempmail.eu',
  'tempmail.it',
  'tempmail.net',
  'tempmail.org',
  'tempmail.plus',
  'tempmail.us',
  'tempmail2.com',
  'tempmailaddress.com',
  'tempmailer.com',
  'tempmailer.de',
  'tempmailo.com',
  'tempomail.fr',
  'temporarily.de',
  'temporarioemail.com.br',
  'temporaryemail.net',
  'temporaryemail.us',
  'temporaryforwarding.com',
  'temporaryinbox.com',
  'temporarymailaddress.com',
  'tempr.email',
  'thanksnospam.info',
  'thankyou2010.com',
  'thecloudindex.com',
  'thisisnotmyrealemail.com',
  'thismail.net',
  'throwawayemailaddress.com',
  'throwawaymail.com',
  'tilien.com',
  'tmail.ws',
  'tmailinator.com',
  'tmpmail.net',
  'tmpmail.org',
  'tradermail.info',
  'trash-amil.com',
  'trash-mail.at',
  'trash-mail.com',
  'trash-mail.de',
  'trash2009.com',
  'trashdevil.com',
  'trashemail.de',
  'trashmail.at',
  'trashmail.com',
  'trashmail.de',
  'trashmail.me',
  'trashmail.net',
  'trashmail.org',
  'trashmail.ws',
  'trashmailer.com',
  'trashymail.com',
  'trashymail.net',
  'trialmail.de',
  'trillianpro.com',
  'twinmail.de',
  'tyldd.com',
  'uggsrock.com',
  'upliftnow.com',
  'uplipht.com',
  'venompen.com',
  'veryrealemail.com',
  'viditag.com',
  'viewcastmedia.com',
  'viewcastmedia.net',
  'viewcastmedia.org',
  'webm4il.info',
  'wegwerfadresse.de',
  'wegwerfemail.com',
  'wegwerfemail.de',
  'wegwerfmail.de',
  'wegwerfmail.info',
  'wegwerfmail.net',
  'wegwerfmail.org',
  'wh4f.org',
  'whyspam.me',
  'willhackforfood.biz',
  'willselfdestruct.com',
  'winemaven.info',
  'wronghead.com',
  'wuzup.net',
  'wuzupmail.net',
  'wwwnew.eu',
  'xagloo.com',
  'xemaps.com',
  'xents.com',
  'xmaily.com',
  'xoxy.net',
  'yep.it',
  'yogamaven.com',
  'yopmail.com',
  'yopmail.fr',
  'yopmail.net',
  'yourdomain.com',
  'ypmail.webarnak.fr.eu.org',
  'yuurok.com',
  'zehnminuten.de',
  'zehnminutenmail.de',
  'zippymail.info',
  'zoemail.net',
  'zoemail.org',
  'zomg.info',
]);

// Remove accidental university domain if present; nus.edu.sg is real!
DISPOSABLE_EMAIL_DOMAINS.delete('nus.edu.sg');

const DISPOSABLE_KEYWORD_PATTERN =
  /(?:^|\.|-)(?:tempmail|temp-mail|tempemail|tempinbox|10minutemail|10minmail|20minutemail|guerrillamail|guerillamail|mailinator|yopmail|throwaway|trashmail|trash-mail|fakeinbox|fakemail|burnermail|disposable|spambog|emailnator|gmailnator|tmpmail|minuteinbox)(?:\.|$|-)/i;

const DISPOSABLE_MX_HOSTS = [
  'mailinator.com',
  'guerrillamail.com',
  'yopmail.com',
  'temp-mail.org',
  'tempmail.plus',
  'trashmail.com',
  'emailondeck.com',
  'dropmail.me',
  'mohmal.com',
  'mail.tm',
  'tmpmail.org',
  'mailnesia.com',
  'dispostable.com',
  'getnada.com',
  'sharklasers.com',
  'tempail.com',
  '10minutemail.com',
  'maildrop.cc',
  'mailsac.com',
];

const RESERVED_NON_PROD_DOMAINS = new Set([
  'example.com',
  'example.net',
  'example.org',
  'test.com',
  'test.in',
  'invalid',
  'localhost',
]);

const dnsCache = new Map();
const DNS_CACHE_TTL_MS = 30 * 60 * 1000;
const DNS_CACHE_MAX = 1000;

function extractEmailParts(rawEmail) {
  const normalized = String(rawEmail || '').trim().toLowerCase();
  if (!normalized || normalized.length > 254 || !EMAIL_REGEX.test(normalized)) {
    return { validSyntax: false, normalized, localPart: '', domain: '' };
  }
  const atIdx = normalized.lastIndexOf('@');
  const localPart = normalized.slice(0, atIdx);
  const domain = normalized.slice(atIdx + 1);
  if (!localPart || localPart.length > 64 || !domain || domain.includes('..') || domain.startsWith('.') || domain.endsWith('.')) {
    return { validSyntax: false, normalized, localPart, domain };
  }
  return { validSyntax: true, normalized, localPart, domain };
}

function matchesDomainOrSubdomain(domain, domainSet) {
  if (!domain) return false;
  if (domainSet.has(domain)) return true;
  const parts = domain.split('.');
  for (let i = 1; i < parts.length - 1; i += 1) {
    const suffix = parts.slice(i).join('.');
    if (domainSet.has(suffix)) return true;
  }
  return false;
}

function validateEmailSync(rawEmail, { allowTestDomains = process.env.NODE_ENV === 'test' } = {}) {
  const { validSyntax, normalized, domain } = extractEmailParts(rawEmail);
  if (!validSyntax) {
    return {
      valid: false,
      code: 'INVALID_EMAIL',
      message: 'Please enter a valid email address.',
      normalizedEmail: normalized,
      domain,
    };
  }

  if (!allowTestDomains && matchesDomainOrSubdomain(domain, RESERVED_NON_PROD_DOMAINS)) {
    return {
      valid: false,
      code: 'DISPOSABLE_EMAIL',
      message: 'Test or placeholder email domains are not allowed. Please use your real email address.',
      normalizedEmail: normalized,
      domain,
    };
  }

  if (
    matchesDomainOrSubdomain(domain, DISPOSABLE_EMAIL_DOMAINS) ||
    DISPOSABLE_KEYWORD_PATTERN.test(domain)
  ) {
    return {
      valid: false,
      code: 'DISPOSABLE_EMAIL',
      message: 'Temporary or disposable email addresses (Temp Mail) are not allowed. Please use a real email like Gmail, Outlook, Yahoo, or your official email.',
      normalizedEmail: normalized,
      domain,
    };
  }

  return {
    valid: true,
    code: 'OK',
    message: 'Email looks valid.',
    normalizedEmail: normalized,
    domain,
  };
}

function isDisposableEmailSync(rawEmail) {
  const res = validateEmailSync(rawEmail);
  return !res.valid && res.code === 'DISPOSABLE_EMAIL';
}

async function resolveMxWithTimeout(domain, timeoutMs = 2500) {
  return Promise.race([
    dns.promises.resolveMx(domain),
    new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' })), timeoutMs)),
  ]);
}

async function resolveAddressFallback(domain, timeoutMs = 2000) {
  return Promise.race([
    dns.promises.resolve4(domain),
    new Promise((_, reject) => setTimeout(() => reject(Object.assign(new Error('DNS timeout'), { code: 'ETIMEOUT' })), timeoutMs)),
  ]);
}

async function validateEmailWithDns(rawEmail) {
  const syncRes = validateEmailSync(rawEmail);
  if (!syncRes.valid) return syncRes;

  const { domain, normalizedEmail } = syncRes;

  if (
    matchesDomainOrSubdomain(domain, TRUSTED_REAL_DOMAINS) ||
    domain.endsWith('.ac.in') ||
    domain.endsWith('.edu.in') ||
    domain.endsWith('.edu')
  ) {
    return syncRes;
  }

  const cached = dnsCache.get(domain);
  if (cached && cached.expiresAt > Date.now()) {
    return cached.valid
      ? syncRes
      : { ...cached.result, normalizedEmail };
  }

  let verdict = syncRes;
  try {
    const mxRecords = await resolveMxWithTimeout(domain, 2500);
    const validMx = (mxRecords || []).filter((r) => r?.exchange && r.exchange !== '.');

    if (validMx.length === 0) {
      verdict = {
        valid: false,
        code: 'UNDELIVERABLE_DOMAIN',
        message: 'This email domain cannot receive emails. Please use a real email address.',
        normalizedEmail,
        domain,
      };
    } else {
      const hitsDisposableMx = validMx.some((r) => {
        const ex = String(r.exchange || '').trim().toLowerCase().replace(/\.$/, '');
        return (
          DISPOSABLE_MX_HOSTS.some((h) => ex === h || ex.endsWith(`.${h}`)) ||
          DISPOSABLE_KEYWORD_PATTERN.test(ex)
        );
      });
      if (hitsDisposableMx) {
        verdict = {
          valid: false,
          code: 'DISPOSABLE_EMAIL',
          message: 'Temporary or disposable email services are not permitted. Please sign up with a real email address.',
          normalizedEmail,
          domain,
        };
      }
    }
  } catch (err) {
    const code = String(err?.code || '');
    if (code === 'ENOTFOUND' || code === 'ENODATA' || code === 'ENOTIMP') {
      // RFC 5321 allows A-record fallback if no MX exists
      try {
        const addrs = await resolveAddressFallback(domain, 2000);
        if (!Array.isArray(addrs) || addrs.length === 0) {
          verdict = {
            valid: false,
            code: 'UNDELIVERABLE_DOMAIN',
            message: 'This email domain does not exist. Please enter a real email address.',
            normalizedEmail,
            domain,
          };
        }
      } catch (fallbackErr) {
        const fbCode = String(fallbackErr?.code || '');
        if (fbCode === 'ENOTFOUND' || fbCode === 'ENODATA') {
          verdict = {
            valid: false,
            code: 'UNDELIVERABLE_DOMAIN',
            message: 'This email domain does not exist. Please enter a real email address.',
            normalizedEmail,
            domain,
          };
        }
      }
    }
    // On ETIMEOUT / EAI_AGAIN / offline environments, allow syncRes to pass cleanly
  }

  if (dnsCache.size >= DNS_CACHE_MAX) {
    const firstKey = dnsCache.keys().next().value;
    if (firstKey) dnsCache.delete(firstKey);
  }
  dnsCache.set(domain, {
    valid: verdict.valid,
    result: verdict,
    expiresAt: Date.now() + DNS_CACHE_TTL_MS,
  });

  return verdict;
}

module.exports = {
  DISPOSABLE_EMAIL_DOMAINS,
  validateEmailSync,
  isDisposableEmailSync,
  validateEmailWithDns,
};
