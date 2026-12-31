// @vitest-environment node
import { languages } from '@codemirror/language-data';
import { describe, expect, it, vi } from 'vitest';
import { codeLanguage, isTooLong, tokensOf } from './code-tokens';

/** The coloured words of a block, `kind:word`. */
async function words(info: string, code: string): Promise<string[]> {
  const language = codeLanguage(info)!;
  await language.load();
  return tokensOf(code, language, () => {})!.map(
    ({ from, to, kind }) => `${kind}:${code.slice(from, to)}`,
  );
}

describe('codeLanguage', () => {
  it.each([
    ['ts', 'TypeScript'],
    ['JavaScript', 'JavaScript'],
    ['yml', 'YAML'],
    ['bash', 'Shell'],
    ['py', 'Python'],
    ['rs', 'Rust'],
    ['jsonc', 'JSON'],
    ['js {1,3}', 'JavaScript'],
    ['js{1,3}', 'JavaScript'],
    ['rust,ignore', 'Rust'],
    ['ts:src/app.ts', 'TypeScript'],
  ])('knows ```%s', (info, name) => {
    expect(codeLanguage(info)?.name).toBe(name);
  });

  // A loose match made LaTeX of the first two.
  it.each([
    'text',
    'plaintext',
    'txt',
    'output',
    'console',
    'mermaid',
    'none',
    '',
    ' ',
    'constructor',
  ])('leaves ```%s plain', (info) => {
    expect(codeLanguage(info)).toBeNull();
  });
});

describe('tokensOf', () => {
  it('colours a few kinds of word and leaves the names plain', async () => {
    const code = `// How long\nconst MAX_OPEN = 50;\nexport async function invite(team: Team, email = "a@b.c") {\n  if (x >= MAX_OPEN) throw new Error('no');\n  return null;\n}`;
    expect(await words('ts', code)).toEqual([
      'comment:// How long',
      'keyword:const',
      'number:MAX_OPEN',
      'number:50',
      'keyword:export',
      'keyword:async',
      'keyword:function',
      'type:Team',
      'string:"a@b.c"',
      'keyword:if',
      'number:MAX_OPEN',
      'keyword:throw',
      'keyword:new',
      'type:Error',
      "string:'no'",
      'keyword:return',
      'number:null',
    ]);
  });

  it('takes a name in capitals for a constant, but not one letter', async () => {
    expect(await words('js', 'x = MAX + V2 + X + Max + API_KEY')).toEqual([
      'number:MAX',
      'number:V2',
      'number:API_KEY',
    ]);
  });

  it('tells the values of YAML apart, which has them without quotes', async () => {
    const code =
      'limits:\n  open: 50 # per team\n  after: 3d\n  ratio: -1.5\n  on: true\n  who: owners\n  from: 2 people\n  roles: [admin, 7]\n';
    expect(await words('yaml', code)).toEqual([
      'number:50',
      'comment:# per team',
      'number:3d',
      'number:-1.5',
      'number:true',
      'string:owners',
      'string:2 people',
      'string:admin',
      'number:7',
    ]);
  });

  it('leaves the text of other languages plain', async () => {
    expect(await words('html', '<p class="a">Some text, 50</p>')).toEqual([
      'keyword:p',
      'string:"a"',
      'keyword:p',
    ]);
    expect(await words('json', '{ "open": 12, "over": false, "who": "all" }')).toEqual([
      'number:12',
      'number:false',
      'string:"all"',
    ]);
    expect(await words('diff', '-old\n+new\n same\n')).toEqual(['keyword:-old', 'string:+new']);
  });

  it('is null while the grammar loads, and says once to each who asked when it has', async () => {
    const language = languages.find((l) => l.name === 'Go')!;
    const [one, other] = [vi.fn(), vi.fn()];
    for (const loaded of [one, one, other, one]) {
      expect(tokensOf('func main() {}', language, loaded)).toBeNull();
    }
    await vi.waitFor(() => expect(other).toHaveBeenCalled());
    expect(one).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    expect(tokensOf('func main() {}', language, one)).toEqual([
      { from: 0, to: 4, kind: 'keyword' },
    ]);
  });

  it('leaves a grammar that cannot be loaded for the next time', async () => {
    const language = languages.find((l) => l.name === 'Rust')!;
    const load = vi.spyOn(language, 'load').mockRejectedValueOnce(new Error('offline'));
    const loaded = vi.fn();
    expect(tokensOf('fn main() {}', language, loaded)).toBeNull();
    await vi.waitFor(() => expect(load.mock.settledResults[0]?.type).toBe('rejected'));
    expect(loaded).not.toHaveBeenCalled();
    expect(tokensOf('fn main() {}', language, loaded)).toBeNull();
    await vi.waitFor(() => expect(loaded).toHaveBeenCalledOnce());
    load.mockRestore();
  });

  it('leaves a very long block plain, and minified code', async () => {
    expect(isTooLong('1;\n'.repeat(33_333))).toBe(false);
    expect(isTooLong('1;\n'.repeat(33_334))).toBe(true);
    expect(isTooLong(`a\n${'1,'.repeat(1000)}`)).toBe(false);
    expect(isTooLong(`a\n${'1,'.repeat(1000)};`)).toBe(true);
    expect(isTooLong(`a\n${'1,'.repeat(1000)};\nb`)).toBe(true);
    expect(await words('js', `${'1;'.repeat(1001)}\nlet a;`)).toEqual([]);
  });
});
