import { describe, it, expect } from 'vitest';
import { SHAPES_SESSION_COOKIE_NAME, isShapesAllowedCookieName } from './shapes-import.js';

describe('SHAPES_SESSION_COOKIE_NAME', () => {
  it('is the Better Auth cookie name (case-sensitive, __Secure- prefix, dotted)', () => {
    expect(SHAPES_SESSION_COOKIE_NAME).toBe('__Secure-better-auth.session_token');
  });
});

describe('isShapesAllowedCookieName', () => {
  it('accepts the session cookie name', () => {
    expect(isShapesAllowedCookieName(SHAPES_SESSION_COOKIE_NAME)).toBe(true);
  });

  it('rejects legacy Auth0 cookie names', () => {
    expect(isShapesAllowedCookieName('appSession')).toBe(false);
    expect(isShapesAllowedCookieName('appSession.0')).toBe(false);
    expect(isShapesAllowedCookieName('appSession.1')).toBe(false);
  });

  it('rejects arbitrary analytics / WAF cookie names', () => {
    expect(isShapesAllowedCookieName('_ga')).toBe(false);
    expect(isShapesAllowedCookieName('cf_clearance')).toBe(false);
    expect(isShapesAllowedCookieName('x-datadome')).toBe(false);
  });
});
