..# Onchain Festival tracker.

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
   The ticket promo supports multiple discount codes; the defaults are `SLOWCO` and `W3BRAVE` at 10% each. The `OFFDUTY50` sale code is automatically applied for 50% off through November 10, 2026 (Lagos time). Create the matching `OFFDUTY50` discount in Frontdesk event settings at 50%: the app validates and forwards the code, while Frontdesk calculates the payable total. To override or add other promos, set `TICKET_PROMO_CODE` / `TICKET_PROMO_DISCOUNT_PERCENT` for the primary match, or use `TICKET_PROMO_CODES` with entries like `SLOWCO=10,W3BRAVE=10`.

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

The stats endpoint reports the last 30 days: unique visitors, page views, registration CTA clicks, and page views/unique visitors by country. Country is estimated server-side from the hosting proxy's IP-geolocation header (`x-vercel-ip-country` on Vercel or `cf-ipcountry` on Cloudflare); no raw IP address is stored by the app. Country data is unavailable on local development unless a proxy supplies one of those headers, and older events remain unassigned.

When a visitor enters valid ticket-buyer details and reviews the order, the app stores their name, email, optional phone, selected ticket quantities, country estimate, and optional guest details in the `ticketContacts` collection. If they close the ticket dialog after entering valid details but before reviewing, the app attempts to save those details as well. The form tells visitors these details are used only for completing or managing that ticket order, including follow-up if checkout is left incomplete; they are not used for marketing. The protected stats page shows the latest 500 records and can export all records as CSV; protect `STATS_TOKEN` and exported files as personal data. Contact records have no automatic expiry and remain in MongoDB until deleted by an administrator.

Before deploying, configure HTTPS, set a long random `STATS_TOKEN`, restrict the MongoDB Atlas network access list to the hosting provider, and use a least-privilege MongoDB database user.
