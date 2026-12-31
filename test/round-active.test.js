import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { cleanCompanyDisplayName } from '../src/clean-name.js';
import { assessActivity } from '../src/activity.js';
import { planRounds, nextRoundIndex } from '../src/rounds.js';
import { DurableQueue, isDatabaseError } from '../src/db-queue.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

describe('name cleaning', () => {
  it('cleans the required examples', () => {
    assert.equal(cleanCompanyDisplayName('&quot;Shree-Sai Traders&quot;').name, 'Shree Sai Traders');
    assert.equal(cleanCompanyDisplayName('A.B.C. Pvt. Ltd.').name, 'ABC Pvt Ltd');
    assert.equal(cleanCompanyDisplayName('Patel &amp; Sons').name, 'Patel and Sons');
    assert.equal(cleanCompanyDisplayName('Patel &amp Sons').name, 'Patel and Sons');
  });

  it('rejects page text and number-only names', () => {
    assert.equal(cleanCompanyDisplayName('View More').rejected, true);
    assert.equal(cleanCompanyDisplayName('Contact Us').rejected, true);
    assert.equal(cleanCompanyDisplayName('Top 10 Companies in Pune').rejected, true);
    assert.equal(cleanCompanyDisplayName('12345').rejected, true);
  });
});

describe('active company rules', () => {
  it('marks a firm Active only with city, contact and an operating sign', () => {
    const r = assessActivity({
      name: 'Sai Properties', address: 'MG Road, Thane', city: 'Thane',
      phone: '9876500101', open_status: 'Open'
    }, 'Thane');
    assert.equal(r.lead_status, 'Active');
  });

  it('sends missing proof to Needs review', () => {
    const r = assessActivity({ name: 'Sai Properties', company_status: 'Active' }, 'Thane');
    assert.equal(r.lead_status, 'Needs review');
  });

  it('rejects a permanently closed firm', () => {
    const r = assessActivity({ name: 'Old Realty', open_status: 'Permanently closed', city: 'Thane', phone: '9876500101' }, 'Thane');
    assert.equal(r.lead_status, 'Rejected');
  });
});

describe('rounds and resume helpers', () => {
  it('covers about 4 cities per round and then the next round', () => {
    const rounds = planRounds(['A', 'B', 'C', 'D', 'E', 'F'], 4);
    assert.equal(rounds.length, 2);
    assert.deepEqual(rounds[0], ['A', 'B', 'C', 'D']);
    assert.equal(nextRoundIndex(1, rounds.length), 2);
    assert.equal(nextRoundIndex(2, rounds.length), null);
  });

  it('treats a database timeout as a database error, not a source pause', () => {
    assert.equal(isDatabaseError(new Error("Socket 'secureConnect' timed out after 30467ms")), true);
    assert.equal(isDatabaseError(new Error('captcha or block page')), false);
  });

  it('keeps queued writes on disk across a simulated restart', () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'q-')), 'db-queue.jsonl');
    const q = new DurableQueue(file);
    q.append({ kind: 'lead', record: { company_name: 'Sai Properties' } });
    const again = new DurableQueue(file);
    assert.equal(again.readAll().length, 1);
    assert.equal(isDatabaseError(new Error("Socket 'secureConnect' timed out")), true);
  });
});
