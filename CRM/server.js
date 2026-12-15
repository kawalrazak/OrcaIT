import express from 'express';
import dotenv from 'dotenv';
import path from 'path';
import { existsSync } from 'fs';
import { fileURLToPath } from 'url';
import { randomUUID } from 'crypto';
import { createLeadsStore } from './leads-db.js';
import { createZellerInvoicesStore } from './zeller-invoices-db.js';
import { createActivityLogger } from './activity-log.js';
import { createKeycloakAdmin } from './keycloak-admin.js';
import { createPasswordStore } from './password-store.js';
import { createEmailSender } from './email.js';
import { createSmsSender } from './sms.js';
import {
  createCheckoutSession,
  parseZellerWebhookEvent,
  verifyZellerWebhookSignature,
} from './zeller.js';

dotenv.config();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const distPath = path.join(__dirname, 'dist');
const dataDir = path.join(__dirname, 'data');
const leadsStore = createLeadsStore({ dataDir });
const zellerInvoicesStore = createZellerInvoicesStore({ dataDir });
const activityLog = createActivityLogger({ dataDir });
const keycloakAdmin = createKeycloakAdmin();
const passwordStore = createPasswordStore({ dataDir });
const emailSender = createEmailSender();
const smsSender = createSmsSender();
const isProduction =
  process.env.NODE_ENV === 'production' ||
  (process.env.NODE_ENV !== 'development' && existsSync(path.join(distPath, 'index.html')));

const app = express();
app.use(
  express.json({
    limit: '1mb',
    verify: (req, _res, buf) => {
      if (req.originalUrl?.startsWith('/api/zeller/webhook')) {
        req.rawBody = buf;
      }
    },
  }),
);

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

let leadsWriteChain = Promise.resolve();

function withLeadsLock(fn) {
  const run = leadsWriteChain.then(fn, fn);
  leadsWriteChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function formatAuDateTime(date = new Date()) {
  return date.toLocaleString('en-AU', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true,
  });
}

function asString(value, fallback = '') {
  return typeof value === 'string' ? value.trim() : fallback;
}

const ACTIVITY_META_KEYS = new Set([
  'performedBy',
  'performedById',
  'performedByName',
  'performedByUsername',
  'deletedBy',
  'leadName',
  'activityAction',
  'activitySummary',
]);

function stripActivityMeta(body = {}) {
  const clean = { ...body };
  for (const key of ACTIVITY_META_KEYS) {
    delete clean[key];
  }
  return clean;
}

function actorFromRequest(body = {}) {
  const performedByName =
    asString(body.performedByName) ||
    asString(body.deletedBy) ||
    asString(body.performedBy) ||
    asString(body.leadUser);
  const performedByUsername = asString(body.performedByUsername);
  const performedById = asString(body.performedById);

  return {
    performedById,
    performedByName,
    performedByUsername,
    deletedBy: performedByName || 'Unknown',
  };
}

