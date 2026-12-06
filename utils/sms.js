// utils/sms.js — phone OTP via Termii (https://termii.com). Picked over
// Twilio/Africa's Talking because it's priced and built specifically for
// Nigerian numbers (this app's audience — see Paystack in routes/payments.js)
// and gives free signup SMS credit with no card required.
//
// Termii generates and tracks the OTP itself (send-token returns a pinId,
// verify-token checks a pin against it) — we never see or store the raw
// code, only the pinId, which keeps this closer to the password-reset
// pattern in routes/auth.js (store a handle, not a secret) than it might
// look at first.
'use strict';

// Termii's base URL is actually per-account/region, shown on your Termii
// dashboard — api.ng.termii.com is the common Nigeria-region default, but
// override via TERMII_BASE_URL if your dashboard shows something else.
const BASE_URL = (process.env.TERMII_BASE_URL || 'https://api.ng.termii.com').replace(/\/$/, '');
const apiKey   = (process.env.TERMII_API_KEY || '').trim();
const senderId = (process.env.TERMII_SENDER_ID || '').trim();

if (!apiKey || !senderId) {
  console.warn('[sms] TERMII_API_KEY / TERMII_SENDER_ID not set — OTP sends will be skipped (logged only)');
}

// Termii wants international format with no leading "+", e.g. 2348012345678.
// Accepts local Nigerian format (0801...), already-international (234801...
// or +234801...), and leaves anything else alone (best-effort — Termii's own
// API will reject it if it's genuinely invalid).
function normalizeNigerianPhone(raw) {
  const digits = (raw || '').replace(/[^\d]/g, '');
  if (digits.startsWith('234')) return digits;
  if (digits.startsWith('0'))   return '234' + digits.slice(1);
  return digits;
}

/**
 * Sends a 6-digit OTP to a phone number. Never throws — always returns
 * { sent: boolean, pinId?: string, error?: string } so callers can degrade
 * gracefully instead of 500ing the whole request.
 */
async function sendOtp(phoneNumber) {
  if (!apiKey || !senderId) {
    console.warn(`[sms] Skipped OTP send (not configured) — would have texted ${phoneNumber}`);
    return { sent: false, error: 'SMS verification is not configured yet.' };
  }

  try {
    const response = await fetch(`${BASE_URL}/api/sms/otp/send`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        api_key: apiKey,
        message_type: 'NUMERIC',
        to: normalizeNigerianPhone(phoneNumber),
        from: senderId,
        channel: 'generic',
        pin_attempts: 3,
        pin_time_to_live: 10, // minutes
        pin_length: 6,
        pin_placeholder: '< 123456 >',
        message_text: 'Your Sidis verification code is < 123456 >. It expires in 10 minutes.',
      }),
    });
    const data = await response.json();

    if (!response.ok || !data?.pinId) {
      console.error('[sms] Termii send-token rejected:', data);
      return { sent: false, error: data?.message || 'Failed to send verification code.' };
    }

    console.log(`[sms] OTP sent to ${phoneNumber} (pinId: ${data.pinId})`);
    return { sent: true, pinId: data.pinId };
  } catch (err) {
    console.error('[sms] Send failed:', err.message);
    return { sent: false, error: 'Failed to send verification code.' };
  }
}

/**
 * Verifies a user-entered code against the pinId from a prior sendOtp call.
 * Never throws — always returns { verified: boolean, error?: string }.
 * Termii's own pin_attempts (3) caps brute-forcing a single pinId on their
 * side; an expired/wrong/already-used pin all just come back unverified.
 */
async function verifyOtp(pinId, code) {
  if (!apiKey) return { verified: false, error: 'SMS verification is not configured yet.' };
  if (!pinId || !code) return { verified: false, error: 'Missing code.' };

  try {
    const response = await fetch(`${BASE_URL}/api/sms/otp/verify`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ api_key: apiKey, pin_id: pinId, pin: String(code) }),
    });
    const data = await response.json();

    // Termii returns the STRING "True", not a boolean — and documents no
    // specific shape for a failed check, so anything else is treated as
    // not verified rather than matched against an assumed error format.
    if (response.ok && data?.verified === 'True') {
      return { verified: true };
    }
    return { verified: false, error: 'That code is invalid or has expired.' };
  } catch (err) {
    console.error('[sms] Verify failed:', err.message);
    return { verified: false, error: 'Could not check that code. Please try again.' };
  }
}

module.exports = { sendOtp, verifyOtp, normalizeNigerianPhone };
