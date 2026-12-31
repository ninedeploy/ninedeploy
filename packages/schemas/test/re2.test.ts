import { describe, expect, it } from 'vitest';
import { re2Problem } from '../src/re2.js';

// Every verdict here is what regexp.Compile of Go 1.23 answers. Go 1.25 and
// newer also know long category names (`Letter`) and newer scripts (`Garay`). The one
// exception is `\Q\E`, which Go accepts and we do not: a repeat after it is an error.
describe('re2Problem', () => {
  it.each([
    '(?:a{30}){33}', '(?:a{1000}){0}', '(?:a{1000}){0,}', '(?:(?:a{1000}){0}){2}', '(?:a{0,40}|b{20}){25}', 'a{02}', 'a{,3}', 'a{', 'a{2}?', '(?:)*',
    '[]a]', '[^]a]', '[a-]', '[-a]', '[\\d-a]', '[\\x41-\\x5a]', '[[:^digit:]\\pL]', '[[:]', '[\\t-\\r]', '[😀-😂]', '[a-b-c]',
    '\\Q(.\\E+', '\\Qabc', '\\012', '\\0', '\\x{10FFFF}', '(?i:a)', '(?-s:.)', '(?P<n>a)(?<m>b)', '(?<n>a)|(?<n>b)', '😀+', '',
  ])('accepts %s', (re) => {
    expect(re2Problem(re)).toBeNull();
  });

  it.each([
    ['(?:a{100}){100}', /multiply/], ['(?:(?:a{11}){10}){10}', /multiply/], ['(?:a{501}){2,}', /multiply/], ['(?:(?:a{1000}){0,}){2}', /multiply/],
    ['a{2}{3}', /another repeat/], ['a**', /another repeat/], ['*a', /nothing to repeat/], ['a|{2}', /nothing to repeat/], ['a{3,2}', /ends before/],
    ['[]', /not closed/], ['[^]', /not closed/], ['[a', /not closed/], ['[z-a]', /ends before/], ['[a-\\d]', /not an escape/], ['[\\Qa\\E]', /not allowed inside/], ['[[:a b:]]', /POSIX/],
    ['\\E', /not an escape/], ['\\Q\\E', /quotes nothing/], ['\\x4', /two hex digits/], ['\\p', /Unicode class/], ['a\\', /not an escape/], ['\\é', /not an escape/], ['\\x{110000}', /last Unicode/], ['\\p{}', /Unicode class/], ['\\p{Grek}', /Unicode class/], ['\\p{Garay}', /Unicode class/], ['\\p{Letter}', /Unicode class/],
    ['(a', /not closed/], ['a)', /closes nothing/], ['(?x:a)', /not a group/], ['(?<n$>a)', /not a group/], ['(?=a)', /lookahead/],
  ])('refuses %s', (re, why) => {
    expect(re2Problem(re)).toMatch(why);
  });
});
