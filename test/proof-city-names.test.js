import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseProfileHtml } from '../src/profile.js';
import { canonicalCity } from '../src/locality.js';
import { cleanCompanyDisplayName } from '../src/clean-name.js';
import { classifyLead } from '../src/classify.js';
import { assessActivity } from '../src/activity.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';
import { getRegistry, closeRegistry } from '../src/db.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const read = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');

describe('profile proof from real pages', () => {
  it('reads phone, address and own website from an ExportersIndia profile', () => {
    const p = parseProfileHtml(read('exportersindia-parhar-profile.html'), 'https://www.exportersindia.com/parhar-estate/');
    assert.match(p.address, /Kalyan West/i);
    assert.match(p.address, /Thane/i);
    assert.equal(p.phone, '+919322633301');
    assert.match(p.website, /parharestate\.com/i);
    assert.equal(p.proof_url, 'https://www.exportersindia.com/parhar-estate/');
  });

  it('does not treat the shared RealEstateIndia phone as the company phone', () => {
    const p = parseProfileHtml(read('realestateindia-shah-profile.html'), 'https://www.realestateindia.com/profile/shah-realtors-in-bhiwandi-thane-1440302/');
    assert.equal(p.phone, '');
    assert.match(p.address, /Bhiwandi/i);
    assert.match(p.website, /shahrealtors\.in/i);
  });

  it('keeps a NoBroker project URL from counting as the developer website', () => {
    const r = assessActivity({
      name: 'Rustomjee Group',
      address: 'Thane West',
      city: 'Thane',
      website: 'https://www.nobroker.in/rustomjee-uptown-urbania-la-familia-thane-west_mumbai-prjt-1',
      open_status: 'Open',
      in_selected_city: true
    }, 'Thane');
    assert.equal(r.lead_status, 'Needs review');
  });
});

describe('canonical city', () => {
  it('maps Thane localities to Thane and keeps the locality', () => {
    const r = canonicalCity('Kalyan West, Thane, Maharashtra', 'Thane');
    assert.equal(r.city, 'Thane');
    assert.equal(r.inSelectedCity, true);
    assert.match(r.locality, /Kalyan/i);
  });

  it('maps Wakad, Pune to Pune', () => {
    const r = canonicalCity('Wakad, Pune', 'Pune');
    assert.equal(r.city, 'Pune');
    assert.equal(r.inSelectedCity, true);
  });

  it('maps Malad West to Mumbai, not the searched city Thane', () => {
    const r = canonicalCity('malad-west-mumbai', 'Thane');
    assert.equal(r.city, 'Mumbai');
    assert.equal(r.inSelectedCity, false);
  });

  it('does not treat unknown as a city', () => {
    const r = canonicalCity('unknown', 'Thane');
    assert.equal(r.unknown, true);
    const a = assessActivity({ name: 'Sai Properties', phone: '9876500101', open_status: 'Open', city_unknown: true }, 'Thane');
    assert.equal(a.lead_status, 'Needs review');
  });
});

describe('name quality', () => {
  it('rejects single personal names and site branding', () => {
    assert.equal(classifyLead(cleanCompanyDisplayName('Kunal').name).decision, 'person');
    assert.equal(classifyLead(cleanCompanyDisplayName('Ajay').name).decision, 'person');
    assert.equal(cleanCompanyDisplayName('Sulekhacom').rejected, true);
  });

  it('drops a bracketed role from the company name', () => {
    const cleaned = cleanCompanyDisplayName('Sirisampada Constructions (Governing Council Member)');
    assert.equal(cleaned.name, 'Sirisampada Constructions');
  });
});

describe('review dedupe', () => {
  before(async () => {
    await startTestMongo();
    process.env.MONGODB_DB = `review_${Date.now()}`;
  });
  after(async () => {
    await closeRegistry();
    await stopTestMongo();
  });

  it('stores one review row per cleaned name and city', async () => {
    const db = await getRegistry();
    await db.saveReview({ name: 'Next Foot Step LLP', city: 'Thane', source: 'MagicBricks', reason: 'missing proof' });
    await db.saveReview({ name: 'Next Foot Step LLP', city: 'Thane', source: 'MagicBricks', phone: '9876500101', reason: 'missing proof' });
    const rows = (await db.listReview(50)).filter((r) => r.name === 'Next Foot Step LLP');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].phone, '9876500101');
  });
});
