require('dotenv').config();

const express = require('express');
const path = require('path');
const crypto = require('node:crypto');
const { MongoClient } = require('mongodb');

const app = express();
const port = Number(process.env.PORT || 3000);
const mongoUri = process.env.MONGODB_URI;
const databaseName = process.env.MONGODB_DATABASE || 'onchainfestival';
const statsToken = process.env.STATS_TOKEN;
const frontdeskApiKey = process.env.FRONTDESK_SECRET_KEY || process.env.FRONTDESK_API_KEY;
const frontdeskEventSlug = process.env.FRONTDESK_EVENT_SLUG;
const frontdeskWebhookSecret = process.env.FRONTDESK_WEBHOOK_SECRET;
const frontdeskBaseUrl = 'https://api.frontdesk.africa/v1/store';
const staticRoot = __dirname;
const referralClaimOpensAt = new Date(process.env.REFERRAL_CLAIM_OPENS_AT || '2026-12-07T00:00:00+01:00');
const referralAttributionWindowMs = 30 * 24 * 60 * 60 * 1000;

if (!mongoUri) {
  throw new Error('MONGODB_URI is required');
}

const mongoClient = new MongoClient(mongoUri, {
  maxPoolSize: 20,
  minPoolSize: 2,
  serverSelectionTimeoutMS: 5000
});
let events;
let ticketContacts;
let referrals;
let referralVisits;
let referralAttributions;
let ticketSales;
let referralClaims;

const rateBuckets = new Map();
function rateLimit(request, response, next) {
  const address = request.ip || 'unknown';
  const now = Date.now();
  const bucket = rateBuckets.get(address);
  if (!bucket || now - bucket.startedAt >= 60_000) {
    rateBuckets.set(address, { startedAt: now, count: 1 });
    return next();
  }
  if (bucket.count >= 120) return response.status(429).end();
  bucket.count += 1;
  next();
}

function getCountryCode(request) {
  const country = request.get('x-vercel-ip-country') || request.get('cf-ipcountry');
  return typeof country === 'string' && /^[a-z]{2}$/i.test(country) && country.toUpperCase() !== 'XX'
    ? country.toUpperCase()
    : null;
}

function hasValidStatsToken(request) {
  return Boolean(statsToken && request.get('x-stats-token') === statsToken);
}

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use(express.json({
  limit: '4kb',
  type: 'application/json',
  verify(request, response, buffer) {
    request.rawBody = buffer;
  }
}));

let databaseReady;
async function initializeDatabase() {
  await mongoClient.connect();
  const database = mongoClient.db(databaseName);
  events = database.collection('events');
  ticketContacts = database.collection('ticketContacts');
  referrals = database.collection('referrals');
  referralVisits = database.collection('referralVisits');
  referralAttributions = database.collection('referralAttributions');
  ticketSales = database.collection('ticketSales');
  referralClaims = database.collection('referralClaims');
  await Promise.all([
    events.createIndex({ createdAt: -1 }),
    events.createIndex({ eventType: 1, createdAt: -1 }),
    ticketContacts.createIndex({ flowId: 1 }, { unique: true }),
    ticketContacts.createIndex({ updatedAt: -1 }),
    referrals.createIndex({ email: 1 }, { unique: true }),
    referrals.createIndex({ code: 1 }, { unique: true }),
    referralVisits.createIndex({ code: 1, visitorId: 1 }, { unique: true }),
    referralAttributions.createIndex({ email: 1, createdAt: -1 }),
    referralAttributions.createIndex({ expiresAt: 1 }, { expireAfterSeconds: 0 }),
    ticketSales.createIndex({ orderRef: 1 }, { unique: true }),
    ticketSales.createIndex({ referralCode: 1, createdAt: -1 }),
    ticketSales.createIndex({ email: 1 }),
    referralClaims.createIndex({ code: 1, activeClaim: 1 }, {
      unique: true,
      partialFilterExpression: { activeClaim: true }
    }),
    referralClaims.createIndex({ createdAt: -1 })
  ]);
}

function ensureDatabase(request, response, next) {
  connectDatabase().then(() => next()).catch((error) => {
    console.error('Database connection failed:', error.message);
    response.status(503).json({ error: 'Tracking service unavailable' });
  });
}

async function connectDatabase() {
  if (!databaseReady) {
    databaseReady = initializeDatabase();
  }
  try {
    await databaseReady;
  } catch (error) {
    databaseReady = undefined;
    throw error;
  }
}

function requireFrontdeskConfiguration(response) {
  if (!frontdeskApiKey || !frontdeskEventSlug || frontdeskApiKey.startsWith('fd_pk_')) {
    response.status(503).json({
      error: 'Frontdesk checkout is not configured. Set FRONTDESK_SECRET_KEY and FRONTDESK_EVENT_SLUG.'
    });
    return false;
  }
  return true;
}