function buildLeadFromWebsite(body = {}) {
  const source = asString(body.source || body.webSource, 'website');
  const now = new Date();
  const callDate = now.toISOString().split('T')[0];

  // Book Now shape
  if (body.firstName || body.serviceTitle || source === 'book-now') {
    const firstName = asString(body.firstName);
    const lastName = asString(body.lastName);
    const name = asString(body.name) || `${firstName} ${lastName}`.trim();
    const unit = asString(body.unit);
    const address = asString(body.address);
    const fullAddress = unit ? `${unit}, ${address}` : address;
    const serviceTitle = asString(body.serviceTitle, 'Website booking');
    const helpNeeded = asString(body.helpNeeded || body.issue || body.issueDescription);
    const dateLabel = asString(body.dateLabel);
    const time = asString(body.time);
    const staffName = asString(body.staffName);
    const company = asString(body.company);
    const discountCode = asString(body.discountCode);

    return {
      id: randomUUID(),
      webSource: 'book-now',
      submittedAt: now.toISOString(),
      name,
      phone: asString(body.phone),
      email: asString(body.email) || undefined,
      callDate,
      issueType: serviceTitle.toLowerCase().includes('on-site') ? 'Onsite - Misc' : serviceTitle,
      issueDescription: helpNeeded || serviceTitle,
      address: fullAddress || undefined,
      appointmentDate: [dateLabel, time].filter(Boolean).join(' ') || undefined,
      comment: [
        'Source: Website Book Now',
        serviceTitle && `Service: ${serviceTitle}`,
        dateLabel && `Date: ${dateLabel}`,
        time && `Time: ${time}`,
        staffName && `Staff: ${staffName}`,
        company && `Company: ${company}`,
        discountCode && `Discount: ${discountCode}`,
        typeof body.servicePrice === 'number' && `Price: $${body.servicePrice}`,
      ]
        .filter(Boolean)
        .join(' | '),
      postCode: asString(body.postcode || body.postCode),
      postCodeServiceable: true,
      deviceType: 'Unknown',
      date: formatAuDateTime(now),
      status: 'Not Fixed',
      leadUser: 'Website',
      assignedClientId: '',
      assignedClientName: '',
      technician: staffName || undefined,
      isOnsite: serviceTitle.toLowerCase().includes('on-site') || serviceTitle.toLowerCase().includes('onsite'),
      outcome: 'Appointment Booked',
      sentStatus: 'PENDING',
      sentToCustomer: false,
      sentToTechnician: false,
      raw: body,
    };
  }

  // Chat / callback form shape
  const name = asString(body.name);
  const supportFor = asString(body.supportFor, 'Website enquiry');
  const existingCustomer = asString(body.existingCustomer);
  const preferredContactTime = asString(body.preferredContactTime);
  const suburb = asString(body.suburb || body.address);
  const issue = asString(body.issue || body.issueDescription || body.customerIssue);
  const visitType = asString(body.visitType);
  const isRemote =
    visitType.toLowerCase().startsWith('remote') ||
    visitType.toLowerCase().includes('online');
  const isOnsite =
    visitType.toLowerCase().includes('on-site') ||
    visitType.toLowerCase().includes('onsite') ||
    visitType.toLowerCase().includes('on site');

  return {
    id: randomUUID(),
    webSource:
      source === 'booking-form'
        ? 'booking-form'
        : source === 'facebook'
          ? 'facebook'
          : 'chat',
    submittedAt: now.toISOString(),
    name,
    phone: asString(body.phone),
    email: asString(body.email) || undefined,
    callDate,
    issueType: supportFor || 'Computer/Laptop',
    issueDescription: issue || 'Website enquiry',
    address: suburb || (isRemote ? 'Remote support' : undefined),
    comment: [
      `Source: ${
        source === 'facebook'
          ? 'Facebook Messenger'
          : source === 'booking-form'
            ? 'Website callback form'
            : 'Website chat'
      }`,
      supportFor && `Support for: ${supportFor}`,
      visitType && `Visit type: ${visitType}`,
      existingCustomer && `Existing customer: ${existingCustomer}`,
      preferredContactTime && `Preferred contact: ${preferredContactTime}`,
    ]
      .filter(Boolean)
      .join(' | '),
    postCode: asString(body.postCode || body.postcode),
    postCodeServiceable: true,
    deviceType: 'Unknown',
    date: formatAuDateTime(now),
    status: 'Not Fixed',
    leadUser: 'Website',
    assignedClientId: '',
    assignedClientName: '',
    isOnsite: isOnsite && !isRemote,
    outcome: '',
    sentStatus: 'PENDING',
    sentToCustomer: false,
    sentToTechnician: false,
    preferredContactTime: preferredContactTime || undefined,
    suburb: suburb || undefined,
    raw: body,
  };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    mode: isProduction ? 'production' : 'development',
    storage: 'sqlite',
    csv: path.basename(leadsStore.paths.csvPath),
    sms: {
      provider: smsSender.provider,
      sender: smsSender.sender,
      configured: smsSender.isConfigured(),
      mock: smsSender.mockMode,
    },
  });
});

app.get('/api/sms/status', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const status = await smsSender.getAccountStatus();
    return res.json(status);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to check SMS status.';
    return res.status(error?.status || 502).json({ ok: false, error: message });
  }
});

