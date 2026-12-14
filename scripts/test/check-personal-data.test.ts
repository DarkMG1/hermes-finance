import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeText, fileText, findMessagePersonalData, findPersonalData, parseAllowlist, parseDenylist, spaced, splitCamel } from '../check-personal-data.ts';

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

test('terms joined by _ - . / or several spaces match', () => {
  for (const t of ['ZORBLAX_BANK', 'see /zorblax-bank/', 'Zorblax   Bank', 'zorblax.bank']) {
    assert.deepEqual(findPersonalData(f('a.ts', t), terms), [{ path: 'a.ts', line: 1, kind: 'term', termIndex: 0 }], t);
  }
  assert.equal(spaced('fix/zorblaxBank_x'), 'fix zorblax Bank x');
});

test('a term wrapped across two message lines is reported once, at the second line', () => {
  assert.deepEqual(findMessagePersonalData('paid Zorblax\nBank today', terms), [{ path: 'commit message', line: 2, kind: 'term', termIndex: 0 }]);
  assert.deepEqual(findMessagePersonalData('Zorblax Bank\nBank', terms), [{ path: 'commit message', line: 1, kind: 'term', termIndex: 0 }]);
});

test('version pins are not email addresses; real ones still are', () => {
  for (const t of ['node@24.18.0', 'actions/checkout@v7.0.1 # v7.0.1', 'pkg@1.2.3-beta.1']) assert.deepEqual(findPersonalData(f('a.ts', t), []), [], t);
  assert.equal(findPersonalData(f('a.ts', `x${AT}corp.io`), []).length, 1);
  assert.equal(findPersonalData(f('a.ts', `x${AT}mail.corp2.io`), []).length, 1);
});

test('Retina image names and SSH clone URLs are not email addresses', () => {
  for (const t of [`"filename" : "icon${AT}2x.png"`, `x${AT}3x.jpg`, `git clone git${AT}github.com:o/r.git`]) assert.deepEqual(findPersonalData(f('a.ts', t), []), [], t);
  assert.equal(findPersonalData(f('a.ts', `bob${AT}corp.io`), []).length, 1);
});

test('GitHub\'s noreply address is allowed', () => {
  assert.deepEqual(findPersonalData(f('a.ts', `noreply${AT}github.com`), []), []);
  assert.equal(findPersonalData(f('a.ts', `someone${AT}github.com`), []).length, 1);
});

test('a lowercase that changes length does not shift the term boundary', () => {
  assert.equal(findPersonalData(f('a.ts', '\u0130 cafe'), terms).length, 1);
});

test('decodeText reads UTF-16 with a BOM; other NUL files give no text', () => {
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('Zorblax Bank\n', 'utf16le')]);
  assert.equal(decodeText(le), 'Zorblax Bank\n');
  const be = Buffer.from(le.subarray(2)).swap16();
  assert.equal(decodeText(Buffer.concat([Buffer.from([0xfe, 0xff]), be])), 'Zorblax Bank\n');
  assert.equal(decodeText(Buffer.from([0x41, 0, 0x42])), '');
  assert.equal(decodeText(Buffer.from('plain')), 'plain');
});

test('a three-word term wrapped over three lines is found once; the path is the caller\'s', () => {
  const t3 = ['Synthetic Wren Moss'];
  assert.deepEqual(findMessagePersonalData('a Synthetic\nWren\nMoss b', t3, undefined, 'gh stdin'), [{ path: 'gh stdin', line: 3, kind: 'term', termIndex: 0 }]);
  assert.deepEqual(findMessagePersonalData('Synthetic Wren\nMoss', t3), [{ path: 'commit message', line: 2, kind: 'term', termIndex: 0 }]);
});

test('a wrapped term whose lines are all allowlisted is not reported', () => {
  const allow = parseAllowlist('commit message\tpaid Zorblax\ncommit message\tBank today\n');
  assert.deepEqual(findMessagePersonalData('paid Zorblax\nBank today', terms, allow), []);
  assert.equal(findMessagePersonalData('paid Zorblax\nBank today', terms).length, 1);
});

test('a term written with a hyphen matches its spaced forms', () => {
  assert.equal(findPersonalData(f('a.ts', 'see zorblax bank'), ['Zorblax-Bank']).length, 1);
});