async function frontdeskRequest(url, options = {}) {
  const frontdeskResponse = await fetch(`${frontdeskBaseUrl}${url}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${frontdeskApiKey}`,
      'Content-Type': 'application/json',
      ...options.headers
    }
  });
  const body = await frontdeskResponse.json().catch(() => ({}));
  if (!frontdeskResponse.ok) {
    const error = new Error(body?.error?.message || 'Frontdesk request failed');
    error.status = frontdeskResponse.status;
    error.body = body;
    throw error;
  }
  return body;
}

function getWebhookObjects(event) {
  const objects = [];
  const pending = [{ value: event, depth: 0 }];
  const seen = new Set();
  const nestedKeys = ['data', 'payload', 'order', 'payment', 'customer', 'buyer', 'contact', 'attendee'];
  while (pending.length) {
    const { value, depth } = pending.shift();
    if (!value || typeof value !== 'object' || Array.isArray(value) || seen.has(value)) continue;
    seen.add(value);
    objects.push(value);
    if (depth >= 3) continue;
    nestedKeys.forEach(key => {
      if (value[key] && typeof value[key] === 'object') {
        pending.push({ value: value[key], depth: depth + 1 });
      }
    });
  }
  return objects;
}

function firstString(objects, keys) {
  for (const object of objects) {
    for (const key of keys) {
      const value = object[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

function normalizePaidTicketEvent(event) {
  const objects = getWebhookObjects(event);
  const eventName = firstString([event], ['type', 'event', 'name']).toLowerCase();
  const statuses = objects.map(object => object.status).filter(value => typeof value === 'string').join(' ').toLowerCase();
  const paidEvent = /paid|succeed|success|complete|confirmed|ticket\.(issued|purchased)|order\.fulfilled/.test(eventName);
  const paidStatus = /paid|succeed|success|complete|confirmed/.test(statuses);
  if (/refund|cancel|fail|declin|expired/.test(`${eventName} ${statuses}`) || (!paidEvent && !paidStatus)) {
    return null;
  }

  const email = firstString(objects, ['email']).toLowerCase();
  const orderRef = firstString(objects, ['orderRef', 'orderId', 'checkoutRef', 'paymentRef', 'reference'])
    || firstString(objects.slice(1), ['id'])
    || firstString([event], ['id']);
  const currency = firstString(objects, ['currency']).toUpperCase() || 'NGN';
  const minorAmountKeys = ['paidAmountMinor', 'amountPaidMinor', 'totalAmountMinor', 'amountMinor', 'totalMinor'];
  const majorAmountKeys = ['paidAmount', 'amountPaid', 'totalAmount', 'total', 'amount'];
  let paidAmountMinor = null;
  for (const object of objects) {
    const minorAmount = minorAmountKeys.map(key => object[key]).find(value => value !== undefined && value !== null);
    if (minorAmount !== undefined) {
      const parsed = Number(minorAmount);
      if (Number.isFinite(parsed) && parsed >= 0) paidAmountMinor = Math.round(parsed);
      break;
    }
  }
  if (paidAmountMinor === null) {
    for (const object of objects) {
      const majorAmount = majorAmountKeys.map(key => object[key]).find(value => value !== undefined && value !== null);
      if (majorAmount !== undefined) {
        const parsed = Number(majorAmount);
        if (Number.isFinite(parsed) && parsed >= 0) paidAmountMinor = Math.round(parsed * 100);
        break;
      }
    }
  }

  const ticketCountValue = objects
    .map(object => object.ticketCount ?? object.totalQuantity ?? object.quantity)
    .find(value => value !== undefined && value !== null);
  const ticketItems = objects.flatMap(object => Array.isArray(object.tickets) ? object.tickets : []);
  const ticketCount = Number.isInteger(Number(ticketCountValue)) && Number(ticketCountValue) > 0
    ? Number(ticketCountValue)
    : ticketItems.length
      ? ticketItems.reduce((total, ticket) => total + Math.max(1, Number(ticket?.quantity) || 1), 0)
      : 1;
  if (currency !== 'NGN') {
    return { error: 'Referral commissions are configured for NGN ticket sales only.' };
  }
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !orderRef
    || !Number.isSafeInteger(paidAmountMinor) || paidAmountMinor <= 0) {
    return { error: 'Paid ticket event must include a buyer email, unique order reference, and paid amount.' };
  }
  return {
    email,
    orderRef,
    currency,
    paidAmountMinor,
    commissionMinor: Math.round(paidAmountMinor * 0.05),
    ticketCount,
    createdAt: new Date()
  };
}

app.post('/api/frontdesk/webhook', async (request, response) => {
  const timestamp = request.get('x-fd-timestamp');
  const signature = request.get('x-fd-signature');
  const timestampNumber = Number(timestamp);
  if (!frontdeskWebhookSecret || !request.rawBody || !timestamp || !signature || !Number.isFinite(timestampNumber)
    || Math.abs(Date.now() / 1000 - timestampNumber) > 300) {
    return response.status(401).json({ error: 'Invalid webhook signature' });
  }

  const expectedSignature = `sha256=${crypto.createHmac('sha256', frontdeskWebhookSecret)
    .update(`${timestamp}.${request.rawBody.toString('utf8')}`)
    .digest('hex')}`;
  const received = Buffer.from(signature);
  const expected = Buffer.from(expectedSignature);
  if (received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
    return response.status(401).json({ error: 'Invalid webhook signature' });
  }

  const event = request.body || {};
  try {
    await connectDatabase();
    const webhookObjects = getWebhookObjects(event);
    const webhookState = `${firstString([event], ['type', 'event', 'name'])} ${webhookObjects
      .map(object => typeof object.status === 'string' ? object.status : '')
      .join(' ')}`.toLowerCase();
    if (/refund|cancel/.test(webhookState)) {
      const orderRef = firstString(webhookObjects, ['orderRef', 'orderId', 'checkoutRef', 'paymentRef', 'reference'])
        || firstString(webhookObjects.slice(1), ['id'])
        || firstString([event], ['id']);
      if (orderRef) {
        await ticketSales.updateOne({ orderRef }, {
          $set: { status: 'refunded', refundedAt: new Date() }
        });
      }
      return response.status(204).end();
    }
    const sale = normalizePaidTicketEvent(event);
    if (!sale) return response.status(204).end();
    if (sale.error) {
      console.error('Frontdesk paid ticket event rejected:', sale.error);
      return response.status(400).json({ error: sale.error });
    }

    const attribution = await referralAttributions.findOne({
      email: sale.email,
      status: 'pending',
      expiresAt: { $gt: new Date() }
    }, { sort: { createdAt: -1 } });
    const referral = attribution ? await referrals.findOne({ code: attribution.code }) : null;
    const referralCode = referral && referral.email !== sale.email ? referral.code : null;
    try {
      await ticketSales.insertOne({
        ...sale,
        referralCode,
        status: 'paid',
        eventName: firstString([event], ['type', 'event', 'name']).slice(0, 100)
      });
    } catch (error) {
      if (error.code !== 11000) throw error;
      const recordedSale = await ticketSales.findOne({ orderRef: sale.orderRef }, { projection: { email: 1, referralCode: 1 } });
      if (attribution && recordedSale?.email === sale.email && recordedSale.referralCode) {
        await referralAttributions.updateOne({ _id: attribution._id }, {
          $set: { status: 'completed', orderRef: sale.orderRef, completedAt: sale.createdAt }
        });
      }
      return response.status(204).end();
    }
    if (attribution) {
      await referralAttributions.updateOne({ _id: attribution._id }, {
        $set: { status: 'completed', orderRef: sale.orderRef, completedAt: sale.createdAt }
      });
    }
    return response.status(204).end();
  } catch (error) {
    console.error('Frontdesk webhook processing failed:', error.message);
    return response.status(503).json({ error: 'Unable to record ticket purchase.' });
  }
});

app.get('/api/tickets/event', async (request, response) => {
  if (!requireFrontdeskConfiguration(response)) return;

  try {
    const event = await frontdeskRequest(`/events/${encodeURIComponent(frontdeskEventSlug)}`);
    return response.json({
      slug: event.slug,
      name: event.name,
      ticketTypes: (event.ticketTypes || []).filter(ticketType => !ticketType.hidden)
    });
  } catch (error) {
    console.error('Frontdesk event read failed:', error.message);
    if (error.status === 404) {
      return response.status(503).json({
        error: `The Frontdesk event "${frontdeskEventSlug}" is not published. Publish the event in Frontdesk and update FRONTDESK_EVENT_SLUG.`
      });
    }
    return response.status(error.status || 502).json({ error: 'Ticket information unavailable' });
  }
});

app.post('/api/tickets/checkout', async (request, response) => {
  if (!requireFrontdeskConfiguration(response)) return;

  const { tickets, contact } = request.body || {};
  if (request.body?.promoCode !== undefined && typeof request.body.promoCode !== 'string') {
    return response.status(400).json({ error: 'Enter a valid promo code.' });
  }
  const requestedPromoCode = typeof request.body?.promoCode === 'string'
    ? request.body.promoCode.trim()
    : '';
  const discountCode = requestedPromoCode || 'OFFDUTY10';
  if (requestedPromoCode.length > 40) {
    return response.status(400).json({ error: 'Promo codes must be 40 characters or fewer.' });
  }
  const requestedReferralCode = typeof request.body?.referralCode === 'string'
    ? request.body.referralCode.trim().toLowerCase()
    : '';
  const requestedTickets = Array.isArray(tickets) ? tickets : [];
  const normalizedTickets = requestedTickets.map(ticket => ({
    ticketTypeRef: ticket?.ticketTypeRef,
    quantity: Number(ticket?.quantity)
  }));
  const totalQuantity = normalizedTickets.reduce((total, ticket) => total + ticket.quantity, 0);
  if (!normalizedTickets.length || normalizedTickets.some(ticket => typeof ticket.ticketTypeRef !== 'string' || !ticket.ticketTypeRef
    || !Number.isInteger(ticket.quantity) || ticket.quantity < 1 || ticket.quantity > 20)
    || totalQuantity > 20) {
    return response.status(400).json({ error: 'Choose valid tickets and quantities.' });
  }
  if (!contact || typeof contact.name !== 'string' || !contact.name.trim() || typeof contact.email !== 'string' || !contact.email.includes('@')) {
    return response.status(400).json({ error: 'Enter your name and a valid email address.' });
  }
  let referral = null;
  if (/^[\da-f]{12}$/.test(requestedReferralCode)) {
    try {
      await connectDatabase();
      referral = await referrals.findOne({ code: requestedReferralCode });
      if (referral?.email === contact.email.trim().toLowerCase()) referral = null;
    } catch (error) {
      console.error('Referral attribution lookup failed:', error.message);
      return response.status(503).json({ error: 'Referral service unavailable. Please try again.' });
    }
  }

  let attributionId;
  if (referral) {
    attributionId = crypto.randomUUID();
    try {
      await referralAttributions.insertOne({
        attributionId,
        code: referral.code,
        email: contact.email.trim().toLowerCase(),
        status: 'pending',
        createdAt: new Date(),
        expiresAt: new Date(Date.now() + referralAttributionWindowMs)
      });
    } catch (error) {
      console.error('Referral attribution save failed:', error.message);
      return response.status(503).json({ error: 'Unable to save referral attribution. Please try again.' });
    }
  }

  try {
    const checkout = await frontdeskRequest(`/events/${encodeURIComponent(frontdeskEventSlug)}/checkout`, {
      method: 'POST',
      headers: { 'Idempotency-Key': crypto.randomUUID() },
      body: JSON.stringify({
        tickets: normalizedTickets,
        discountCode,
        contact: {
          name: contact.name.trim().slice(0, 120),
          email: contact.email.trim().slice(0, 200),
          ...(typeof contact.phone === 'string' && contact.phone.trim() ? { phone: contact.phone.trim().slice(0, 30) } : {})
        },
        returnUrl: `${request.protocol}://${request.get('host')}/?tickets=complete`
      })
    });
    if (attributionId) {
      await referralAttributions.updateOne({ attributionId }, {
        $set: {
          checkoutRef: typeof checkout.checkoutRef === 'string' ? checkout.checkoutRef : null,
          checkoutOpenedAt: new Date()
        }
      });
    }
    return response.json({ hostedUrl: checkout.hostedUrl });
  } catch (error) {
    if (attributionId) {
      await referralAttributions.updateOne({ attributionId }, { $set: { status: 'failed' } })
        .catch(updateError => console.error('Referral attribution update failed:', updateError.message));
    }
    console.error('Frontdesk checkout failed:', error.message);
    return response.status(error.status || 502).json({ error: error.body?.error?.message || 'Unable to open ticket checkout.' });
  }
});

app.use('/api', (request, response, next) => {
  if (request.path === '/frontdesk/webhook') return next();
  return ensureDatabase(request, response, next);
});

function referralCodeFromInput(value) {
  if (typeof value !== 'string' || value.trim().length > 500) return null;
  const input = value.trim();
  if (/^[\da-f]{12}$/i.test(input)) return input.toLowerCase();
  try {
    const url = new URL(input, 'https://onchainfestival.org');
    const code = url.searchParams.get('ref');
    return typeof code === 'string' && /^[\da-f]{12}$/i.test(code) ? code.toLowerCase() : null;
  } catch (error) {
    return null;
  }
}

async function getReferralStats(code) {
  const referral = await referrals.findOne({ code });
  if (!referral) return null;
  const [invites, sales, claims] = await Promise.all([
    referralVisits.countDocuments({ code }),
    ticketSales.aggregate([
      { $match: { referralCode: code, status: 'paid' } },
      {
        $group: {
          _id: null,
          buyers: { $addToSet: '$email' },
          tickets: { $sum: '$ticketCount' },
          paidAmountMinor: { $sum: '$paidAmountMinor' },
          commissionMinor: { $sum: '$commissionMinor' }
        }
      }
    ]).toArray(),
    referralClaims.aggregate([
      { $match: { code, status: { $in: ['pending', 'paid'] } } },
      { $group: { _id: null, reservedMinor: { $sum: '$amountMinor' } } }
    ]).toArray()
  ]);
  const totals = sales[0] || {};
  const reservedMinor = claims[0]?.reservedMinor || 0;
  const claimOpensAt = Number.isFinite(referralClaimOpensAt.getTime()) ? referralClaimOpensAt : null;
  return {
    code,
    invites,
    buyers: totals.buyers?.length || 0,
    tickets: totals.tickets || 0,
    paidAmountMinor: totals.paidAmountMinor || 0,
    earnedMinor: totals.commissionMinor || 0,
    availableMinor: Math.max(0, (totals.commissionMinor || 0) - reservedMinor),
    currency: 'NGN',
    claimOpensAt: claimOpensAt?.toISOString() || null,
    canClaim: Boolean(claimOpensAt && Date.now() >= claimOpensAt.getTime()),
    pendingClaim: await referralClaims.countDocuments({ code, status: 'pending' }) > 0
  };
}

app.post('/api/referrals/visit', rateLimit, async (request, response) => {
  const { code, visitorId } = request.body || {};
  if (typeof code !== 'string' || !/^[\da-f]{12}$/i.test(code)
    || typeof visitorId !== 'string' || visitorId.length < 8 || visitorId.length > 80) {
    return response.status(400).json({ error: 'Invalid referral visit.' });
  }
  try {
    const referralCode = code.toLowerCase();
    if (!await referrals.findOne({ code: referralCode }, { projection: { _id: 1 } })) {
      return response.status(404).json({ error: 'Referral link not found.' });
    }
    await referralVisits.updateOne({ code: referralCode, visitorId }, {
      $setOnInsert: { code: referralCode, visitorId, createdAt: new Date() }
    }, { upsert: true });
    return response.status(204).end();
  } catch (error) {
    console.error('Referral visit tracking failed:', error.message);
    return response.status(503).json({ error: 'Unable to record referral visit.' });
  }
});

app.post('/api/referrals', rateLimit, async (request, response) => {
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
    return response.status(400).json({ error: 'Enter a valid email address.' });
  }
  try {
    const existing = await referrals.findOne({ email });
    if (existing) return response.json({ code: existing.code });
    const referral = { email, code: crypto.randomBytes(6).toString('hex'), createdAt: new Date() };
    try {
      await referrals.insertOne(referral);
    } catch (error) {
      if (error.code !== 11000) throw error;
      const createdByAnotherRequest = await referrals.findOne({ email }, { projection: { code: 1 } });
      if (createdByAnotherRequest) return response.json({ code: createdByAnotherRequest.code });
      throw error;
    }
    return response.status(201).json({ code: referral.code });
  } catch (error) {
    console.error('Referral link creation failed:', error.message);
    return response.status(503).json({ error: 'Unable to create a referral link.' });
  }
});

app.get('/api/referrals/lookup', rateLimit, async (request, response) => {
  const code = referralCodeFromInput(request.query.link);
  if (!code) return response.status(400).json({ error: 'Enter a valid referral link or code.' });
  try {
    const stats = await getReferralStats(code);
    if (!stats) return response.status(404).json({ error: 'Referral link not found.' });
    return response.json({ stats });
  } catch (error) {
    console.error('Referral stats read failed:', error.message);
    return response.status(503).json({ error: 'Referral stats unavailable.' });
  }
});

app.post('/api/referrals/claims', rateLimit, async (request, response) => {
  const code = referralCodeFromInput(request.body?.link);
  const email = typeof request.body?.email === 'string' ? request.body.email.trim().toLowerCase() : '';
  const payoutDetails = typeof request.body?.payoutDetails === 'string' ? request.body.payoutDetails.trim() : '';
  if (!code || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200
    || payoutDetails.length < 8 || payoutDetails.length > 500) {
    return response.status(400).json({ error: 'Enter your purchase email and valid payout details.' });
  }
  if (!Number.isFinite(referralClaimOpensAt.getTime())) {
    return response.status(503).json({ error: 'Referral claim date is not configured correctly.' });
  }
  if (Date.now() < referralClaimOpensAt.getTime()) {
    return response.status(403).json({ error: `Referral earnings can be claimed from ${referralClaimOpensAt.toISOString()}.` });
  }
  try {
    const referral = await referrals.findOne({ code, email });
    if (!referral) return response.status(403).json({ error: 'This email does not own that referral link.' });
    const stats = await getReferralStats(code);
    if (!stats || stats.availableMinor <= 0) {
      return response.status(400).json({ error: 'There are no unclaimed referral earnings available.' });
    }
    const claim = {
      claimId: crypto.randomUUID(),
      code,
      email,
      amountMinor: stats.availableMinor,
      currency: stats.currency,
      payoutDetails,
      status: 'pending',
      activeClaim: true,
      createdAt: new Date()
    };
    await referralClaims.insertOne(claim);
    return response.status(201).json({
      amountMinor: claim.amountMinor,
      currency: claim.currency,
      status: claim.status
    });
  } catch (error) {
    if (error.code === 11000) {
      return response.status(409).json({ error: 'A claim for this referral link is already awaiting review.' });
    }
    console.error('Referral claim request failed:', error.message);
    return response.status(503).json({ error: 'Unable to submit your claim request.' });
  }
});

app.get('/api/stats/referrals', async (request, response) => {
  if (!hasValidStatsToken(request)) {
    return response.status(401).json({ error: 'Unauthorized' });
  }
  try {
    const [accounts, visitCounts, salesTotals, claims] = await Promise.all([
      referrals.find({}, {
        projection: { _id: 0, email: 1, code: 1, createdAt: 1 }
      }).sort({ createdAt: -1 }).limit(1000).toArray(),
      referralVisits.aggregate([
        { $group: { _id: '$code', invites: { $sum: 1 } } }
      ]).toArray(),
      ticketSales.aggregate([
        { $match: { referralCode: { $type: 'string' }, status: 'paid' } },
        {
          $group: {
            _id: '$referralCode',
            buyers: { $addToSet: '$email' },
            tickets: { $sum: '$ticketCount' },
            earnedMinor: { $sum: '$commissionMinor' }
          }
        }
      ]).toArray(),
      referralClaims.find({}, {
        projection: { _id: 0, claimId: 1, code: 1, email: 1, amountMinor: 1, currency: 1, payoutDetails: 1, status: 1, createdAt: 1 }
      }).sort({ createdAt: -1 }).limit(500).toArray()
    ]);
    const visitsByCode = new Map(visitCounts.map(item => [item._id, item.invites]));
    const salesByCode = new Map(salesTotals.map(item => [item._id, item]));
    return response.json({
      referrals: accounts.map(account => {
        const totals = salesByCode.get(account.code);
        return {
          email: account.email,
          code: account.code,
          createdAt: account.createdAt,
          invites: visitsByCode.get(account.code) || 0,
          buyers: totals?.buyers.length || 0,
          tickets: totals?.tickets || 0,
          earnedMinor: totals?.earnedMinor || 0
        };
      }),
      claims
    });
  } catch (error) {
    console.error('Referral admin stats read failed:', error.message);
    return response.status(503).json({ error: 'Referral admin stats unavailable.' });
  }
});

app.patch('/api/stats/referrals/claims/:claimId', async (request, response) => {
  if (!hasValidStatsToken(request)) {
    return response.status(401).json({ error: 'Unauthorized' });
  }
  const { status } = request.body || {};
  if (!['paid', 'rejected'].includes(status)) {
    return response.status(400).json({ error: 'Claim status must be paid or rejected.' });
  }
  try {
    const result = await referralClaims.updateOne({
      claimId: request.params.claimId,
      status: 'pending',
      activeClaim: true
    }, {
      $set: { status, activeClaim: false, reviewedAt: new Date() }
    });
    if (!result.modifiedCount) return response.status(404).json({ error: 'Pending referral claim not found.' });
    return response.json({ status });
  } catch (error) {
    console.error('Referral claim update failed:', error.message);
    return response.status(503).json({ error: 'Unable to update referral claim.' });
  }
});

app.post('/api/ticket-contacts', rateLimit, async (request, response) => {
  const { flowId, contact, guest, tickets, checkoutOpened } = request.body || {};
  if (typeof flowId !== 'string' || !/^[\da-f]{8}-([\da-f]{4}-){3}[\da-f]{12}$/i.test(flowId)
    || !contact || typeof contact !== 'object'
    || typeof contact.name !== 'string' || !contact.name.trim()
    || contact.name.trim().length > 120
    || typeof contact.email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contact.email.trim())
    || contact.email.trim().length > 200
    || (contact.phone !== undefined && typeof contact.phone !== 'string')
    || (typeof contact.phone === 'string' && contact.phone.trim().length > 30)
    || (checkoutOpened !== undefined && typeof checkoutOpened !== 'boolean')
    || !Array.isArray(tickets) || !tickets.length || tickets.length > 20
    || tickets.some(ticket => !ticket || typeof ticket.ticketTypeRef !== 'string'
      || !ticket.ticketTypeRef.trim() || ticket.ticketTypeRef.length > 120
      || !Number.isInteger(ticket.quantity) || ticket.quantity < 1 || ticket.quantity > 20)
    || tickets.reduce((total, ticket) => total + ticket.quantity, 0) > 20) {
    return response.status(400).json({ error: 'Enter valid contact details and ticket selections.' });
  }

  const guestDetails = guest && typeof guest === 'object' ? {
    name: typeof guest.name === 'string' ? guest.name.trim() : '',
    email: typeof guest.email === 'string' ? guest.email.trim() : '',
    phone: typeof guest.phone === 'string' ? guest.phone.trim() : ''
  } : null;
  if (guestDetails && (guestDetails.name.length > 120 || guestDetails.email.length > 200
    || guestDetails.phone.length > 30)) {
    return response.status(400).json({ error: 'Guest details exceed the allowed length.' });
  }
  if (guestDetails?.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(guestDetails.email)) {
    return response.status(400).json({ error: 'Enter a valid guest email address.' });
  }

  const update = {
    $set: {
      name: contact.name.trim().slice(0, 120),
      email: contact.email.trim().slice(0, 200).toLowerCase(),
      phone: typeof contact.phone === 'string' ? contact.phone.trim().slice(0, 30) : '',
      guest: guestDetails,
      tickets: tickets.map(ticket => ({
        ticketTypeRef: ticket.ticketTypeRef.trim(),
        quantity: ticket.quantity
      })),
      country: getCountryCode(request),
      updatedAt: new Date()
    },
    $setOnInsert: {
      flowId,
      createdAt: new Date()
    }
  };
  if (checkoutOpened) update.$set.checkoutOpened = true;
  else update.$setOnInsert.checkoutOpened = false;

  try {
    await ticketContacts.updateOne({ flowId }, update, { upsert: true });
    return response.status(204).end();
  } catch (error) {
    console.error('Ticket contact save failed:', error.message);
    return response.status(503).json({ error: 'Unable to save ticket follow-up details.' });
  }
});

app.post('/api/track', rateLimit, async (request, response) => {
  const { eventType, visitorId, path: pagePath, referrer, buttonText } = request.body || {};
  const validEventTypes = new Set(['page_view', 'registration_click']);

  if (!validEventTypes.has(eventType) || typeof visitorId !== 'string' || visitorId.length > 80) {
    return response.status(400).json({ error: 'Invalid tracking event' });
  }

  try {
    await events.insertOne({
      eventType,
      visitorId,
      path: typeof pagePath === 'string' ? pagePath.slice(0, 200) : '/',
      referrer: typeof referrer === 'string' ? referrer.slice(0, 500) : null,
      country: getCountryCode(request),
      buttonText: eventType === 'registration_click' && typeof buttonText === 'string'
        ? buttonText.slice(0, 80)
        : null,
      createdAt: new Date()
    });
    return response.status(204).end();
  } catch (error) {
    console.error('Tracking write failed:', error.message);
    return response.status(204).end();
  }
});

app.get('/api/stats', async (request, response) => {
  if (!hasValidStatsToken(request)) {
    return response.status(401).json({ error: 'Unauthorized' });
  }

  const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const since24Hours = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const currentHour = new Date();
  currentHour.setUTCMinutes(0, 0, 0);
  const since48Hours = new Date(currentHour.getTime() - 47 * 60 * 60 * 1000);
  try {
    const [stats] = await events.aggregate([
      { $match: { createdAt: { $gte: since } } },
      {
        $facet: {
          summary: [
            {
              $group: {
                _id: null,
                pageViews: { $sum: { $cond: [{ $eq: ['$eventType', 'page_view'] }, 1, 0] } },
                registrationClicks: { $sum: { $cond: [{ $eq: ['$eventType', 'registration_click'] }, 1, 0] } },
                visitors: { $addToSet: '$visitorId' }
              }
            },
            {
              $project: {
                _id: 0,
                pageViews: 1,
                registrationClicks: 1,
                uniqueVisitors: { $size: '$visitors' }
              }
            }
          ],
          last24Hours: [
            { $match: { createdAt: { $gte: since24Hours } } },
            {
              $group: {
                _id: null,
                visitors: { $addToSet: '$visitorId' }
              }
            },
            {
              $project: {
                _id: 0,
                uniqueVisitors: { $size: '$visitors' }
              }
            }
          ],
          countries: [
            { $match: { eventType: 'page_view', country: { $type: 'string' } } },
            {
              $group: {
                _id: '$country',
                pageViews: { $sum: 1 },
                visitors: { $addToSet: '$visitorId' }
              }
            },
            {
              $project: {
                _id: 0,
                country: '$_id',
                pageViews: 1,
                uniqueVisitors: { $size: '$visitors' }
              }
            },
            { $sort: { uniqueVisitors: -1, pageViews: -1, country: 1 } }
          ],
          hourlyPageViews: [
            { $match: { createdAt: { $gte: since48Hours }, eventType: 'page_view' } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%dT%H:00:00Z', date: '$createdAt' } },
                pageViews: { $sum: 1 },
                visitors: { $addToSet: '$visitorId' }
              }
            },
            {
              $project: {
                _id: 0,
                hour: '$_id',
                pageViews: 1,
                uniqueVisitors: { $size: '$visitors' }
              }
            }
          ],
          hourlyClicks: [
            { $match: { createdAt: { $gte: since48Hours }, eventType: 'registration_click' } },
            {
              $group: {
                _id: { $dateToString: { format: '%Y-%m-%dT%H:00:00Z', date: '$createdAt' } },
                registrationClicks: { $sum: 1 }
              }
            },
            {
              $project: {
                _id: 0,
                hour: '$_id',
                registrationClicks: 1
              }
            }
          ]
        }
      }
    ]).toArray();
    const summary = stats?.summary?.[0];
    const last24Hours = stats?.last24Hours?.[0];
    const hourlyPageViews = new Map((stats?.hourlyPageViews || []).map((hour) => [hour.hour, hour]));
    const hourlyClicks = new Map((stats?.hourlyClicks || []).map((hour) => [hour.hour, hour.registrationClicks]));
    const traffic48Hours = Array.from({ length: 48 }, (_, index) => {
      const hour = new Date(since48Hours.getTime() + index * 60 * 60 * 1000);
      const key = hour.toISOString().slice(0, 13) + ':00:00Z';
      const pageViewData = hourlyPageViews.get(key);
      return {
        hour: key,
        pageViews: pageViewData?.pageViews || 0,
        uniqueVisitors: pageViewData?.uniqueVisitors || 0,
        registrationClicks: hourlyClicks.get(key) || 0
      };
    });

    return response.json({
      period: { from: since.toISOString(), to: new Date().toISOString() },
      pageViews: summary?.pageViews || 0,
      uniqueVisitors: summary?.uniqueVisitors || 0,
      uniqueVisitors24Hours: last24Hours?.uniqueVisitors || 0,
      registrationClicks: summary?.registrationClicks || 0,
      countries: stats?.countries || [],
      traffic48Hours
    });
  } catch (error) {
    console.error('Stats read failed:', error.message);
    return response.status(503).json({ error: 'Stats unavailable' });
  }
});

