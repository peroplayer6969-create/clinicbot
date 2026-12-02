import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { signatureIsValid } from '../src/index';

describe('Meta webhook signature verification', () => {
  const secret = 'test-app-secret';
  const body = Buffer.from(JSON.stringify({ object: 'whatsapp_business_account', entry: [] }));

  it('accepts a correctly signed body', () => {
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(signatureIsValid(secret, body, signature)).toBe(true);
  });

  it('rejects a wrong signature, missing signature, and altered body', () => {
    const signature = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
    expect(signatureIsValid(secret, body, 'sha256=deadbeef')).toBe(false);
    expect(signatureIsValid(secret, body, '')).toBe(false);
    expect(
      signatureIsValid(secret, Buffer.from('{"object":"tampered"}'), signature),
    ).toBe(false);
  });
});
