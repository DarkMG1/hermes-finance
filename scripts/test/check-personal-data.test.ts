import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findMessagePersonalData, findPersonalData, parseAllowlist, parseDenylist, splitCamel } from '../check-personal-data.ts';

const terms = ['Zorblax Bank', 'Quentin Example', 'cafe'];
const AT = '@';
const f = (path: string, content: string) => [{ path, content }];

test('term hit reports kind, line and index without matched text', () => {
  const res = findPersonalData(f('a.ts', 'ok\nsent to Quentin Example today'), terms);
  assert.deepEqual(res, [{ path: 'a.ts', line: 2, kind: 'term', termIndex: 1 }]);
  assert.ok(!JSON.stringify(res).includes('Quentin'));
});

test('terms match case-insensitively', () => {
  const res = findPersonalData(f('a.ts', 'ZORBLAX BANK'), terms);
  assert.equal(res[0]?.termIndex, 0);
});

test('term boundary: cafeteria no, Cafe! yes', () => {
  assert.deepEqual(findPersonalData(f('a.ts', 'the cafeteria'), terms), []);
  assert.equal(findPersonalData(f('a.ts', 'Cafe!'), terms).length, 1);
});

test('allowed emails pass, others flagged with line', () => {
  const ok = 'a@users.noreply.github.com b@example.com c@example.org d@host.test';
  assert.deepEqual(findPersonalData(f('a.ts', ok), []), []);
  const res = findPersonalData(f('a.ts', `x\nmail someone${AT}corp.io`), []);
  assert.deepEqual(res, [{ path: 'a.ts', line: 2, kind: 'email' }]);
});

test('docs/ path is flagged at line 0', () => {
  assert.deepEqual(findPersonalData(f('docs/plan.md', 'hi'), []), [
    { path: 'docs/plan.md', line: 0, kind: 'docs' },
  ]);
});

test('statements, exports, backups and databases are flagged by name, binary or not', () => {
  for (const path of ['a.csv', 'x/Statement.PDF', 'b.db.age', 'hermes.db', 'c.sqlite3']) {
    assert.deepEqual(findPersonalData(f(path, ''), []), [{ path, line: 0, kind: 'file' }], path);
  }
  assert.deepEqual(findPersonalData(f('icon.png', ''), []), []);
});

test('root and nested package lockfiles are scanned', () => {
  for (const path of ['package-lock.json', 'server/package-lock.json']) {
    assert.deepEqual(findPersonalData(f(path, `Zorblax Bank x${AT}y.io`), terms), [
      { path, line: 1, kind: 'term', termIndex: 0 }, { path, line: 1, kind: 'email' },
    ]);
  }
});

test('clean input returns []', () => {
  assert.deepEqual(findPersonalData(f('a.ts', 'const x = 1;'), terms), []);
});

test('long lines are scanned in linear time', () => {
  const start = Date.now();
  findPersonalData(f('a.ts', 'a'.repeat(200_000)), terms);
  const res = findPersonalData(f('a.ts', `${'a'.repeat(200_000)}${AT}b.io`), terms);
  assert.ok(Date.now() - start < 1000);
  assert.equal(res.length, 1);
});

test('parseDenylist drops comments and blanks; empty list is detectable', () => {
  assert.deepEqual(parseDenylist('# c\n\n  Zorblax Bank \n'), ['Zorblax Bank']);
  assert.deepEqual(parseDenylist('# only\n\n'), []);
});

test('commit message is checked for terms and emails, reported by line without the term', () => {
  const msg = `fix: thing\n\nfor Quentin Example\nping q${AT}corp.io\n`;
  const res = findMessagePersonalData(msg, terms);
  assert.deepEqual(res, [
    { path: 'commit message', line: 3, kind: 'term', termIndex: 1 },
    { path: 'commit message', line: 4, kind: 'email' },
  ]);
  assert.deepEqual(findMessagePersonalData('feat: synthetic only', terms), []);
});

test('allowlisted exact line is dropped, same term on another line is not', () => {
  const allow = parseAllowlist('# owner ok\n\na.ts\tsee Zorblax Bank docs\n');
  const res = findPersonalData(f('a.ts', 'see Zorblax Bank docs\nZorblax Bank again'), terms, allow);
  assert.deepEqual(res, [{ path: 'a.ts', line: 2, kind: 'term', termIndex: 0 }]);
  assert.equal(findPersonalData(f('b.ts', 'see Zorblax Bank docs'), terms, allow).length, 1);
  assert.deepEqual(findMessagePersonalData('see Zorblax Bank docs', terms, parseAllowlist('commit message\tsee Zorblax Bank docs')), []);
});

test('CRLF line matches its allow entry', () => {
  const allow = parseAllowlist('a.ts\tsee Zorblax Bank\r\n');
  assert.deepEqual(findPersonalData(f('a.ts', 'see Zorblax Bank\r\nx\r\n'), terms, allow), []);
});

test('trailing space must match exactly', () => {
  const allow = parseAllowlist('a.ts\tsee Zorblax Bank\n');
  assert.equal(findPersonalData(f('a.ts', 'see Zorblax Bank '), terms, allow).length, 1);
});

test('terms inside camelCase identifiers match once; plain substrings still do not', () => {
  assert.deepEqual(findPersonalData(f('a.ts', 'const zorblaxRate = 1;'), ['Zorblax']), [{ path: 'a.ts', line: 1, kind: 'term', termIndex: 0 }]);
  assert.deepEqual(findPersonalData(f('a.ts', 'const quentinExample = Quentin Example;'), terms), [{ path: 'a.ts', line: 1, kind: 'term', termIndex: 1 }]);
  assert.deepEqual(findPersonalData(f('a.ts', 'the cafeteria'), terms), []);
});

test('splitCamel splits lower-to-upper and capital runs before a capitalized word', () => {
  assert.equal(splitCamel('fixZORBLAXBank2x'), 'fix ZORBLAX Bank2x');
});
