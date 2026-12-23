// Files named in terminal text: which words may be paths, with the line after them, and which of those become
// links, as the server says. The terminal here has only the public buffer API that files.ts reads.
import assert from 'node:assert/strict';
import { test } from 'bun:test';
import type { Terminal } from '@xterm/xterm';
import { fileUrl, pathsIn, TerminalFiles, type Located } from '../web/src/terminal/files.ts';

const paths = (text: string) => pathsIn(text).map((p) => (p.line ? `${p.path} @${p.line}` : p.path));

test('paths are words with a slash or a dot before a letter, without what is around them', () => {
  assert.deepEqual(paths('● Update(src/terminal/links.ts)'), ['src/terminal/links.ts']);
  assert.deepEqual(paths('see ./README.md, ~/notes/a.txt and "/etc/hosts".'), ['./README.md', '~/notes/a.txt', '/etc/hosts']);
  assert.deepEqual(paths('--- a/src/x.ts'), ['a/src/x.ts']);
  assert.deepEqual(paths('edit .gitignore, package.json… ../up/there.'), ['.gitignore', 'package.json', '../up/there']);
  assert.deepEqual(paths('--config=conf/app.toml `lib/a.rb` [docs/b.md] src/'), ['conf/app.toml', 'lib/a.rb', 'docs/b.md', 'src/']);
  assert.deepEqual(paths('app/(group)/[id]/page.tsx and routes/[...rest].ts'), ['app/(group)/[id]/page.tsx', 'routes/[...rest].ts']);
  assert.deepEqual(paths('büro/über.md 文档/说明.md'), ['büro/über.md', '文档/说明.md']);
  assert.deepEqual(paths('plain words, version 0.3.37, 12:30, ... / // ~ and Makefile'), [], 'nothing that looks like one');
  assert.deepEqual(paths('open https://example.com/a/b.html now'), [], 'a web link isn’t a file');
});

test('a line number after a path is its, however the program writes it', () => {
  assert.deepEqual(paths('src/a.ts:12:5: error'), ['src/a.ts @12']);
  assert.deepEqual(paths('src/a.ts:12'), ['src/a.ts @12']);
  assert.deepEqual(paths('src/a.ts(12,5): error TS1'), ['src/a.ts @12']);
  assert.deepEqual(paths('File "src/a.py", line 12, in f'), ['src/a.py @12']);
  assert.deepEqual(paths('src/a.ts#L12'), ['src/a.ts @12']);
  assert.deepEqual(paths('src/a.ts: 12 problems'), ['src/a.ts']);
  const [p] = pathsIn('at src/a.ts:12:5 x');
  assert.deepEqual([p.start, p.end], [3, 16], 'the number is part of the link');
});

test('a file link has the path, decoded, and the line in its fragment', () => {
  assert.deepEqual(fileUrl('file:///Users/me/a%20b.ts#L7'), { path: '/Users/me/a b.ts', line: 7 });
  assert.deepEqual(fileUrl('file://my-mac/tmp/x'), { path: '/tmp/x' });
  assert.equal(fileUrl('https://example.com/x'), null);
  assert.equal(fileUrl('file:///%E0%A4%A'), null);
});

/** A terminal showing `rows`, and a host that has `files`; `asked` is what it was asked about. */
function setup(cols: number, rows: string[], files: Record<string, Located>) {
  const term = {
    cols,
    buffer: {
      active: {
        getLine: (r: number) =>
          rows[r] === undefined
            ? undefined
            : {
                isWrapped: false,
                translateToString: (_trim: boolean, from = 0, to = cols) => rows[r].padEnd(cols).slice(from, to),
                getCell: (x: number) => ({ getChars: () => rows[r][x] ?? '', getWidth: () => 1 }),
              },
      },
    },
  } as unknown as Terminal;
  const asked: string[][] = [];
  const host = { enabled: true, down: false };
  const found = new TerminalFiles(term, {
    enabled: () => host.enabled,
    locate: async (paths) => {
      asked.push(paths);
      if (host.down) throw new Error('offline');
      return paths.map((p) => files[p] ?? null);
    },
  });
  return { found, asked, host };
}

test('only what the host has is a link, over the rows its name wraps onto, and it isn’t asked about again', async () => {
  const { found, asked } = setup(10, ['and/or src', '/main.rs:7'], { 'src/main.rs': { path: 'src/main.rs', dir: false } });
  const link = { text: 'src/main.rs:7', range: { start: 7, end: 20 }, file: { path: 'src/main.rs', dir: false, line: 7 } };
  assert.equal(found.known(8, 0), null, 'not before the host said so');
  assert.deepEqual(await found.on(1), [link]);
  assert.deepEqual(asked, [['and/or', 'src/main.rs']]);
  assert.deepEqual(found.known(8, 0), link);
  assert.deepEqual(await found.at(3, 1), link);
  assert.equal(await found.at(1, 0), null, 'no such file');
  assert.equal(asked.length, 1);
});

test('nothing is asked about plain text or while no plugin shows files, and a host that can’t answer gives no links', async () => {
  const { found, asked, host } = setup(20, ['plain words', 'src/main.rs'], { 'src/main.rs': { path: 'src/main.rs', dir: false } });
  assert.equal(found.at(2, 0), null);
  assert.deepEqual(await found.on(0), []);
  host.enabled = false;
  assert.equal(found.at(2, 1), null);
  assert.equal(asked.length, 0);
  host.enabled = host.down = true;
  assert.equal(await found.at(2, 1), null);
  host.down = false;
  assert.equal((await found.at(2, 1))?.text, 'src/main.rs', 'asked again');
});
