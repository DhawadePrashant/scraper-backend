import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { classifyLead } from '../src/classify.js';
import { cleanName, decodeHtmlEntities } from '../src/filter.js';

describe('classifyLead', () => {
  it('marks Dr. Komal Adhav as a person', () => {
    const r = classifyLead(cleanName('Dr. Komal Adhav'));
    assert.equal(r.decision, 'person');
  });

  it('marks "Tejbeer singh" as a person', () => {
    const r = classifyLead(cleanName('"Tejbeer singh"'));
    assert.equal(r.decision, 'person');
  });

  it('marks 4-Star Associates as a company', () => {
    const r = classifyLead(cleanName('4-Star Associates'));
    assert.equal(r.decision, 'company');
  });

  it('marks ABC Realty Pvt Ltd as a company', () => {
    const r = classifyLead(cleanName('ABC Realty Pvt Ltd'));
    assert.equal(r.decision, 'company');
  });

  it('marks Sai Properties as a company', () => {
    const r = classifyLead(cleanName('Sai Properties'));
    assert.equal(r.decision, 'company');
  });

  it('rejects Real Estate alone', () => {
    const r = classifyLead(cleanName('Real Estate'));
    assert.equal(r.decision, 'reject');
  });

  it('treats a source-marked individual as a person', () => {
    const r = classifyLead('Komal Adhav', { source_entity: 'individual agent' });
    assert.equal(r.decision, 'person');
  });
});

describe('HTML entities in names', () => {
  it('decodes &quot; and strips wrapping quotes', () => {
    assert.equal(decodeHtmlEntities('&quot;Tejbeer singh&quot;'), '"Tejbeer singh"');
    assert.equal(cleanName('&quot;Tejbeer singh&quot;'), 'Tejbeer singh');
    assert.equal(classifyLead(cleanName('&quot;Tejbeer singh&quot;')).decision, 'person');
  });
});
