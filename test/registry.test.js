import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Registry, closeRegistry } from '../src/db.js';
import { cleanCompanyName, normalizePhone, mainDomain } from '../src/normalize.js';
import { startTestMongo, stopTestMongo } from './setup-mongo.js';

describe('normalize', () => {
  it('treats ABC Pvt Ltd and A.B.C. Private Limited as the same cleaned name', () => {
    assert.equal(cleanCompanyName('ABC Pvt Ltd'), cleanCompanyName('A.B.C. Private Limited'));
  });

  it('normalizes Indian phones to +91', () => {
    assert.equal(normalizePhone('09876543210'), '+919876543210');
    assert.equal(normalizePhone('+91 98765 43210'), '+919876543210');
  });

  it('keeps the main domain and ignores shared directories', () => {
    assert.equal(mainDomain('https://www.acme-realty.in/about'), 'acme-realty.in');
    assert.equal(mainDomain('https://www.justdial.com/Delhi/Acme'), '');
  });
});

describe('shared Mongo registry', () => {
  let registry;

  before(async () => {
    const uri = await startTestMongo();
    registry = new Registry({ uri, dbName: `reg_${Date.now()}` });
    await registry.connect();
  });

  after(async () => {
    await registry.close();
    await closeRegistry();
    await stopTestMongo();
  });

  it('creates one lead for ABC Pvt Ltd and A.B.C. Private Limited in Thane', async () => {
    const a = await registry.saveLead({
      company_name: 'ABC Pvt Ltd', city: 'Thane', source: 'Justdial', phone: '9876500001'
    });
    const b = await registry.saveLead({
      company_name: 'A.B.C. Private Limited', city: 'Thane', source: 'Sulekha'
    });
    assert.equal(a.created, true);
    assert.equal(b.duplicate, true);
    assert.equal(await registry.countLeads(), 1);
    const lead = (await registry.listLeads())[0];
    assert.ok((lead.also_found_in || []).includes('Sulekha') || (lead.sources || []).includes('Sulekha'));
  });

  it('keeps the same name in different cities as two leads', async () => {
    const before = await registry.countLeads();
    await registry.saveLead({
      company_name: 'Sunrise Realty', city: 'Thane', source: 'A',
      phone: '9876500002', website: 'https://sunrise-thane.example'
    });
    await registry.saveLead({
      company_name: 'Sunrise Realty', city: 'Pune', source: 'B',
      phone: '9876500003', website: 'https://sunrise-pune.example'
    });
    assert.equal(await registry.countLeads(), before + 2);
  });

  it('does not create a duplicate when the same search is saved again', async () => {
    const before = await registry.countLeads();
    const again = await registry.saveLead({
      company_name: 'ABC Private Limited', city: 'Thane', source: 'IndiaMART'
    });
    assert.equal(again.duplicate, true);
    assert.equal(await registry.countLeads(), before);
  });

  it('fills a missing phone without overwriting old data', async () => {
    const first = await registry.saveLead({
      company_name: 'Fill Phone Realty', city: 'Thane', source: 'A',
      website: 'https://fillphone.example', address: 'Old Address'
    });
    assert.equal(first.created, true);
    const second = await registry.saveLead({
      company_name: 'Fill Phone Realty Pvt Ltd', city: 'Thane', source: 'B',
      phone: '9876500099', website: 'https://other.example', address: 'New Address'
    });
    assert.equal(second.duplicate, true);
    const lead = (await registry.listLeads()).find((c) => /Fill Phone/i.test(c.company_name));
    assert.equal(lead.phone, '+919876500099');
    assert.equal(lead.website, 'https://fillphone.example');
    assert.equal(lead.address, 'Old Address');
  });

  it('creates only one lead when two sources save the same company together', async () => {
    const uri = process.env.MONGODB_URI;
    const dbName = `race_${Date.now()}`;
    const a = new Registry({ uri, dbName });
    const b = new Registry({ uri, dbName });
    await a.connect();
    await b.connect();
    const [ra, rb] = await Promise.all([
      a.saveLead({ company_name: 'Race Realty Pvt Ltd', city: 'Thane', source: 'Justdial', phone: '9811100001' }),
      b.saveLead({ company_name: 'Race Realty Private Limited', city: 'Thane', source: 'Sulekha', phone: '9811100001' })
    ]);
    const created = [ra, rb].filter((r) => r.created).length;
    assert.equal(created, 1);
    assert.equal(await a.countLeads(), 1);
    await a.close();
    await b.close();
  });
});
