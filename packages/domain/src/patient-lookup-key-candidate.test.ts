import { describe, expect, it } from 'vitest';
import {
  isSamePhoneNumber,
  keyedLookupIdentityCandidate,
  opaqueLookupIdentities,
  opaqueLookupIdentity,
  opaqueLookupPhoneIdentity,
  phoneNumberForms
} from './patient-lookup-identity.node.js';
const key = new Uint8Array(32).fill(0x11);
describe('offline lookup HMAC candidate, no live key deployment', () => {
  it('uses an explicit keyed domain and normalized tuple', () => {
    const value = keyedLookupIdentityCandidate('(000)000-0000', '--02-29', key);
    expect(value).toBe(
      'rlk3_046385fc62e27d85252c2aa66a8111c7fb61fe4d749a73a12bb4f7424293f1fe'
    );
    expect(value).not.toContain('0000000000');
  });
  it('separates key material and legacy namespace', () => {
    const value = keyedLookupIdentityCandidate('0000000000', '--02-29', key);
    expect(value).not.toBe(opaqueLookupIdentity('0000000000', '--02-29'));
    expect(value).not.toBe(
      keyedLookupIdentityCandidate(
        '0000000000',
        '--02-29',
        new Uint8Array(32).fill(0x22)
      )
    );
  });
  it('rejects insufficient synthetic material', () => {
    expect(() =>
      keyedLookupIdentityCandidate('0000000000', '--02-29', new Uint8Array(0))
    ).toThrow();
  });
});

describe('one Taiwan mobile, written several ways', () => {
  const WAYS = [
    '0912345678',
    '0912-345-678',
    '+886 912 345 678',
    '886912345678',
    '+886 0912345678',
    '00886912345678',
    '008860912345678'
  ];
  it.each(WAYS)('%s is the same number and the same set of attempts', (way) => {
    expect(phoneNumberForms(way)).toEqual(phoneNumberForms('0912345678'));
    expect(isSamePhoneNumber(way, '0912345678')).toBe(true);
    expect(opaqueLookupPhoneIdentity(way)).toBe(
      opaqueLookupPhoneIdentity('0912345678')
    );
  });
  it('looks under the number as typed first, then under every other way', () => {
    const typed = opaqueLookupIdentities('+886912345678', '--02-29');
    expect(typed[0]).toBe(opaqueLookupIdentity('886912345678', '--02-29'));
    expect(new Set(typed)).toEqual(
      new Set(opaqueLookupIdentities('0912345678', '--02-29'))
    );
  });
  it.each([
    ['a landline', '0227712345'],
    ['a landline with its country code', '886227712345'],
    ['nine digits that name no country', '912345678'],
    ['another country', '+852 9123 4567'],
    ['a longer number', '09123456789'],
    ['the country code twice', '886886912345678']
  ])('leaves %s as it is', (_name, phone) => {
    const digits = phone.replace(/\D/g, '');
    expect(phoneNumberForms(phone)).toEqual([digits]);
    expect(opaqueLookupIdentities(phone, '--02-29')).toEqual([
      opaqueLookupIdentity(phone, '--02-29')
    ]);
  });
});
