import { randomUUID } from 'crypto';
import twilio from 'twilio';

const DEFAULT_BASE_URL = 'https://api.mobilemessage.com.au';
const DEFAULT_SENDER = 'ORCA IT';

export function formatMobileMessageNumber(value) {
  const digits = String(value || '').replace(/[^\d]/g, '');
  if (/^614\d{8}$/.test(digits)) return digits;
  if (/^04\d{8}$/.test(digits)) return `61${digits.slice(1)}`;
  if (/^4\d{8}$/.test(digits)) return `61${digits}`;
  return '';
}

function sanitizeForGsm(text) {
  return String(text || '')
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, '-')
    .replace(/\u2026/g, '...')
    .replace(/\u00A0/g, ' ')
    .trim();
}

export function createSmsSender() {
  const mmUsername = (process.env.MOBILE_MESSAGE_USERNAME || '').trim();
  const mmPassword = (process.env.MOBILE_MESSAGE_PASSWORD || '').trim();
  const mmSender = (process.env.MOBILE_MESSAGE_SENDER || DEFAULT_SENDER).trim();
  const mmBaseUrl = (process.env.MOBILE_MESSAGE_BASE_URL || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const enableUnicode = process.env.MOBILE_MESSAGE_ENABLE_UNICODE !== 'false';

  const twilioSid = (process.env.TWILIO_ACCOUNT_SID || '').trim();
  const twilioToken = (process.env.TWILIO_AUTH_TOKEN || '').trim();
  const twilioFrom = (process.env.TWILIO_PHONE_NUMBER || process.env.TWILIO_FROM_NUMBER || '').trim();

  const forcedProvider = (process.env.SMS_PROVIDER || '').trim().toLowerCase();
  const mockMode = process.env.SMS_MOCK_MODE === 'true' || process.env.TWILIO_MOCK_MODE === 'true';

  function mobileMessageConfigured() {
    return Boolean(mmUsername && mmPassword && mmSender);
  }

  function twilioConfigured() {
    return Boolean(twilioSid && twilioToken && twilioFrom);
  }

  function activeProvider() {
    if (forcedProvider === 'twilio') return 'twilio';
    if (forcedProvider === 'mobile_message' || forcedProvider === 'mobilemessage') {
      return 'mobile_message';
    }
    if (mobileMessageConfigured()) return 'mobile_message';
    if (twilioConfigured()) return 'twilio';
    return 'mobile_message';
  }

  const provider = activeProvider();
  const sender = provider === 'twilio' ? twilioFrom : mmSender;

  function isConfigured() {
    return provider === 'twilio' ? twilioConfigured() : mobileMessageConfigured();
  }

  function mmAuthHeader() {
    return `Basic ${Buffer.from(`${mmUsername}:${mmPassword}`).toString('base64')}`;
  }

  async function sendViaMobileMessage({ to, message, customRef, senderOverride }) {
    const formattedTo = formatMobileMessageNumber(to);
    if (!formattedTo) {
      const error = new Error(
        'Invalid Australian mobile number. Use an 04xx or +614xx mobile number.',
      );
      error.status = 400;
      throw error;
    }

    const activeSender = (senderOverride || mmSender).trim();
    const bodyText = enableUnicode ? String(message).trim() : sanitizeForGsm(message);
    if (!bodyText) {
      const error = new Error('Message content cannot be empty.');
      error.status = 400;
      throw error;
    }

    const msgPayload = {
      to: formattedTo,
      message: bodyText,
      sender: activeSender,
    };
    if (customRef) {
      msgPayload.custom_ref = String(customRef).slice(0, 255);
    }

    const response = await fetch(`${mmBaseUrl}/v1/messages`, {
      method: 'POST',
      headers: {
        Authorization: mmAuthHeader(),
        'Content-Type': 'application/json',
        'Idempotency-Key': randomUUID(),
      },
      body: JSON.stringify({
        enable_unicode: enableUnicode,
        messages: [msgPayload],
      }),
      signal: AbortSignal.timeout(15000),
    });

    const rawText = await response.text();
    let data = {};
    try {
      data = rawText ? JSON.parse(rawText) : {};
    } catch {
      data = { error: rawText || `Unexpected Mobile Message response (HTTP ${response.status}).` };
    }

    if (!response.ok) {
      const errMsg =
        data.error ||
        data.message ||
        `Mobile Message API request failed (HTTP ${response.status}).`;
      const error = new Error(errMsg);
      error.status = response.status === 401 || response.status === 403 ? 502 : response.status;
      throw error;
    }

    const first = Array.isArray(data.results) ? data.results[0] : null;
    if (!first || first.status !== 'success') {
      const reason =
        first?.error ||
        (first?.status === 'blocked'
          ? 'This recipient has unsubscribed and cannot receive SMS messages.'
          : 'Mobile Message did not accept the SMS.');
      const error = new Error(reason);
      error.status = first?.status === 'blocked' ? 400 : 502;
      throw error;
    }

    return {
      success: true,
      mock: false,
      provider: 'mobile_message',
      sender: first.sender || activeSender,
      to: first.to || formattedTo,
      messageId: first.message_id || '',
      sid: first.message_id || '',
      cost: first.cost ?? data.total_cost ?? null,
      encoding: first.encoding || null,
    };
  }

  async function sendViaTwilio({ to, message }) {
    const client = twilio(twilioSid, twilioToken);
    const result = await client.messages.create({
      body: String(message).trim(),
      from: twilioFrom,
      to,
    });
    return {
      success: true,
      mock: false,
      provider: 'twilio',
      sender: twilioFrom,
      to,
      messageId: result.sid,
      sid: result.sid,
      cost: null,
      encoding: null,
    };
  }

  async function sendSms({ to, message, customRef, sender: senderOverride } = {}) {
    if (!to || !String(message || '').trim()) {
      const error = new Error('Recipient and message are required.');
      error.status = 400;
      throw error;
    }

    if (!isConfigured()) {
      if (mockMode) {
        const activeSender = (senderOverride || sender || DEFAULT_SENDER).trim();
        console.log(`[sms] mock send provider=${provider} sender="${activeSender}" to=${to}`);
        return {
          success: true,
          mock: true,
          provider,
          sender: activeSender,
          to,
          message: 'SMS simulated successfully in mock mode.',
        };
      }

      const error = new Error(
        provider === 'twilio'
          ? 'SMS is not configured. Set TWILIO_ACCOUNT_SID, TWILIO_AUTH_TOKEN, and TWILIO_PHONE_NUMBER in CRM/.env'
          : 'SMS is not configured. Set MOBILE_MESSAGE_USERNAME, MOBILE_MESSAGE_PASSWORD, and MOBILE_MESSAGE_SENDER in CRM/.env',
      );
      error.status = 500;
      throw error;
    }

    if (provider === 'twilio') {
      return sendViaTwilio({ to, message });
    }

    return sendViaMobileMessage({ to, message, customRef, senderOverride });
  }

  async function getAccountStatus() {
    if (provider !== 'mobile_message' || !mobileMessageConfigured()) {
      return {
        ok: true,
        provider,
        sender,
        configured: isConfigured(),
        mock: mockMode,
      };
    }

    const headers = { Authorization: mmAuthHeader() };
    const [accountRes, sendersRes] = await Promise.all([
      fetch(`${mmBaseUrl}/v1/account`, { headers, signal: AbortSignal.timeout(10000) }),
      fetch(`${mmBaseUrl}/v1/senders`, { headers, signal: AbortSignal.timeout(10000) }),
    ]);

    const account = await accountRes.json().catch(() => ({}));
    const sendersData = await sendersRes.json().catch(() => ({}));

    if (!accountRes.ok) {
      const error = new Error(
        account.error || `Mobile Message account check failed (HTTP ${accountRes.status}).`,
      );
      error.status = 502;
      throw error;
    }

    const senders = Array.isArray(sendersData.results) ? sendersData.results : [];
    const senderApproved = senders.some((entry) => entry.sender === mmSender);

    return {
      ok: true,
      provider: 'mobile_message',
      sender: mmSender,
      senderApproved,
      configured: true,
      mock: false,
      creditBalance: account.credit_balance ?? null,
      creditPrice: account.credit_price ?? null,
      senders,
    };
  }

  return {
    sendSms,
    getAccountStatus,
    isConfigured,
    provider,
    sender,
    mockMode,
  };
}