app.get('/api/activity', async (req, res) => {
  try {
    const limit = Number(req.query.limit) || 200;
    const entries = await activityLog.read({ limit });
    res.json({ ok: true, entries });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load activity log.';
    res.status(500).json({ ok: false, error: message });
  }
});

async function requireSignedIn(req, res) {
  try {
    const actor = await keycloakAdmin.verifySignedIn(req.headers.authorization);
    if (!actor) {
      res.status(401).json({ ok: false, error: 'Sign-in is required.' });
      return null;
    }
    return actor;
  } catch (error) {
    const status = error.status || 502;
    res.status(status).json({ ok: false, error: error.message || 'Keycloak is unavailable.' });
    return null;
  }
}

async function requireAdmin(req, res) {
  try {
    const actor = await keycloakAdmin.verifyAdministrator(req.headers.authorization);
    if (!actor) {
      res.status(401).json({ ok: false, error: 'Administrator sign-in is required.' });
      return null;
    }
    return actor;
  } catch (error) {
    const status = error.status || 502;
    res.status(status).json({ ok: false, error: error.message || 'Keycloak is unavailable.' });
    return null;
  }
}

function sendKeycloakError(res, error, fallback) {
  const status = error.status || 500;
  res.status(status).json({ ok: false, error: error.message || fallback });
}

app.get('/api/staff', async (req, res) => {
  const actor = await requireSignedIn(req, res);
  if (!actor) return;
  try {
    const users = await keycloakAdmin.listUsers();
    res.json({ ok: true, users });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not load staff directory.');
  }
});

app.get('/api/users', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const users = await keycloakAdmin.listUsers();
    const stored = await passwordStore.ids();
    res.json({
      ok: true,
      users: users.map((user) => ({ ...user, passwordOnFile: stored.has(user.id) })),
    });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not load users.');
  }
});

app.post('/api/users', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const user = await keycloakAdmin.createUser(req.body || {});
    await passwordStore.set(user.id, String(req.body?.password || ''));
    await activityLog.log({
      action: 'user.create',
      success: true,
      accountName: user.name,
      accountId: user.id,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} created user "${user.name}" (@${user.username}) as ${user.role}.`,
    });
    res.status(201).json({ ok: true, user });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not create the user.');
  }
});

app.put('/api/users/:id/role', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  if (req.params.id === actor.id) {
    return res.status(400).json({ ok: false, error: 'You cannot change your own role.' });
  }
  try {
    await keycloakAdmin.setRole(req.params.id, req.body?.role);
    await activityLog.log({
      action: 'user.role_update',
      success: true,
      accountId: req.params.id,
      accountName: asString(req.body?.name) || req.params.id,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} changed ${asString(req.body?.name) || 'a user'} to ${asString(req.body?.role)}.`,
    });
    res.json({ ok: true });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not update the role.');
  }
});

app.put('/api/users/:id', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const user = await keycloakAdmin.updateUser(req.params.id, req.body || {});
    await activityLog.log({
      action: 'user.update',
      success: true,
      accountName: user.name,
      accountId: user.id,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} updated details for "${user.name}" (@${user.username}).`,
    });
    res.json({ ok: true, user });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not update the user.');
  }
});

app.get('/api/users/:id/password', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const password = await passwordStore.get(req.params.id);
    if (!password) {
      return res.status(404).json({
        ok: false,
        error: 'This password is not on file yet. Save a new password, then the eye can show it.',
      });
    }
    res.json({ ok: true, password });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not show the password.');
  }
});

app.put('/api/users/:id/password', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    await keycloakAdmin.resetPassword(req.params.id, req.body?.password);
    await passwordStore.set(req.params.id, String(req.body?.password || ''));
    await activityLog.log({
      action: 'user.password_reset',
      success: true,
      accountId: req.params.id,
      accountName: asString(req.body?.name) || req.params.id,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} reset the password for ${asString(req.body?.name) || 'a user'}.`,
    });
    res.json({ ok: true });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not reset the password.');
  }
});