app.get('/api/stats/ticket-contacts', async (request, response) => {
  if (!hasValidStatsToken(request)) {
    return response.status(401).json({ error: 'Unauthorized' });
  }

  try {
    const contacts = await ticketContacts.find({}, {
      projection: {
        _id: 0,
        name: 1,
        email: 1,
        phone: 1,
        guest: 1,
        tickets: 1,
        country: 1,
        checkoutOpened: 1,
        createdAt: 1,
        updatedAt: 1
      }
    }).sort({ updatedAt: -1 }).limit(500).toArray();
    return response.json({ contacts });
  } catch (error) {
    console.error('Ticket contact read failed:', error.message);
    return response.status(503).json({ error: 'Ticket contacts unavailable' });
  }
});

app.get('/api/stats/ticket-contacts.csv', async (request, response) => {
  if (!hasValidStatsToken(request)) {
    return response.status(401).json({ error: 'Unauthorized' });
  }

  const csvValue = value => {
    const text = String(value ?? '');
    const safeText = /^[\t\r ]*[=+\-@]/.test(text) ? `'${text}` : text;
    return `"${safeText.replace(/"/g, '""')}"`;
  };
  try {
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.setHeader('Content-Disposition', 'attachment; filename="onchain-festival-ticket-contacts.csv"');
    response.write('Name,Email,Phone,Guest name,Guest email,Guest phone,Tickets,Country,Checkout opened,First captured,Last updated\r\n');
    const cursor = ticketContacts.find({}, {
      projection: {
        name: 1,
        email: 1,
        phone: 1,
        guest: 1,
        tickets: 1,
        country: 1,
        checkoutOpened: 1,
        createdAt: 1,
        updatedAt: 1
      }
    }).sort({ updatedAt: -1 });

    for await (const contact of cursor) {
      const row = [
        contact.name,
        contact.email,
        contact.phone,
        contact.guest?.name,
        contact.guest?.email,
        contact.guest?.phone,
        (contact.tickets || []).map(ticket => `${ticket.ticketTypeRef} x${ticket.quantity}`).join('; '),
        contact.country,
        contact.checkoutOpened ? 'Yes' : 'No',
        contact.createdAt?.toISOString(),
        contact.updatedAt?.toISOString()
      ].map(csvValue).join(',');
      if (!response.write(`${row}\r\n`)) {
        await new Promise(resolve => response.once('drain', resolve));
      }
    }
    return response.end();
  } catch (error) {
    console.error('Ticket contact export failed:', error.message);
    if (response.headersSent) return response.destroy(error);
    return response.status(503).json({ error: 'Ticket contacts unavailable' });
  }
});

app.get('/', (request, response) => {
  response.sendFile(path.join(staticRoot, 'index.html'));
});

app.get('/tickets', (request, response) => {
  response.redirect('/?tickets=1#tickets');
});

app.get('/old.html', (request, response) => {
  response.redirect('/');
});

app.use(express.static(staticRoot, {
  extensions: ['html'],
  index: 'index.html',
  setHeaders(response, filePath) {
    if (filePath.includes(`${path.sep}moments${path.sep}`)) {
      response.setHeader('Cache-Control', 'public, max-age=604800, stale-while-revalidate=86400');
    }
  }
}));

async function start() {
  await connectDatabase();
  app.listen(port, () => console.log(`Onchain Festival running on http://localhost:${port}`));
}

if (process.env.VERCEL) {
  module.exports = app;
} else {
  start().catch((error) => {
    console.error('Server startup failed:', error.message);
    process.exit(1);
  });
}

process.on('SIGINT', async () => {
  await mongoClient.close();
  process.exit(0);
});