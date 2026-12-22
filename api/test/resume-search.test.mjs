// The Talent Pool search box: resume text, words / phrase / -word / OR, best match first.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseKeywords, keywordSql, resumeSnippet } from '../src/search/keyword.js';

test('words, phrases, exclusions and OR are read', () => {
  assert.deepEqual(parseKeywords('staff nurse ICU'), { groups: [['staff'], ['nurse'], ['ICU']], exclude: [] });
  assert.deepEqual(parseKeywords('"staff nurse" -fresher'), { groups: [['staff nurse']], exclude: ['fresher'] });
  assert.deepEqual(parseKeywords('react OR angular, pune'), { groups: [['react', 'angular'], ['pune']], exclude: [] });
  assert.deepEqual(parseKeywords('  '), { groups: [], exclude: [] });
});

test('every value is a parameter, and only staff search the resume text', () => {
  const params = [];
  const kw = keywordSql(parseKeywords("nurse '; drop table x -HR"), params, { deep: true });
  assert.ok(params.length >= 4);
  assert.ok(!kw.where.join(' ').includes('drop'));
  assert.ok(kw.where[0].includes('resume_text'));
  assert.ok(!keywordSql(parseKeywords('nurse'), [], { deep: false }).where[0].includes('resume_text'));
});

test('the snippet shows the resume line for a word the row does not show', () => {
  const row = { name: 'A', title: 'Staff Nurse', resume_text: 'Worked two years in the ICU ward of a hospital.', skills: [] };
  assert.match(resumeSnippet(row, parseKeywords('nurse ICU')), /ICU ward/);
  assert.equal(resumeSnippet(row, parseKeywords('nurse')), '');
});