app.post('/api/users/:id/password-email', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  try {
    const users = await keycloakAdmin.listUsers();
    const account = users.find((user) => user.id === req.params.id);
    if (!account) return res.status(404).json({ ok: false, error: 'User was not found.' });
    if (!account.email) {
      return res.status(400).json({ ok: false, error: 'Add an email address before sending a password reset.' });
    }
    const password = await keycloakAdmin.assignGeneratedPassword(req.params.id);
    await passwordStore.set(req.params.id, password);
    try {
      await emailSender.sendMail({
        to: account.email,
        subject: 'Your ORCA IT CRM password',
        text: [
          `Hello ${account.name},`,
          '',
          'An administrator set a new password for your ORCA IT CRM account.',
          '',
          `Username: ${account.username}`,
          `Password: ${password}`,
          '',
          'Sign in at https://crm.orcait.com.au/login',
          '',
          'ORCA IT',
        ].join('\n'),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Email could not be sent.';
      return res.status(502).json({
        ok: false,
        error: `The password was changed, but the email could not be sent. ${message}`,
        password,
      });
    }
    await activityLog.log({
      action: 'user.password_email',
      success: true,
      accountId: account.id,
      accountName: account.name,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} emailed a new password to ${account.name}.`,
    });
    res.json({ ok: true, password });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not email a password reset.');
  }
});

app.delete('/api/users/:id', async (req, res) => {
  const actor = await requireAdmin(req, res);
  if (!actor) return;
  if (req.params.id === actor.id) {
    return res.status(400).json({ ok: false, error: 'You cannot delete your own account.' });
  }
  try {
    await keycloakAdmin.deleteUser(req.params.id);
    await passwordStore.remove(req.params.id);
    await activityLog.log({
      action: 'user.delete',
      success: true,
      accountId: req.params.id,
      accountName: asString(req.query.name) || req.params.id,
      performedById: actor.id,
      performedByName: actor.name,
      performedByUsername: actor.username,
      summary: `${actor.name || actor.username} deleted user ${asString(req.query.name) || req.params.id}.`,
    });
    res.json({ ok: true });
  } catch (error) {
    sendKeycloakError(res, error, 'Could not delete the user.');
  }
});

app.get('/api/leads', async (_req, res) => {
  try {
    const leads = leadsStore.getAllLeads();
    res.json({ ok: true, leads });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load leads.';
    res.status(500).json({ ok: false, error: message });
  }
});

app.post('/api/leads', async (req, res) => {
  try {
    const body = req.body || {};

    if (asString(body.website)) {
      return res.json({ ok: true, ignored: true });
    }

    const name = asString(body.name) || `${asString(body.firstName)} ${asString(body.lastName)}`.trim();
    const phone = asString(body.phone);

    if (!name || !phone) {
      return res.status(400).json({ ok: false, error: 'Name and phone are required.' });
    }

    const lead = buildLeadFromWebsite(body);
    await withLeadsLock(async () => {
      await leadsStore.insertLead(lead);
    });

    await activityLog.log({
      action: 'lead.create.website',
      success: true,
      leadId: lead.id,
      leadName: lead.name,
      accountName: lead.name,
      accountId: lead.id,
      source: lead.webSource || 'website',
      performedByName: 'Website',
      performedByUsername: 'website',
    });

    return res.status(201).json({ ok: true, lead });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save lead.';
    return res.status(500).json({ ok: false, error: message });
  }
});

/** Full CRM lead document — used for Add Lead + migrating browser localStorage leads into SQLite. */
app.post('/api/leads/crm', async (req, res) => {
  try {
    const body = req.body || {};
    const actor = actorFromRequest(body);
    const id = asString(body.id);
    const name = asString(body.name);
    const phone = asString(body.phone);

    if (!id || !name || !phone) {
      return res.status(400).json({ ok: false, error: 'id, name, and phone are required.' });
    }

    const lead = {
      ...stripActivityMeta(body),
      id,
      name,
      phone,
      submittedAt: asString(body.submittedAt) || new Date().toISOString(),
    };

    const saved = await withLeadsLock(async () => leadsStore.upsertLead(lead));
    if (saved?.skipped) {
      await activityLog.log({
        action: 'lead.create.crm',
        success: false,
        leadId: id,
        leadName: name,
        accountName: name,
        accountId: id,
        error: 'Lead was deleted and cannot be restored.',
        ...actor,
      });
      return res.status(410).json({ ok: false, error: 'Lead was deleted and cannot be restored.', deleted: true });
    }

    await activityLog.log({
      action: 'lead.create.crm',
      success: true,
      leadId: saved.id,
      leadName: saved.name,
      accountName: saved.name,
      accountId: saved.id,
      leadUser: saved.leadUser || actor.performedByName || '',
      status: saved.status,
      outcome: saved.outcome,
      ...actor,
      performedByName: actor.performedByName || saved.leadUser || 'Unknown',
    });

    return res.status(201).json({ ok: true, lead: saved });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to save CRM lead.';
    return res.status(500).json({ ok: false, error: message });
  }
});

app.post('/api/leads/sync', async (req, res) => {
  try {
    const incoming = Array.isArray(req.body?.leads) ? req.body.leads : [];
    await withLeadsLock(async () => {
      for (const item of incoming) {
        const id = asString(item?.id);
        const name = asString(item?.name);
        const phone = asString(item?.phone);
        if (!id || !name || !phone) continue;
        await leadsStore.upsertLead({
          ...stripActivityMeta(item),
          id,
          name,
          phone,
          submittedAt: asString(item.submittedAt) || new Date().toISOString(),
        });
      }
    });

    const leads = leadsStore.getAllLeads();
    return res.json({ ok: true, leads, synced: incoming.length });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to sync leads.';
    return res.status(500).json({ ok: false, error: message });
  }
});

app.put('/api/leads/:id', async (req, res) => {
  try {
    const updates = req.body || {};
    const actor = actorFromRequest(updates);
    const lead = await withLeadsLock(async () => {
      const { id: _id, ...safeUpdates } = stripActivityMeta(updates);
      return leadsStore.updateLead(req.params.id, safeUpdates);
    });

    if (!lead) {
      await activityLog.log({
        action: 'lead.update',
        success: false,
        leadId: req.params.id,
        accountId: req.params.id,
        error: 'Lead not found.',
        ...actor,
      });
      return res.status(404).json({ ok: false, error: 'Lead not found.' });
    }

    await activityLog.log({
      action: 'lead.update',
      success: true,
      leadId: lead.id,
      leadName: lead.name,
      accountName: lead.name,
      accountId: lead.id,
      status: lead.status,
      outcome: lead.outcome,
      ...actor,
      performedByName: actor.performedByName || lead.leadUser || 'Unknown',
    });

    return res.json({ ok: true, lead });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to update lead.';
    await activityLog.log({
      action: 'lead.update',
      success: false,
      leadId: req.params.id,
      accountId: req.params.id,
      error: message,
      ...actorFromRequest(req.body || {}),
    });
    return res.status(500).json({ ok: false, error: message });
  }
});

app.delete('/api/leads/:id', async (req, res) => {
  try {
    const body = req.body || {};
    const actor = actorFromRequest(body);
    const leadName = asString(body.leadName) || asString(body.accountName);

    await withLeadsLock(async () => leadsStore.deleteLead(req.params.id));

    await activityLog.log({
      action: 'lead.delete',
      success: true,
      leadId: req.params.id,
      leadName,
      accountName: leadName,
      accountId: req.params.id,
      ...actor,
    });

    return res.json({ ok: true, deleted: true, id: req.params.id });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to delete lead.';
    await activityLog.log({
      action: 'lead.delete',
      success: false,
      leadId: req.params.id,
      accountId: req.params.id,
      error: message,
      ...actorFromRequest(req.body || {}),
    });
    return res.status(500).json({ ok: false, error: message });
  }
});

app.post('/api/send-sms', async (req, res) => {
  const { to, message, leadId, leadName, performedByName, target } = req.body || {};

  if (!to || !message) {
    return res.status(400).json({ success: false, error: 'Recipient and message are required.' });
  }

  const normalizedTarget = asString(target).toLowerCase();
  const action =
    normalizedTarget === 'invoice'
      ? 'invoice.sms'
      : normalizedTarget === 'technician'
        ? 'technician.sms'
        : normalizedTarget === 'customer' || normalizedTarget === 'quote'
          ? 'quote.sms'
          : 'sms.send';
  const customRef = leadId ? `${asString(leadId)}:${normalizedTarget || 'sms'}` : undefined;
  const actorName = asString(performedByName) || 'Unknown';

  try {
    const result = await smsSender.sendSms({ to, message, customRef });
    await activityLog.log({
      action,
      success: true,
      leadId: asString(leadId),
      leadName: asString(leadName),
      accountName: asString(leadName),
      performedByName: actorName,
      source: result.provider,
      sender: result.sender,
      messageId: result.messageId || '',
      cost: result.cost,
      summary: `${actorName} sent ${normalizedTarget || 'SMS'} message to ${asString(to)} via ${result.sender}${result.mock ? ' (mock)' : ''}`,
    });
    return res.json(result);
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : 'Unable to send SMS.';
    const status = error?.status || 500;
    await activityLog.log({
      action,
      success: false,
      leadId: asString(leadId),
      leadName: asString(leadName),
      accountName: asString(leadName),
      performedByName: actorName,
      source: smsSender.provider,
      sender: smsSender.sender,
      error: errMessage,
    });
    return res.status(status).json({ success: false, error: errMessage });
  }
});

app.post('/api/send-email', async (req, res) => {
  const { to, subject, text, html, leadId, leadName, performedByName } = req.body || {};

  try {
    const result = await emailSender.sendMail({ to, subject, text, html });
    await activityLog.log({
      action: 'invoice.email',
      success: true,
      leadId: asString(leadId),
      leadName: asString(leadName),
      accountName: asString(leadName),
      performedByName: asString(performedByName) || 'Unknown',
      source: 'smtp',
      summary: `${asString(performedByName) || 'Unknown'} emailed invoice to ${asString(to)}`,
    });
    return res.json(result);
  } catch (error) {
    const errMessage = error instanceof Error ? error.message : 'Unable to send email.';
    const status = error?.status || 500;
    await activityLog.log({
      action: 'invoice.email',
      success: false,
      leadId: asString(leadId),
      leadName: asString(leadName),
      accountName: asString(leadName),
      performedByName: asString(performedByName) || 'Unknown',
      error: errMessage,
    });
    return res.status(status).json({ success: false, error: errMessage });
  }
});

function invoiceAmountDollars(body = {}) {
  const direct = Number(body.amount);
  if (Number.isFinite(direct) && direct > 0) return direct;
  return 0;
}

app.post('/api/zeller/checkout-session', async (req, res) => {
  try {
    const body = req.body || {};
    const leadId = asString(body.leadId);
    const amountDollars = invoiceAmountDollars(body);
    const customerName = asString(body.customerName);
    const customerPhone = asString(body.customerPhone);
    const customerEmail = asString(body.customerEmail);
    const description = asString(body.description);

    if (!leadId) {
      return res.status(400).json({ ok: false, error: 'leadId is required.' });
    }
    if (amountDollars <= 0) {
      return res.status(400).json({ ok: false, error: 'A valid invoice amount is required.' });
    }

    const referenceId =
      asString(body.referenceId) ||
      `INV-${leadId.slice(0, 8).toUpperCase()}-${Date.now().toString(36).toUpperCase()}`;

    const session = await createCheckoutSession({
      amountDollars,
      referenceId,
      description: description || `Orca IT invoice for ${customerName || 'customer'}`,
      customer: {
        name: customerName,
        phone: customerPhone,
        email: customerEmail,
      },
      metadata: { lead_id: leadId },
    });

    if (!session.ok) {
      return res.status(502).json({ ok: false, error: session.error, raw: session.raw });
    }

    const invoiceRecord = {
      id: randomUUID(),
      leadId,
      referenceId: session.referenceId,
      sessionId: session.sessionId,
      amountCents: session.amountCents,
      currency: session.currency,
      paymentUrl: session.paymentUrl,
      status: 'pending',
      customerName,
      customerPhone,
      customerEmail,
      createdAt: new Date().toISOString(),
      payload: session.raw,
    };

    zellerInvoicesStore.insertInvoice(invoiceRecord);

    return res.json({
      ok: true,
      mock: Boolean(session.mock),
      invoice: {
        id: invoiceRecord.id,
        leadId,
        referenceId: session.referenceId,
        sessionId: session.sessionId,
        amountCents: session.amountCents,
        amountDollars: session.amountCents / 100,
        currency: session.currency,
        paymentUrl: session.paymentUrl,
        status: 'pending',
      },
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to create Zeller checkout session.';
    return res.status(500).json({ ok: false, error: message });
  }
});

app.get('/api/zeller/invoices', (req, res) => {
  try {
    const leadIds = String(req.query.leadIds || '')
      .split(',')
      .map((id) => id.trim())
      .filter(Boolean);
    const invoices = zellerInvoicesStore.listByLeadIds(leadIds);
    return res.json({ ok: true, invoices });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Unable to load invoices.';
    return res.status(500).json({ ok: false, error: message });
  }
});

app.post('/api/zeller/webhook', async (req, res) => {
  try {
    const signature =
      req.headers['x-zeller-signature'] ||
      req.headers['x-webhook-signature'] ||
      req.headers['stripe-signature'];

    const rawBody = req.rawBody || Buffer.from(JSON.stringify(req.body || {}));
    if (!verifyZellerWebhookSignature(rawBody, signature)) {
      return res.status(401).json({ ok: false, error: 'Invalid webhook signature.' });
    }

    const event = parseZellerWebhookEvent(req.body || {});
    if (!event.succeeded) {
      return res.json({ ok: true, ignored: true, type: event.type });
    }

    const paid = zellerInvoicesStore.markPaid({
      referenceId: event.referenceId,
      sessionId: event.sessionId,
      payload: event.raw,
    });

    if (!paid) {
      return res.status(404).json({
        ok: false,
        error: 'No matching invoice for this payment event.',
        referenceId: event.referenceId,
        sessionId: event.sessionId,
      });
    }

    // Best-effort: if this lead exists in website SQLite store, mark invoice paid there too.
    await withLeadsLock(async () => {
      await leadsStore.updateLead(paid.leadId, {
        invoiceStatus: 'paid',
        invoicePaidAt: paid.paidAt,
        zellerReferenceId: paid.referenceId,
        zellerPaymentUrl: paid.paymentUrl,
        sentInvoice: true,
      });
    }).catch(() => undefined);

    return res.json({
      ok: true,
      paid: true,
      leadId: paid.leadId,
      referenceId: paid.referenceId,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Webhook processing failed.';
    return res.status(500).json({ ok: false, error: message });
  }
});

if (isProduction) {
  app.use(express.static(distPath));

  app.get(/^\/(?!api).*/, (_req, res) => {
    res.sendFile(path.join(distPath, 'index.html'));
  });
}

const port = Number(process.env.PORT || 3001);

await leadsStore.init();
await zellerInvoicesStore.init();
console.log(`[leads-db] SQLite: ${leadsStore.paths.dbPath}`);
console.log(`[leads-db] CSV export: ${leadsStore.paths.csvPath}`);
console.log(`[zeller] invoices: ${zellerInvoicesStore.paths.dbPath}`);
console.log(`[activity] log: ${activityLog.paths.logPath}`);
console.log(
  `[email] from=${emailSender.from} configured=${emailSender.isConfigured()} mock=${emailSender.mockMode}`,
);
console.log(
  `[sms] provider=${smsSender.provider} sender="${smsSender.sender}" configured=${smsSender.isConfigured()} mock=${smsSender.mockMode}`,
);

keycloakAdmin
  .ensurePhoneProfileAttribute()
  .then((ok) => {
    if (ok) console.log('[keycloak] user profile "phone" attribute ready');
  })
  .catch((err) => {
    console.warn(`[keycloak] could not verify "phone" profile attribute on startup: ${err.message}`);
  });

app.listen(port, '0.0.0.0', () => {
  console.log(`CareIT CRM server running on http://0.0.0.0:${port}`);
  if (isProduction) {
    console.log('Serving production build from /dist');
  } else {
    console.log('API only — run "npm run dev" separately for the frontend');
  }
});
