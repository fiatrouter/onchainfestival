.# Onchain Festival tracker.

The site records page views and clicks on `.frontdesk-cta-button` through a same-origin Node endpoint. Ticket checkout is opened server-side through Frontdesk; secret credentials are used only by `server.js` and are never sent to the browser.

## Run locally (Windows PowerShell)

1. Replace `STATS_TOKEN="generate-a-long-random-secret"` in `.env` with a private random value. Keep the MongoDB connection string in that file.
2. Add the Frontdesk server secret and event slug to `.env`:

   ```text
   FRONTDESK_SECRET_KEY="fd_sk_live_your_server_only_key"
   FRONTDESK_EVENT_SLUG="your-frontdesk-event-slug"
   FRONTDESK_WEBHOOK_SECRET="your-frontdesk-webhook-signing-secret"
   ```

   `FRONTDESK_API_KEY` values beginning with `fd_pk_` are publishable keys and cannot open paid checkouts. Never put an `fd_sk_` key in frontend code.
   In Frontdesk, add `https://onchainfestival.org/api/frontdesk/webhook` as the webhook destination and copy its signing secret into `FRONTDESK_WEBHOOK_SECRET`.
   Manage ticket prices and promo codes in Frontdesk. A 10% `OFFDUTY10` discount is applied automatically unless a visitor enters another promo code when reviewing their ticket order; in that case, only the entered code is sent to Frontdesk. Frontdesk validates and applies the code during secure checkout. No promo codes need to be configured in the site environment. Ticket prices shown on the site are loaded from Frontdesk.

   The signed Frontdesk webhook must send a successful payment/order event with the buyer email, a unique order reference, the paid ticket amount, and optionally ticket quantity. Supported values include `type: "payment.succeeded"` or a `paid`/`completed` status; `data.orderRef` (or `orderId` / `reference`); `data.contact.email` (or `data.email`); `data.totalAmountMinor` / `data.amountMinor` in minor units, or `data.amount` / `data.totalAmount` in major units; and `data.currency` (defaults to `NGN`). Referral sales are currently NGN-only. Refund and cancellation events should include the same order reference so that commission is removed. Test this mapping with Frontdesk before launch; paid events without a valid email, unique order reference, or amount are rejected so they are not silently counted.

   Anyone can create one referral link per email address without buying a ticket; email ownership is not verified. A referral link attributes a checkout for 30 days; valid completed ticket orders earn 5% of the recorded paid amount. Link visits are unique per browser visitor. The referrals section shows public aggregate performance to anyone who has the link, but does not show purchaser or referrer email addresses. Commission claims open 48 hours before the event (default: `2026-12-07T00:00:00+01:00`) and are manually reviewed in the protected stats dashboard. Since referral emails are not verified, staff must verify the claimant and payout destination before paying. Set `REFERRAL_CLAIM_OPENS_AT` to an ISO 8601 timestamp if the event schedule changes. Claim requests contain payout details; protect the dashboard token and handle these details as sensitive personal data.

3. In this folder, install dependencies once:

   ```powershell
   npm install
   ```

4. Start the server and leave this terminal open:

   ```powershell
   npm start
   ```

5. Open these URLs in your browser. Do not double-click the HTML files or open them with a `file:///` URL:

   - Site: `http://localhost:3000/`
   - Dashboard: `http://localhost:3000/stats.html`

6. Enter the exact same value used for `STATS_TOKEN` in `.env`, then select **Load stats**. Stop the server with `Ctrl+C`.

If the dashboard says `Unable to load stats`, confirm the address starts with `http://localhost:3000` and restart `npm start` after changing `.env`.

The stats endpoint reports the last 30 days: unique visitors, page views, registration CTA clicks, and page views/unique visitors by country. It also returns an hourly series for the last 48 hours with page views, distinct visitors, and registration clicks; the dashboard displays those hours in the browser's local timezone. Country is estimated server-side from the hosting proxy's IP-geolocation header (`x-vercel-ip-country` on Vercel or `cf-ipcountry` on Cloudflare); no raw IP address is stored by the app. Country data is unavailable on local development unless a proxy supplies one of those headers, and older events remain unassigned.

When a visitor enters valid ticket-buyer details and reviews the order, the app stores their name, email, optional phone, selected ticket quantities, country estimate, and optional guest details in the `ticketContacts` collection. If they close the ticket dialog after entering valid details but before reviewing, the app attempts to save those details as well. The form tells visitors these details are used only for completing or managing that ticket order, including follow-up if checkout is left incomplete; they are not used for marketing. The protected stats page shows the latest 500 records and can export all records as CSV; protect `STATS_TOKEN` and exported files as personal data. Contact records have no automatic expiry and remain in MongoDB until deleted by an administrator.

Referral data is stored in MongoDB collections for referral accounts, unique referral visits, pending attributions, normalized paid ticket sales, and payout claims. Paid sales retain the buyer email for purchase attribution; claims retain payout details for manual processing. These records have no automatic expiry. Claim requests can be marked paid or rejected from the protected stats page; payout details are only returned by the protected admin endpoint.

Before deploying, configure HTTPS, set a long random `STATS_TOKEN`, restrict the MongoDB Atlas network access list to the hosting provider, and use a least-privilege MongoDB database user.
