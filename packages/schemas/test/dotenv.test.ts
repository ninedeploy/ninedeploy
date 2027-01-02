import { describe, expect, it } from 'vitest';
import { multilineDotenvValue } from '../src/dotenv.js';

/** The value that starts on the first line of `text`, after its `=`. */
const read = (text: string) => {
  const lines = text.split('\n');
  return multilineDotenvValue(lines, 0, lines[0]!.slice(lines[0]!.indexOf('=') + 1));
};

describe('multilineDotenvValue', () => {
  it('reads a quoted value to the line its quote closes on', () => {
    expect(read('KEY="one\ntwo\nthree"\nNEXT=1')).toEqual({ end: 2, value: 'one\ntwo\nthree' });
    expect(read("KEY= 'one\r\ntwo' # note\r\nNEXT=1")).toEqual({ end: 1, value: 'one\ntwo' });
  });

  it('leaves a value of one line to its caller', () => {
    for (const text of ['KEY=plain', 'KEY=', 'KEY="closed"', "KEY='a' b"]) expect(read(text)).toBeNull();
  });

  it('swallows nothing after a quote that never closes properly', () => {
    expect(read('KEY="open\nNEXT=1')).toBeNull();
    expect(read('KEY="open\nNEXT="1"')).toBeNull();
  });

  it('reads past an escaped quote, in double quotes only', () => {
    expect(read('KEY="a \\" b\nend"')).toEqual({ end: 1, value: 'a \\" b\nend' });
    expect(read('KEY="a\nb \\" c\nend"')).toEqual({ end: 2, value: 'a\nb \\" c\nend' });
    expect(read('KEY="C:\\\\dir\\\\"\nNEXT=1')).toBeNull();
    expect(read("KEY='a \\' b\nend'")).toBeNull();
  });
});
