# Payments, sponsored campaigns, and loyalty

## PayMongo hosted voucher checkout

VendoOS offers each enabled WiFi rate through PayMongo Hosted Checkout. Customers choose GCash or Maya, pay on PayMongo's page, then return to the portal. The controller does not accept or store wallet credentials. The portal checks order status and automatically redeems the voucher after the signed webhook creates it. The paid webhook is the source of truth; a successful return redirect alone never grants time.

Owner/Admin → System → PayMongo voucher checkout can store the public HTTPS URL and test/live credentials and enable/disable checkout. The API key and signing secret are encrypted with AES-256-GCM in SQLite; the random encryption key is a separate mode-`0600` file in the VendoOS data directory. Secrets are write-only in the UI. Restoring the database without that key file requires entering the two secrets again. Alternatively, the checkout path accepts environment overrides:

```ini
PAYMONGO_SECRET_KEY=sk_test_...
PAYMONGO_WEBHOOK_SECRET=whsk_...
PAYMONGO_RETURN_BASE_URL=https://wifi.example.com
```

For environment configuration, put these values in `/etc/debian-vendoos/vendo.env` on the server, owned by root and mode `0600`; environment values make the Admin form read-only. Never put live secrets in this repository, the portal JavaScript, or a support message. `PAYMONGO_RETURN_BASE_URL` must be the public HTTPS origin/path which routes `/portal` and `/api/webhooks/paymongo` to the controller. A private RFC1918 address such as `172.16.x.x` is not reachable by PayMongo; use a domain with HTTPS and a firewall/reverse proxy route, or a secure tunnel with a stable HTTPS hostname.

In PayMongo Developers → Webhooks, add:

```text
https://wifi.example.com/api/webhooks/paymongo
```

Subscribe to `checkout_session.payment.paid`. The server verifies the raw request body using the mode-specific `Paymongo-Signature` HMAC, enforces a five-minute timestamp window, checks the reference and amount, and processes event IDs idempotently. If fulfillment fails, the endpoint returns an error so PayMongo can retry. The database preserves each order, payment reference, voucher, and webhook event for reconciliation.

**Captive-network requirement:** VendoOS blocks unrestricted internet until the device has time. A customer must be able to reach PayMongo Hosted Checkout and the selected wallet provider while still captive. This build does not create an unrestricted pre-payment internet bypass or automatically open payment-provider destinations in the firewall. Before enabling checkout for WiFi-only devices, configure a narrowly scoped, reviewed walled garden for PayMongo and wallet-provider destinations at the network edge; do not allow all Internet traffic as a payment workaround. Customers using mobile data can complete checkout independently of the captive WiFi path.

### Rollout procedure

1. Start with a PayMongo **test** secret and its matching webhook signing secret.
2. Configure the public HTTPS return URL and webhook endpoint, then restart `debian-vendoos` to load environment changes.
3. Open WiFi Rates on a customer device, complete a test GCash/Maya payment, and confirm a single voucher and sale appear in Admin.
4. Confirm the portal returns and grants the purchased time only after the paid webhook arrives.
5. Replace both test secrets with the matching **live** secrets, preserve HTTPS, and make a low-value live transaction before wider rollout.

The Admin → System → GCash & Maya panel shows whether required settings were loaded and displays order counts. It never displays secrets. Do not enable live payment until webhook delivery and fulfillment have been confirmed.

## Sponsored WiFi campaigns

Admin → System → Sponsored WiFi campaigns creates, edits, pauses, schedules, and deletes offers. Campaigns can target all WiFi zones or one zone. Use a local `/assets/...` URL for an image and an HTTPS destination link. The portal escapes campaign copy, records impressions/clicks, and opens destinations in a separate tab. Keep campaign text short for mobile screens.

## Loyalty

The device identity cookie keeps points with a customer across private MAC changes handled by VendoOS. Coin purchases now use the points configured on the cash packages selected by the existing best-time pricing algorithm. Package points add together when several packages are purchased. When the selected packages award zero points, the legacy fallback remains one point per PHP 10 of the purchase. Redeemed non-PayMongo vouchers retain the same PHP 10 fallback. PayMongo purchases use the rate's configured award when present, otherwise that fallback; their voucher redemption does not award again.

In the unified **WiFi rates & points** table, edit a cash package to configure its points award alongside its price and time. All rates are shown by default, with one search and one editor. Expand **Points redemption rewards** below the table; under **Redeem points for WiFi time**, create up to 20 reward tiers, each with a name, points cost, day/hour/minute/second duration, speed and enabled state. The existing 100-point / 30-minute reward remains the default until rewards are saved. Removing or disabling a tier stops new claims without deleting customer points.

Customers tap **REWARDS · N PTS** on any portal, see the available points-to-time offers and tap **REDEEM**. Unaffordable tiers show the additional points needed. Successful redemption deducts the configured points and adds its time to existing access; paused access stays paused. The global speed policy still takes precedence. The reward claim itself does not earn purchase points.

Points debit, time grant and the zero-cash sale are one PostgreSQL transaction. A per-identity advisory lock serializes claims; unique request references make retries safe. An insufficient balance, blocked customer, disabled tier or changed displayed cost/time cannot partially consume points. The portal retains a pending request across connection failures and offers **CHECK REDEMPTION**, including when the tier was subsequently removed. Clearing portal storage loses the local pending receipt, but the server's recorded transaction remains intact.

Regression coverage includes simultaneous identical retries, concurrent distinct claims against one balance, blocked-grant rollback, changed costs, reward removal, role restrictions, configured coin awards and all four portal themes. Tests use an isolated database and do not add production points.
