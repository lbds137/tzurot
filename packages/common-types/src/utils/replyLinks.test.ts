import { describe, it, expect } from 'vitest';
import {
  OVERLONG_LINK_LENGTH,
  bracketUngivenLinks,
  extractBareLinks,
  extractLinks,
  unbracketLinks,
} from './replyLinks.js';

describe('replyLinks', () => {
  const givenA = new Set(['https://a.example']);
  const empty = new Set<string>();

  interface BracketCase {
    name: string;
    input: string;
    given: ReadonlySet<string>;
    expected: string;
  }

  const overlongPath = 'a'.repeat(OVERLONG_LINK_LENGTH);
  const overlongUrl = `https://overlong.example/${overlongPath}`;
  const overlongNoScheme = `overlong.example/${overlongPath}`;
  const longPadding = 'word '.repeat(400); // 2000 chars > OVERLONG_LINK_LENGTH

  const cases: readonly BracketCase[] = [
    {
      name: 'plain ungiven link',
      input: 'See https://a.example for details',
      given: empty,
      expected: 'See <https://a.example> for details',
    },
    {
      name: 'given link stays bare',
      input: 'See https://a.example for details',
      given: givenA,
      expected: 'See https://a.example for details',
    },
    {
      name: 'given host with appended path is bracketed',
      input: 'See https://a.example/extra',
      given: givenA,
      expected: 'See <https://a.example/extra>',
    },
    {
      name: 'given link with appended query is bracketed',
      input: 'See https://a.example?q=1',
      given: givenA,
      expected: 'See <https://a.example?q=1>',
    },
    {
      name: 'given link with different letter case is bracketed (case-sensitive)',
      input: 'See https://A.EXAMPLE',
      given: givenA,
      expected: 'See <https://A.EXAMPLE>',
    },
    {
      name: 'two links: one given and one ungiven',
      input: 'Compare https://a.example and https://b.example',
      given: givenA,
      expected: 'Compare https://a.example and <https://b.example>',
    },
    {
      name: 'trailing period stays outside brackets',
      input: 'Visit https://a.example.',
      given: empty,
      expected: 'Visit <https://a.example>.',
    },
    {
      name: 'trailing comma stays outside brackets',
      input: 'Visit https://a.example, then return',
      given: empty,
      expected: 'Visit <https://a.example>, then return',
    },
    {
      name: 'trailing closing paren stays outside brackets',
      input: '(see https://a.example)',
      given: empty,
      expected: '(see <https://a.example>)',
    },
    {
      name: 'trailing bold markers stay outside brackets',
      input: '**https://a.example**',
      given: empty,
      expected: '**<https://a.example>**',
    },
    {
      name: 'trailing spoiler pipes stay outside brackets',
      input: '||https://a.example||',
      given: empty,
      expected: '||<https://a.example>||',
    },
    {
      name: 'link with balanced parentheses keeps its closing paren inside brackets',
      input:
        'Read https://en.wikipedia.org/wiki/Foo_(bar) and (https://en.wikipedia.org/wiki/Foo_(bar))',
      given: empty,
      expected:
        'Read <https://en.wikipedia.org/wiki/Foo_(bar)> and ' +
        '(<https://en.wikipedia.org/wiki/Foo_(bar)>)',
    },
    {
      name: 'masked ungiven link',
      input: 'Click [here](https://b.example) now',
      given: empty,
      expected: 'Click [here](<https://b.example>) now',
    },
    {
      name: 'masked given link stays bare when followed by whitespace or punctuation',
      input: 'Click [here](https://a.example).',
      given: givenA,
      expected: 'Click [here](https://a.example).',
    },
    {
      name: 'masked link with non-punctuation follower is bracketed even if in given',
      input: 'Click [here](https://a.example)extra',
      given: givenA,
      expected: 'Click [here](<https://a.example>)extra',
    },
    {
      name: 'masked link with title',
      input: 'Click [here](https://b.example "Title")',
      given: empty,
      expected: 'Click [here](<https://b.example> "Title")',
    },
    {
      name: 'masked given link with title stays bare',
      input: 'Click [here](https://a.example "Title")!',
      given: givenA,
      expected: 'Click [here](https://a.example "Title")!',
    },
    {
      name: 'masked link with a URL as its label',
      input: '[https://a.example](https://b.example)',
      given: empty,
      expected: '[<https://a.example>](<https://b.example>)',
    },
    {
      name: 'masked link with a given URL as label and ungiven target',
      input: '[https://a.example](https://b.example)',
      given: givenA,
      expected: '[https://a.example](<https://b.example>)',
    },
    {
      name: 'already bracketed plain link stays unchanged',
      input: 'See <https://b.example>',
      given: empty,
      expected: 'See <https://b.example>',
    },
    {
      name: 'already bracketed masked link stays unchanged',
      input: 'Click [here](<https://b.example>)',
      given: empty,
      expected: 'Click [here](<https://b.example>)',
    },
    {
      name: 'escaped opening bracket is not an autolink',
      input: 'See \\<https://b.example>',
      given: empty,
      expected: 'See \\<<https://b.example>>',
    },
    {
      name: 'backslash before word char still brackets the link without creating an escape pair',
      input: 'See \\https://b.example',
      given: empty,
      expected: 'See \\\\<https://b.example>',
    },
    {
      name: 'closed inline code span is copied as is',
      input: 'Run `https://b.example` or ``foo ` https://c.example``',
      given: empty,
      expected: 'Run `https://b.example` or ``foo ` https://c.example``',
    },
    {
      name: 'closed fenced code block is copied as is',
      input: '```\nhttps://b.example\n```',
      given: empty,
      expected: '```\nhttps://b.example\n```',
    },
    {
      name: 'unclosed fence is ordinary text so links after it are bracketed',
      input: '```\nhttps://b.example',
      given: empty,
      expected: '```\n<https://b.example>',
    },
    {
      name: 'lone backtick is ordinary text so links after it are bracketed',
      input: '` https://b.example',
      given: empty,
      expected: '` <https://b.example>',
    },
    {
      name: 'uppercase HTTPS:// scheme is recognized',
      input: 'Visit HTTPS://B.EXAMPLE/Path',
      given: empty,
      expected: 'Visit <HTTPS://B.EXAMPLE/Path>',
    },
    {
      name: 'link cut before > keeps >tail outside brackets',
      input: 'https://x.example>tail',
      given: empty,
      expected: '<https://x.example>>tail',
    },
    {
      name: 'overlong link (not given) drops scheme',
      input: `Long ${overlongUrl} end`,
      given: empty,
      expected: `Long ${overlongNoScheme} end`,
    },
    {
      name: 'overlong link (given) still drops scheme',
      input: `Long ${overlongUrl} end`,
      given: new Set([overlongUrl]),
      expected: `Long ${overlongNoScheme} end`,
    },
    {
      name: 'overlong bracketed link drops scheme and brackets',
      input: `Long <${overlongUrl}> end`,
      given: empty,
      expected: `Long ${overlongNoScheme} end`,
    },
    {
      name: 'long text (>1900) scans inside inline code holding whitespace',
      input: `${longPadding}\`see https://b.example here\``,
      given: empty,
      expected: `${longPadding}\`see <https://b.example> here\``,
    },
    {
      name: 'long text (>1900) leaves inline code without whitespace untouched',
      input: `${longPadding}\`https://b.example\``,
      given: empty,
      expected: `${longPadding}\`https://b.example\``,
    },
    {
      name: 'given link with suffix longer than 4 chars is bracketed',
      input: 'Look https://a.example.....',
      given: givenA,
      expected: 'Look <https://a.example>.....',
    },
    {
      name: 'no links is byte-identical',
      input: 'Hello <@123456> **bold** `code` a < b > c \\*escaped\\*\nSecond line.',
      given: empty,
      expected: 'Hello <@123456> **bold** `code` a < b > c \\*escaped\\*\nSecond line.',
    },
  ];

  describe('bracketUngivenLinks', () => {
    it.each(cases)('$name', ({ input, given, expected }) => {
      const once = bracketUngivenLinks(input, given);
      expect(once).toBe(expected);
      // Idempotence across every case
      expect(bracketUngivenLinks(once, given)).toBe(once);
    });

    it('is idempotent even when bracketing crosses the 1900-character threshold', () => {
      const span = '`see https://b.example here`';
      const pad = 'a'.repeat(OVERLONG_LINK_LENGTH - 'https://a.example '.length - span.length);
      const input = `https://a.example ${pad}${span}`;
      expect(input.length).toBe(OVERLONG_LINK_LENGTH);

      const once = bracketUngivenLinks(input, empty);
      expect(once).toContain('`see <https://b.example> here`');
      expect(bracketUngivenLinks(once, empty)).toBe(once);
    });
  });

  describe('extractLinks', () => {
    it('extracts plain, bracketed, masked, and code-quoted links', () => {
      const text = [
        'plain https://plain.example.',
        'bracketed <https://bracketed.example>',
        'masked [label](https://masked.example)',
        'masked-url [https://label.example](https://target.example)',
        'inline `https://inline.example`',
        '```\nhttps://fenced.example\n```',
      ].join(' ');

      expect(extractLinks(text)).toEqual([
        'https://plain.example',
        'https://bracketed.example',
        'https://masked.example',
        'https://label.example',
        'https://target.example',
        'https://inline.example',
        'https://fenced.example',
      ]);
    });
  });

  describe('extractBareLinks', () => {
    it('extracts only unbracketed links outside closed code', () => {
      const text = [
        'plain https://plain.example.',
        'bracketed <https://bracketed.example>',
        'masked [label](https://masked.example)',
        'masked-bracketed [label](<https://masked-bracketed.example>)',
        'escaped \\<https://escaped.example>',
        'inline `https://inline.example`',
        '```\nhttps://fenced.example\n```',
        'unclosed ```\nhttps://after-unclosed.example',
      ].join('\n');

      expect(extractBareLinks(text)).toEqual([
        'https://plain.example',
        'https://masked.example',
        'https://escaped.example',
        'https://after-unclosed.example',
      ]);
    });
  });

  describe('unbracketLinks', () => {
    it('unwraps angle-bracketed links outside closed code only', () => {
      const text = [
        'See <https://plain.example> and [click](<https://masked.example> "t")',
        'Keep `<https://inline.example>` and <@12345>',
        '```\n<https://fenced.example>\n```',
      ].join('\n');

      expect(unbracketLinks(text)).toBe(
        [
          'See https://plain.example and [click](https://masked.example "t")',
          'Keep `<https://inline.example>` and <@12345>',
          '```\n<https://fenced.example>\n```',
        ].join('\n')
      );
    });

    it('returns identical text when no bracketed links exist', () => {
      const input = 'Hello world with https://plain.example';
      expect(unbracketLinks(input)).toBe(input);
    });
  });

  describe('linear-time behavior on adversarial inputs', () => {
    it(
      'handles 100k chars of adversarial patterns without quadratic scans',
      { timeout: 300_000 },
      () => {
        const maskedUnclosed = '](https://x.a (a';
        const masked100k = maskedUnclosed
          .repeat(Math.ceil(100_000 / maskedUnclosed.length))
          .slice(0, 100_000);

        const inputs = [
          '['.repeat(100_000),
          '`'.repeat(100_000),
          'https://'.repeat(12_500),
          `https://x${')'.repeat(100_000)}`,
          masked100k,
        ];

        for (const input of inputs) {
          const start = performance.now();
          extractLinks(input);
          extractBareLinks(input);
          const bracketed = bracketUngivenLinks(input, empty);
          expect(bracketUngivenLinks(bracketed, empty)).toBe(bracketed);
          unbracketLinks(input);
          const elapsedMs = performance.now() - start;
          // About 0.4 s for all five inputs idle, 13.6 s for one input seen in CI under coverage,
          // over 100 s for the quadratic trim, so 60 s separates them.
          expect(elapsedMs).toBeLessThan(60_000);
        }
      }
    );
  });

  describe('fixed-point invariant on backtick-re-pairing and random inputs', () => {
    const givenG = new Set(['https://g.example/a']);

    const regressionInputs: readonly string[] = [
      ']HTTP://E.example`>https://e.example/b`HTTP://E.exampleaa',
      '<*HTTP://E.example```>```https://e.example/b ]```|',
      ')HTTP://E.example```\n```HTTP://E.example<a```<',
      'https://e.example/b`| (`.]HTTP://E.example` "',
      'HTTP://E.example[)https://g.example/a.` https://g.example/a`https://e.example/b"',
    ];

    it.each(regressionInputs)(
      'leaves only given bare links and is idempotent on regression input %j',
      input => {
        const output = bracketUngivenLinks(input, givenG);
        const ungivenBare = extractBareLinks(output).filter(link => !givenG.has(link));
        expect(ungivenBare).toEqual([]);
        expect(bracketUngivenLinks(output, givenG)).toBe(output);
      }
    );

    it('holds across 20,000 seeded random inputs of 1 to 12 parts', { timeout: 60_000 }, () => {
      const parts = [
        'https://g.example/a',
        'https://e.example/b',
        'HTTP://E.example',
        ' ',
        '\n',
        '`',
        '```',
        '<',
        '>',
        '(',
        ')',
        '[',
        ']',
        '](',
        '\\',
        '.',
        '*',
        '|',
        '"',
        'a',
        '_',
      ] as const;

      let state = 0x1973c0de;
      const nextInt = (max: number): number => {
        state = (state + 0x6d2b79f5) >>> 0;
        let t = Math.imul(state ^ (state >>> 15), 1 | state);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) % max;
      };

      // Stop at the first breaking input so the failure names it; no expect inside the loop.
      let firstFailure:
        { input: string; ungivenBare: string[]; output: string; second: string } | undefined;
      for (let i = 0; i < 20_000 && firstFailure === undefined; i += 1) {
        const count = 1 + nextInt(12);
        let input = '';
        for (let j = 0; j < count; j += 1) {
          input += parts[nextInt(parts.length)];
        }
        const output = bracketUngivenLinks(input, givenG);
        const ungivenBare = extractBareLinks(output).filter(link => !givenG.has(link));
        const second = bracketUngivenLinks(output, givenG);
        if (ungivenBare.length > 0 || second !== output) {
          firstFailure = { input, ungivenBare, output, second };
        }
      }
      expect(firstFailure).toBeUndefined();
    });
  });
});