test('a one-word CamelCase term matches glued camelCase text (code, messages)', () => {
  for (const s of ['const zorblaxbankRate = 1', 'ZORBLAXBANKRate', 'ZorblaxBank']) assert.equal(findPersonalData(f('a.ts', s), ['ZorblaxBank']).length, 1, s);
  assert.equal(findMessagePersonalData('fix zorblaxbankRate', ['ZorblaxBank']).length, 1);
  assert.deepEqual(findPersonalData(f('a.ts', 'zorblaxbanker'), ['ZorblaxBank']), []);
});

test('a wrapped occurrence next to an allowlisted line that holds the term is still found; the allowlisted one alone is not', () => {
  const allow = parseAllowlist('commit message\tpaid Zorblax Bank and Zorblax\ncommit message\tpaid Zorblax Bank\n');
  assert.deepEqual(findMessagePersonalData('paid Zorblax Bank and Zorblax\nBank today', terms, allow), [{ path: 'commit message', line: 2, kind: 'term', termIndex: 0 }]);
  assert.deepEqual(findMessagePersonalData('paid Zorblax Bank\nBank today', terms, allow), []);
});

test('a wrapped term is found whatever its case or a trailing punctuation mark', () => {
  assert.equal(findMessagePersonalData('paid synthetic\nquill today', ['Synthetic Quill']).length, 1);
  assert.equal(findMessagePersonalData('to synthquill\nwren', ['SynthQuill Wren']).length, 1);
  assert.deepEqual(findMessagePersonalData('from Zorblax\nInc. today', ['Zorblax Inc.']), [{ path: 'commit message', line: 2, kind: 'term', termIndex: 0 }]);
});

test('a term wrapped across two lines of a file is found at its last line', () => {
  assert.deepEqual(findPersonalData(f('README.md', 'we bank at\nZorblax\nBank since\n'), terms), [{ path: 'README.md', line: 3, kind: 'term', termIndex: 0 }]);
  assert.deepEqual(findPersonalData(f('README.md', 'Zorblax\nmoss\nBank\n'), terms), []);
});

test('BOM-less UTF-16 decodes when its NULs sit at alternating offsets; other NUL files stay binary', () => {
  assert.equal(decodeText(Buffer.from('Zorblax Bank', 'utf16le')), 'Zorblax Bank');
  assert.equal(decodeText(Buffer.from('Zorblax Bank', 'utf16le').swap16()), 'Zorblax Bank');
  assert.equal(decodeText(Buffer.from([0, 0, 1, 2])), '');
});

test('a term ending in punctuation is found over a CRLF wrap or an indented next line', () => {
  for (const s of ['Zorblax\r\nInc. today', 'Zorblax\n  Inc. today']) assert.equal(findPersonalData(f('a.md', s), ['Zorblax Inc.']).length, 1, JSON.stringify(s));
});

test('a term wrapped inside a comment or quote block is found past the next line\'s marker', () => {
  for (const s of ['# paid Zorblax\n# Bank today', ' * paid Zorblax\n * Bank today', '> paid Zorblax\n> Bank today', '| paid Zorblax\n| Bank today', '// paid Zorblax\n// Bank today']) {
    assert.deepEqual(findPersonalData(f('a.md', s), terms), [{ path: 'a.md', line: 2, kind: 'term', termIndex: 0 }], s);
  }
});

test('BOM-less UTF-16 with a few off-parity NULs (U+3000, an emoji) still decodes', () => {
  for (const s of ['Zorblax Bank　ok', 'Zorblax Bank \u{1F600} ok']) {
    assert.equal(decodeText(Buffer.from(s, 'utf16le')), s);
    assert.equal(decodeText(Buffer.from(s, 'utf16le').swap16()), s);
  }
  assert.equal(decodeText(Buffer.from([0x41, 0, 0x42])), '');
  // 8-bit text with a stray NUL can read as UTF-16 too, so as lines it is scanned both ways
  for (const s of ['ok\0\nZorblax Bank\n', 'ok\0\nZorblax Bank\n\n', 'row\x1fA\0Zorblax\0Bank']) {
    assert.equal(findPersonalData(fileText(Buffer.from(s), true).map((e) => ({ path: 'a.txt', ...e })), terms).length, 1, JSON.stringify(s));
  }
});

const hits = (buf: Buffer, t = terms) => findPersonalData(fileText(buf).map((e) => ({ path: 'a.txt', ...e })), t).length;

