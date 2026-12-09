import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  encryptApiKey,
  decryptApiKey,
  encryptWithKey,
  decryptWithKey,
  parseEncryptionKeyMaterial,
  isValidEncryptedData,
  isEncryptionConfigured,
  getEncryptionKeySlots,
  type EncryptedData,
} from './encryption.js';

describe('Encryption Utilities', () => {
  const VALID_MASTER_KEY = 'a'.repeat(64); // 32 bytes in hex
  const TEST_API_KEY = 'sk-test-1234567890abcdefghijklmnopqrstuvwxyz';

  beforeEach(() => {
    vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  describe('encryptApiKey', () => {
    it('should encrypt an API key and return valid structure', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      expect(encrypted).toHaveProperty('iv');
      expect(encrypted).toHaveProperty('content');
      expect(encrypted).toHaveProperty('tag');

      // IV should be 32 hex chars (16 bytes)
      expect(encrypted.iv).toHaveLength(32);
      expect(encrypted.iv).toMatch(/^[0-9a-f]+$/);

      // Tag should be 32 hex chars (16 bytes)
      expect(encrypted.tag).toHaveLength(32);
      expect(encrypted.tag).toMatch(/^[0-9a-f]+$/);

      // Content should be hex
      expect(encrypted.content).toMatch(/^[0-9a-f]+$/);
    });

    it('should produce different IVs for each encryption', () => {
      const encrypted1 = encryptApiKey(TEST_API_KEY);
      const encrypted2 = encryptApiKey(TEST_API_KEY);

      expect(encrypted1.iv).not.toBe(encrypted2.iv);
      expect(encrypted1.content).not.toBe(encrypted2.content);
      expect(encrypted1.tag).not.toBe(encrypted2.tag);
    });

    it('should encrypt empty string', () => {
      const encrypted = encryptApiKey('');

      expect(encrypted.iv).toHaveLength(32);
      expect(encrypted.tag).toHaveLength(32);
      expect(encrypted.content).toBeDefined();
    });

    it('should encrypt long API keys', () => {
      const longKey = 'x'.repeat(1000);
      const encrypted = encryptApiKey(longKey);

      expect(encrypted.iv).toHaveLength(32);
      expect(encrypted.tag).toHaveLength(32);
      expect(encrypted.content.length).toBeGreaterThan(0);
    });

    it('should throw if API_KEY_ENCRYPTION_KEY is missing', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', '');

      expect(() => encryptApiKey(TEST_API_KEY)).toThrow(
        'API_KEY_ENCRYPTION_KEY environment variable is required'
      );
    });

    it('should throw if API_KEY_ENCRYPTION_KEY is too short', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'a'.repeat(32)); // 16 bytes, need 32

      expect(() => encryptApiKey(TEST_API_KEY)).toThrow(
        'API_KEY_ENCRYPTION_KEY must be 64 hex characters'
      );
    });

    it('should throw if API_KEY_ENCRYPTION_KEY is too long', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'a'.repeat(128));

      expect(() => encryptApiKey(TEST_API_KEY)).toThrow(
        'API_KEY_ENCRYPTION_KEY must be 64 hex characters'
      );
    });

    it('should throw if API_KEY_ENCRYPTION_KEY contains non-hex characters', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'g'.repeat(64)); // 'g' is not hex

      expect(() => encryptApiKey(TEST_API_KEY)).toThrow(
        'API_KEY_ENCRYPTION_KEY must contain only hexadecimal characters'
      );
    });
  });

  describe('dual-key rotation window', () => {
    const OLD_KEY = 'b'.repeat(64);

    it('decrypts rows on the PREVIOUS key during a rotation window (GCM tag is the key selector)', () => {
      // Row encrypted under the old key...
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', OLD_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY);
      // ...rotation staged: new current key, old demoted to PREVIOUS.
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', OLD_KEY);

      expect(decryptApiKey(encrypted)).toBe(TEST_API_KEY);
    });

    it('still prefers the current key for rows already re-encrypted', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', OLD_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY); // current key

      expect(decryptApiKey(encrypted)).toBe(TEST_API_KEY);
    });

    it('throws when NO fallback key is set and the row is on another key (no rotation window)', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', OLD_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY);

      expect(() => decryptApiKey(encrypted)).toThrow();
    });

    it('treats an EMPTY previous-key variable as unset (same as absent)', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', OLD_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', '');

      expect(() => decryptApiKey(encrypted)).toThrow();
    });

    it('throws when the row matches NEITHER key', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'c'.repeat(64));
      const encrypted = encryptApiKey(TEST_API_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', OLD_KEY);

      expect(() => decryptApiKey(encrypted)).toThrow();
    });
  });

  describe('decrypt-only NEXT slot', () => {
    const OLD_KEY = 'b'.repeat(64);
    const NEXT_KEY = 'c'.repeat(64);

    function encryptUnder(key: string): EncryptedData {
      return encryptWithKey(TEST_API_KEY, Buffer.from(key, 'hex'));
    }

    it('decrypts a row written under NEXT only while NEXT is set', () => {
      const encrypted = encryptUnder(NEXT_KEY);

      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', NEXT_KEY);
      expect(decryptApiKey(encrypted)).toBe(TEST_API_KEY);

      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', '');
      expect(() => decryptApiKey(encrypted)).toThrow();
    });

    it('decrypts a NEXT row with CURRENT, PREVIOUS and NEXT all set', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', OLD_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', NEXT_KEY);

      expect(decryptApiKey(encryptUnder(NEXT_KEY))).toBe(TEST_API_KEY);
      expect(decryptApiKey(encryptUnder(OLD_KEY))).toBe(TEST_API_KEY);
    });

    it('treats an EMPTY NEXT variable as unset', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', '');

      expect(() => decryptApiKey(encryptUnder(NEXT_KEY))).toThrow();
    });

    it('never encrypts under NEXT: encryptApiKey uses CURRENT even with NEXT set', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', NEXT_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY);

      expect(decryptWithKey(encrypted, Buffer.from(VALID_MASTER_KEY, 'hex'))).toBe(TEST_API_KEY);
      expect(() => decryptWithKey(encrypted, Buffer.from(NEXT_KEY, 'hex'))).toThrow();
    });

    it('reports isEncryptionConfigured false when a present NEXT is malformed', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', 'not-hex-and-wrong-length');

      expect(isEncryptionConfigured()).toBe(false);
    });

    it('throws the CURRENT config error for a malformed CURRENT even with a valid NEXT', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'g'.repeat(64));
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', NEXT_KEY);

      expect(() => decryptApiKey(encryptUnder(NEXT_KEY))).toThrow(
        /API_KEY_ENCRYPTION_KEY must contain only hexadecimal/
      );
    });

    it('stops at the first successful key: a malformed NEXT is never consulted when CURRENT decrypts the row', () => {
      const encrypted = encryptApiKey(TEST_API_KEY); // under CURRENT
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', 'not-hex-and-wrong-length');

      // If the fallback keys were resolved eagerly, the malformed NEXT would
      // throw a config error before the CURRENT attempt ever succeeded.
      expect(decryptApiKey(encrypted)).toBe(TEST_API_KEY);
    });

    it('resolves PREVIOUS before NEXT: a malformed NEXT is never consulted when PREVIOUS decrypts the row', () => {
      const encrypted = encryptUnder(OLD_KEY); // row under the OLD_KEY (PREVIOUS)
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', OLD_KEY);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', 'not-hex-and-wrong-length');

      // Lazy resolution stops at the PREVIOUS success; if the fallback keys
      // were resolved eagerly, the malformed NEXT would throw a config error
      // before the PREVIOUS attempt ever succeeded.
      expect(decryptApiKey(encrypted)).toBe(TEST_API_KEY);
    });

    it('surfaces the NEXT config error when NEXT is malformed and neither CURRENT nor PREVIOUS decrypts the row', () => {
      const UNRELATED_KEY = 'd'.repeat(64);
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', OLD_KEY);
      const encrypted = encryptApiKey(TEST_API_KEY); // on OLD_KEY
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', VALID_MASTER_KEY); // wrong key for the row
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', UNRELATED_KEY); // valid, also wrong
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', 'not-hex-and-wrong-length');

      // The final fallback's own config error wins over the wrong-key decrypt
      // errors from the earlier attempts.
      expect(() => decryptApiKey(encrypted)).toThrow(
        /API_KEY_ENCRYPTION_KEY_NEXT must be 64 hex characters/
      );
    });
  });

  describe('explicit-key variants (rotation tooling)', () => {
    it('round-trips with caller-supplied key material, independent of env', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', '');
      const key = parseEncryptionKeyMaterial('d'.repeat(64), 'TEST_KEY');
      const encrypted = encryptWithKey(TEST_API_KEY, key);

      expect(decryptWithKey(encrypted, key)).toBe(TEST_API_KEY);
    });

    it('decryptWithKey throws on the wrong key — the auth failure IS "not this key"', () => {
      const keyA = parseEncryptionKeyMaterial('d'.repeat(64), 'TEST_KEY');
      const keyB = parseEncryptionKeyMaterial('e'.repeat(64), 'TEST_KEY');

      expect(() => decryptWithKey(encryptWithKey(TEST_API_KEY, keyA), keyB)).toThrow();
    });

    it('parseEncryptionKeyMaterial rejects malformed material with the given label', () => {
      expect(() => parseEncryptionKeyMaterial('short', 'MY_LABEL')).toThrow('MY_LABEL');
      expect(() => parseEncryptionKeyMaterial('z'.repeat(64), 'MY_LABEL')).toThrow('MY_LABEL');
    });
  });

  describe('decryptApiKey', () => {
    it('should decrypt back to original plaintext', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);
      const decrypted = decryptApiKey(encrypted);

      expect(decrypted).toBe(TEST_API_KEY);
    });

    it('should decrypt empty string', () => {
      const encrypted = encryptApiKey('');
      const decrypted = decryptApiKey(encrypted);

      expect(decrypted).toBe('');
    });

    it('should decrypt long API keys', () => {
      const longKey = 'x'.repeat(1000);
      const encrypted = encryptApiKey(longKey);
      const decrypted = decryptApiKey(encrypted);

      expect(decrypted).toBe(longKey);
    });

    it('should decrypt API keys with special characters', () => {
      const specialKey = 'sk-test_ABC123!@#$%^&*()_+-=[]{}|;:,.<>?/~`';
      const encrypted = encryptApiKey(specialKey);
      const decrypted = decryptApiKey(encrypted);

      expect(decrypted).toBe(specialKey);
    });

    it('should decrypt unicode characters', () => {
      const unicodeKey = 'sk-test-🔐-日本語-émojis';
      const encrypted = encryptApiKey(unicodeKey);
      const decrypted = decryptApiKey(encrypted);

      expect(decrypted).toBe(unicodeKey);
    });

    it('should throw on tampered ciphertext', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      // Tamper with the content by flipping a bit (XOR with 0x01)
      // This guarantees a change unlike replacing with a fixed value
      const firstByte = parseInt(encrypted.content.slice(0, 2), 16);
      const flippedByte = (firstByte ^ 0x01).toString(16).padStart(2, '0');
      const tampered: EncryptedData = {
        ...encrypted,
        content: flippedByte + encrypted.content.slice(2),
      };

      expect(() => decryptApiKey(tampered)).toThrow();
    });

    it('should throw on tampered IV', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      // Tamper with the IV by flipping a bit
      const firstByte = parseInt(encrypted.iv.slice(0, 2), 16);
      const flippedByte = (firstByte ^ 0x01).toString(16).padStart(2, '0');
      const tampered: EncryptedData = {
        ...encrypted,
        iv: flippedByte + encrypted.iv.slice(2),
      };

      expect(() => decryptApiKey(tampered)).toThrow();
    });

    it('should throw on tampered auth tag', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      // Tamper with the tag by flipping a bit
      const firstByte = parseInt(encrypted.tag.slice(0, 2), 16);
      const flippedByte = (firstByte ^ 0x01).toString(16).padStart(2, '0');
      const tampered: EncryptedData = {
        ...encrypted,
        tag: flippedByte + encrypted.tag.slice(2),
      };

      expect(() => decryptApiKey(tampered)).toThrow();
    });

    it('should throw on a truncated 4-byte auth tag', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);
      const key = Buffer.from(VALID_MASTER_KEY, 'hex');

      // Keep only the first 4 bytes of the real tag. Node's default GCM accepts a
      // truncated tag when authTagLength is unset (DEP0182, probed on Node v24);
      // decryptWithKey passes authTagLength, so the truncated tag must throw.
      const truncated: EncryptedData = { ...encrypted, tag: encrypted.tag.slice(0, 8) };

      expect(() => decryptWithKey(truncated, key)).toThrow();
    });

    it('should throw with wrong master key', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      // Change to different key
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'b'.repeat(64));

      expect(() => decryptApiKey(encrypted)).toThrow();
    });
  });

  describe('isEncryptionConfigured', () => {
    it('returns true when the master key is valid and no previous key is set', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', '');

      expect(isEncryptionConfigured()).toBe(true);
    });

    it('returns true when both the master and a rotation-window previous key are valid', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', 'b'.repeat(64));

      expect(isEncryptionConfigured()).toBe(true);
    });

    it('returns false when API_KEY_ENCRYPTION_KEY is missing', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', '');

      expect(isEncryptionConfigured()).toBe(false);
    });

    it('returns false when API_KEY_ENCRYPTION_KEY is the wrong length', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'a'.repeat(32));

      expect(isEncryptionConfigured()).toBe(false);
    });

    it('returns false when API_KEY_ENCRYPTION_KEY is non-hex', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY', 'g'.repeat(64));

      expect(isEncryptionConfigured()).toBe(false);
    });

    it('returns false when a present API_KEY_ENCRYPTION_KEY_PREVIOUS is malformed, even with a valid master key', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', 'not-hex-and-wrong-length');

      expect(isEncryptionConfigured()).toBe(false);
    });
  });

  describe('getEncryptionKeySlots', () => {
    const savedPrevious = process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS;
    const savedNext = process.env.API_KEY_ENCRYPTION_KEY_NEXT;

    beforeEach(() => {
      // Start from truly absent variables, not empty ones, so the unset branch is exercised.
      delete process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS;
      delete process.env.API_KEY_ENCRYPTION_KEY_NEXT;
    });

    afterEach(() => {
      if (savedPrevious === undefined) {
        delete process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS;
      } else {
        process.env.API_KEY_ENCRYPTION_KEY_PREVIOUS = savedPrevious;
      }
      if (savedNext === undefined) {
        delete process.env.API_KEY_ENCRYPTION_KEY_NEXT;
      } else {
        process.env.API_KEY_ENCRYPTION_KEY_NEXT = savedNext;
      }
    });

    it('reports neither slot set when both variables are absent', () => {
      expect(getEncryptionKeySlots()).toEqual({ previousKeySet: false, nextKeySet: false });
    });

    it('reports only the PREVIOUS slot when only PREVIOUS is set', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_PREVIOUS', 'b'.repeat(64));

      expect(getEncryptionKeySlots()).toEqual({ previousKeySet: true, nextKeySet: false });
    });

    it('reports only the NEXT slot when only NEXT is set', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', 'c'.repeat(64));

      expect(getEncryptionKeySlots()).toEqual({ previousKeySet: false, nextKeySet: true });
    });

    it('treats an empty NEXT as unset, exactly as the NEXT getter does', () => {
      vi.stubEnv('API_KEY_ENCRYPTION_KEY_NEXT', '');

      expect(getEncryptionKeySlots()).toEqual({ previousKeySet: false, nextKeySet: false });
    });
  });

  describe('isValidEncryptedData', () => {
    it('should return true for valid encrypted data', () => {
      const encrypted = encryptApiKey(TEST_API_KEY);

      expect(isValidEncryptedData(encrypted)).toBe(true);
    });

    it('should return false for null', () => {
      expect(isValidEncryptedData(null)).toBe(false);
    });

    it('should return false for undefined', () => {
      expect(isValidEncryptedData(undefined)).toBe(false);
    });

    it('should return false for non-object', () => {
      expect(isValidEncryptedData('string')).toBe(false);
      expect(isValidEncryptedData(123)).toBe(false);
      expect(isValidEncryptedData(true)).toBe(false);
    });

    it('should return false for missing iv', () => {
      expect(isValidEncryptedData({ content: 'abc', tag: 'a'.repeat(32) })).toBe(false);
    });

    it('should return false for missing content', () => {
      expect(isValidEncryptedData({ iv: 'a'.repeat(32), tag: 'a'.repeat(32) })).toBe(false);
    });

    it('should return false for missing tag', () => {
      expect(isValidEncryptedData({ iv: 'a'.repeat(32), content: 'abc' })).toBe(false);
    });

    it('should return false for wrong IV length', () => {
      expect(
        isValidEncryptedData({
          iv: 'a'.repeat(16), // Should be 32
          content: 'abc',
          tag: 'a'.repeat(32),
        })
      ).toBe(false);
    });

    it('should return false for wrong tag length', () => {
      expect(
        isValidEncryptedData({
          iv: 'a'.repeat(32),
          content: 'abc',
          tag: 'a'.repeat(16), // Should be 32
        })
      ).toBe(false);
    });

    it('should return false for non-hex IV', () => {
      expect(
        isValidEncryptedData({
          iv: 'g'.repeat(32), // 'g' is not hex
          content: 'abc',
          tag: 'a'.repeat(32),
        })
      ).toBe(false);
    });

    it('should return false for non-hex tag', () => {
      expect(
        isValidEncryptedData({
          iv: 'a'.repeat(32),
          content: 'abc',
          tag: 'g'.repeat(32), // 'g' is not hex
        })
      ).toBe(false);
    });

    it('should return false for non-hex content', () => {
      expect(
        isValidEncryptedData({
          iv: 'a'.repeat(32),
          content: 'xyz', // not hex
          tag: 'a'.repeat(32),
        })
      ).toBe(false);
    });

    it('should accept uppercase hex', () => {
      expect(
        isValidEncryptedData({
          iv: 'ABCDEF0123456789ABCDEF0123456789',
          content: 'ABCDEF',
          tag: 'ABCDEF0123456789ABCDEF0123456789',
        })
      ).toBe(true);
    });
  });

  describe('round-trip encryption', () => {
    it('should handle multiple sequential encrypt/decrypt cycles', () => {
      for (let i = 0; i < 10; i++) {
        const key = `sk-test-${i}-${Math.random().toString(36)}`;
        const encrypted = encryptApiKey(key);
        const decrypted = decryptApiKey(encrypted);
        expect(decrypted).toBe(key);
      }
    });

    it('should work with all provider API key formats', () => {
      const apiKeys = [
        'sk-1234567890abcdefghijklmnopqrstuvwxyz', // OpenAI format
        'sk-proj-1234567890abcdefghijklmnopqrstuvwxyz', // OpenAI project key
        'sk-or-v1-abcdefghijklmnopqrstuvwxyz1234567890', // OpenRouter format
        'AIzaSyA1234567890abcdefghijklmnopqrstuvwxyz', // Google format
        'sk-ant-api03-1234567890abcdefghijklmnopqrstuvwxyz', // Anthropic format
      ];

      for (const apiKey of apiKeys) {
        const encrypted = encryptApiKey(apiKey);
        const decrypted = decryptApiKey(encrypted);
        expect(decrypted).toBe(apiKey);
      }
    });
  });
});