test('V02: BOM-less UTF-16 that is mostly Cyrillic or CJK, or short with an emoji, is decoded', () => {
  for (const s of ['Оплата через Zorblax Bank сегодня', '支付给银行今天 Zorblax Bank 银行今天支付', 'Zorblax Bank \u{1F600}']) {
    assert.equal(hits(Buffer.from(s, 'utf16le')), 1, s);
    assert.equal(hits(Buffer.from(s, 'utf16le').swap16()), 1, s);
  }
  assert.equal(decodeText(Buffer.from('Moss Bank \u{1F600}', 'utf16le')), 'Moss Bank \u{1F600}');
  assert.equal(decodeText(Buffer.from('Moss Bank \u{1F600}', 'utf16le').swap16()), 'Moss Bank \u{1F600}');
  // W02: CJK code units read as printable ASCII bytes
  const cjk = Buffer.from('你好你好你好你好 Zorblax\nBank', 'utf16le');
  for (const b of [cjk, Buffer.from(cjk).swap16()]) {
    assert.equal(decodeText(b), '你好你好你好你好 Zorblax\nBank');
    assert.equal(hits(b), 1);
  }
});

test('V03: a binary that decodes as UTF-16 still has its ASCII and UTF-16 runs scanned; real UTF-16 text is reported once', () => {
  const table = Buffer.alloc(600);
  for (let i = 0; i < 300; i++) table.writeUInt16LE((i % 200) + 1, i * 2);
  assert.equal(hits(Buffer.concat([table, Buffer.from('paid Zorblax Bank today!'), table])), 1);
  assert.equal(hits(Buffer.concat([Buffer.from('prefix '.repeat(6), 'utf16le'), Buffer.from('Zorblax Bank')])), 1);
  // a UTF-16 string inside a binary, right after 8-bit text
  assert.equal(hits(Buffer.concat([Buffer.from([0, 0, 1, 2, 0, 0, 0]), Buffer.from('xyz'), Buffer.from('Zorblax Bank', 'utf16le'), Buffer.from([0, 0, 9])])), 1);
  assert.equal(hits(Buffer.from('paid Zorblax Bank today', 'utf16le')), 1);
  assert.deepEqual(fileText(Buffer.from('plain')), [{ content: 'plain' }]);
});

test('V04: a term whose second word starts with a comment marker is found over a wrap', () => {
  assert.deepEqual(findPersonalData(f('a.md', 'paid CHECK\n#1234 ok'), ['CHECK #1234']), [{ path: 'a.md', line: 2, kind: 'term', termIndex: 0 }]);
  assert.equal(findPersonalData(f('a.md', 'paid CHECK #1234 ok'), ['CHECK #1234']).length, 1);
});

test('W2: real UTF-16 text reports a term once; a UTF-16 run one character longer than the text is still found', () => {
  for (const s of ['paid Zorblax Bank today', `mail x${AT}corp.io now`, 'Оплата через Zorblax Bank сегодня']) {
    assert.equal(hits(Buffer.from(s, 'utf16le')), 1, s);
    assert.equal(hits(Buffer.from(s, 'utf16le').swap16()), 1, s);
  }
  const text = Buffer.from('this page only says orblax Bank and then goes on for a while longer ', 'utf16le');
  assert.equal(hits(Buffer.concat([text, Buffer.from([1]), Buffer.from('Zorblax Bank', 'utf16le'), Buffer.from([1])])), 1);
  // two entries for one path (a NUL file scanned in both forms) report a line once
  assert.equal(findPersonalData([...f('a.dat', 'Zorblax Bank'), ...f('a.dat', 'Zorblax Bank')], terms).length, 1);
});

const timed = <T>(run: () => T) => { const t0 = performance.now(); return [run(), performance.now() - t0] as const; };

// a size against a tenth of it: linear growth is about 10x, quadratic about 100x (a fixed limit fails under a loaded machine)
const rows = (n: number) => Array.from({ length: n }, (_, i) => `row ${i} Zorblax Bank`).join('\n');
const linear = (run: (n: number) => number, n: number) => {
  const [small, big] = [n / 10, n].map((size) => timed(() => assert.equal(run(size), size))[1]);
  assert.ok(big! < 30 * small!, `${n}: ${big} ms, ${n / 10}: ${small} ms`);
};

test('R1: 230k lines that each hold the term are scanned in linear time', () => {
  linear((n) => findPersonalData(f('a.txt', rows(n)), terms).length, 230_000);
});

test('R2: 65k distinct BOM-less UTF-16 lines that each hold the term are scanned in linear time, each reported once', () => {
  linear((n) => hits(Buffer.from(rows(n), 'utf16le')), 65_000);
});

test('R3: an allowlisted BOM-less UTF-16 line also clears its own runs', () => {
  const scan = (allow?: Set<string>) => findPersonalData(fileText(Buffer.from('café Zorblax Bank', 'utf16le')).map((e) => ({ path: 'u.txt', ...e })), terms, allow);
  assert.deepEqual(scan(new Set(['u.txt\tcafé Zorblax Bank'])), []);
  assert.equal(scan().length, 1);
});

test('a one-letter top-level domain is no address (binary noise); two letters still are', () => {
  for (const t of [`&d${AT}Y.h`, `a${AT}b.c`, `quill${AT}example.com`]) assert.deepEqual(findPersonalData(f('a.ts', t), []), [], t);
  for (const t of ['node@24.18.0', 'actions/checkout@v7.0.1']) assert.deepEqual(findPersonalData(f('a.ts', t), []), [], t);
  for (const t of [`someone${AT}corp.io`, `bob${AT}corp.com.I think`, `a.b${AT}mail.example.co.uk`, `x${AT}y.museum`]) assert.equal(findPersonalData(f('a.ts', t), []).length, 1, t);
  // W03: a version pin with a word part; W04: the ending is 2+ letters
  for (const t of ['eslint@9.rc.1', 'o/a@v1.fix.2', 'npm:rolldown-vite@7.next.0', 'pkg@1.2.3-alpha.beta.1', `x${AT}b.c1`, `x${AT}b.c-`]) assert.deepEqual(findPersonalData(f('a.ts', t), []), [], t);
  for (const t of [`see bob${AT}corp.io.It`, `u${AT}xn--p1ai.xn--p1ai`]) assert.equal(findPersonalData(f('a.ts', t), []).length, 1, t);
  // W17 (owner): an address glued to .digits is a known miss, so version pins stay clean
  assert.deepEqual(findPersonalData(f('a.ts', `bob${AT}corp.com.2026`), []), []);
});

const scanBuf = (buf: Buffer, t: string[] = [], allow?: Set<string>) => findPersonalData(fileText(buf).map((e) => ({ path: 'f', ...e })), t, allow);

test('W05: a UTF-16 line read one byte off is not a second string', () => {
  for (const s of [`noreply${AT}github.com\n`, `a${AT}example.com`, `x\nnoreply${AT}github.com\n`]) {
    assert.deepEqual(scanBuf(Buffer.from(s, 'utf16le')), [], s);
    assert.deepEqual(scanBuf(Buffer.from(s, 'utf16le').swap16()), [], s);
  }
});

test('W06: an allowlisted UTF-16 line does not clear an 8-bit run that differs from it by one character', () => {
  const buf = Buffer.concat([Buffer.from(`a${AT}corp.co\n`, 'utf16le'), Buffer.from(`\x01a${AT}corp.ca\x01\x01`, 'latin1')]);
  assert.equal(decodeText(buf).split('\n')[0], `a${AT}corp.co`);
  assert.deepEqual(scanBuf(buf, [], new Set([`f\ta${AT}corp.co`])).map((x) => x.kind), ['email']);
});

test('W07: a binary that starts with a UTF-16 BOM still has its runs scanned; real BOM text is reported once', () => {
  for (const bom of [[0xff, 0xfe], [0xfe, 0xff]]) {
    assert.equal(hits(Buffer.concat([Buffer.from([...bom, 1, 2, 0, 0, 3]), Buffer.from('\0\x01paid Zorblax Bank today\0\x02\0\0')])), 1);
  }
  const le = Buffer.from('paid Zorblax Bank today\nok', 'utf16le');
  assert.equal(hits(Buffer.concat([Buffer.from([0xff, 0xfe]), le])), 1);
  assert.equal(hits(Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(le).swap16()])), 1);
});

test('W08: a wrapped term keeps a marker that is part of its word and drops the comment marker on the line before', () => {
  assert.deepEqual(findPersonalData(f('a.md', '# Paid\n# CHECK\n#1234'), ['Paid CHECK #1234']), [{ path: 'a.md', line: 3, kind: 'term', termIndex: 0 }]);
});

test('W18 (owner): a binary\'s runs are printable UTF-8, so a name with an accent is found; runs are still never joined', () => {
  assert.equal(scanBuf(Buffer.from('row\0paid José Example today\0end'), ['José Example']).length, 1);
  assert.equal(scanBuf(Buffer.from('\x01\0José Example\x9f\0'), ['José Example']).length, 1);
  assert.deepEqual(scanBuf(Buffer.from('xx\0 paid Zorblax\nBank today'), terms), []);
  assert.deepEqual(scanBuf(Buffer.from('xx\0 paid Zorblax\0Bank today'), terms), []);
});
