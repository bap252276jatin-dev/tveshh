# TveshDalal (Udyamita x Tvesh) - Stock Mock Competition
Pages: /  (participants)   /admin  (control room)   /screen  (stage projector)
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:542458f0366fbf5ec0a6c86490d91b9ffd2d75f93544a40485df1cbaa0f33079 -->

Render: Use Node.js 22 or newer. Build with `npm ci`, then start with `npm start`.

## Yahoo stock details

The participant terminal loads the selected NSE symbol from `GET /api/stock/:symbol/details`. For example, both `TCS` and `TCS.NS` are accepted. The 2,597 entries in `stocks.json` are the eligible catalog; mock instruments and unknown symbols are not sent to Yahoo. Index membership is a snapshot, separate from Yahoo coverage.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:a4308574ef20c3d39a8e90a46bd3b5e0e685ef1019ec0313171e31e684131634 -->

The stock details endpoint is on demand and may return delayed data. It does not change competition prices.

### Live NSE Market Sync

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d7d25779950d1715f3f08ab8ee2f2722f17a4a90ac754f85e7887e660cd42b2c -->

Use **Live NSE Market Sync** in the admin control room to update competition prices. The server requests Nifty 50, Sensex, viewed stocks, and active participants’ watchlists, positions and pending orders every 15 seconds from 9:15 AM to 3:30 PM IST, Monday through Friday. Each batch targets up to 50 symbols; additional symbols rotate through later batches.

The feed tries NSE India first, then Yahoo Finance, then Google Finance for missing quotes. NSE and Google’s single-symbol requests are capped at four each per poll. NSE’s index endpoint supplies Nifty 50; Sensex uses Yahoo or Google Finance because it is a BSE index. The dashboard shows the source, quote timestamp and any reported delay. The admin panel lists sources that supplied current quotes in the latest batch.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:3414d07c0f736497cda72c433aab38316f6f226c85c2141bb2e6f21e78417dc7 -->

The public endpoints may reject cloud traffic, and Google’s page fallback only works when the page provides matching, timestamped quote data. A denied source backs off while the other sources continue. If none supplies a usable quote, the app keeps the last price and shows the feed status. The 15 seconds refer to the refresh interval.

When an authenticated admin keeps the control room open with sync enabled, the browser also requests active symbols from TradingView and relays eligible quotes to the server. The scanner may report delayed prices; the dashboard shows the delay, and the quote timestamp is the start of the one-minute bar. The relay depends on the admin browser and the availability of TradingView; closing the page stops it. The server feed remains available independently.

<!-- /coderabbit-ai-generated:v1 -->

Open Market and Pause Market control whether orders are accepted. Live quotes affect competition prices and portfolio values. Switching sync off resumes the selected manual price mode and re-enables NSE price shocks.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->

Technicals use completed daily candles. Beta uses up to 252 matched returns against Nifty 50, with at least 30 required. Classic pivots use the latest completed candle to project the next session’s levels. Yahoo’s insider holdings are shown separately from NSE promoter holdings, which Yahoo does not supply.

Run `npm test` for the stock analytics, caching and bond checks. These tests use local fixtures and do not require Yahoo access.


<!-- /coderabbit-ai-generated:v1 -->
Environment variables (set these!):
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:dbd1821bac9b6d1616f9039be441079412c013e4fd2b11264ba03e271b141351 -->

## Roster signup and storage

Set `ADMIN_PASSWORD` to a long secret; admin login is disabled without it. Set `DATABASE_URL` to the Neon pooled connection string. The app loads the PostgreSQL snapshot before accepting requests and uses the saved file to seed the database only when the database has no snapshot. Without `DATABASE_URL`, it writes to `DATA_FILE` (default: `data.json`). Run one app instance against this snapshot store.

Set `BREVO_API_KEY` and a sender verified by Brevo in `MAIL_FROM`. The aliases `MAIL_FROM_EMAIL` and `BREVO_SENDER_EMAIL` also work. Set `PUBLIC_URL` to include the competition link in login emails.

In **Roster & Approvals**, import a CSV with `Name,Gmail,College ID,Team`, send a test email, then open signup. Use **Roster only** to restrict signup to matches or **Roster and approval requests** to let organisers review unmatched signups. Participants can log in with their College ID, Gmail, or User ID and the same code after a restart. Resending preserves the code; resetting replaces it and signs the participant out.

Broadcasts appear in the notification bell. Choose a team to limit recipients, or leave it blank to broadcast to everyone and optionally show a global banner. Browser notifications require permission and an open terminal. Price alerts and broadcasts also send email to participants who have an address on file. Download the codes CSV when email isn't available and share credentials privately.

<!-- /coderabbit-ai-generated:v1 -->
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:d5e05c7a3295f59f9bc675202289467a6dc365ec850d60682df9bff77aa577d5 -->

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:6f1b34016f902b3033ac9bc94de948e2b6bbb44dedc74c920fa9d51844e6d044 -->

Before the event: create participants in /admin, download credentials CSV, and download a backup after every round.

## Trading rules

A stock that reaches 20% above or below its round starting price pauses participant orders for five minutes. Live price updates continue. Existing stop and limit orders wait through the halt and are checked again before filling; risk and timed square-offs still run. Once the five minutes end, trading resumes; a fresh crossing after the price returns inside the band can trigger another halt. Starting a new round resets each stock's reference price.

Each team can hold up to 40% of its combined current net worth in one stock by default. The admin can change the limit to 30% in the Market controls. The limit counts gross delivery and intraday exposure across team members. Existing positions above the limit may be reduced. Participants without a team are measured against their own net worth.

New intraday positions use 2× leverage. Existing positions retain their reserved margin until closed. A margin call still closes an intraday position when its loss reaches 90% of its margin; a price gap can result in a larger loss. Brokerage is a simulated 0.1% of each fill, with the existing transaction, GST and applicable transaction taxes added on each side. These charges are part of competition P&L.

<!-- /coderabbit-ai-generated:v1 -->

## Auditorium projector

1. Open `/live-screen` on the projector laptop. The existing `/screen` URL also works. No login is required. Use **F11** or the fullscreen button at 1920×1080, and disable laptop sleep and display timeout during the event.
<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:20bb6cb208a3e1811fe1174d0ace83492d098b39cc5c2b546f1578ef2fda20c1 -->

2. In **Admin → Control → Live projector**, set the 30–50 equity symbols for the projector stock tape if the default benchmark shortlist does not match the event. Competition Movers ranks all competition equities, including listed mock IPOs, using each stock’s latest available competition price. The tape list does not restrict what players can trade. Use consistent team names, optionally with a college in parentheses (e.g. `Alpha Bulls (SRCC)`).

<!-- /coderabbit-ai-generated:v1 -->
3. Click the music note on the projector once to enable the breaking news chime. Use **Stage announcement** for pinned messages. Under **Events & Rounds**, select the takeover checkbox when publishing a headline that should fill the projector for five seconds.
4. At **3:00 PM IST**, click **Freeze leaderboard**. The public and participant standings hold their positions and values while trading and private portfolios continue. Click **Reveal live leaderboard** at the end to show the results. Admin CSV exports still use live rankings.

<!-- coderabbit-ai-generated:v1 -->

<!-- coderabbit-ai-generated-section:v1:fa3c0b40cb1796d3cee2b904d8f8b1e399fe3cb838cd1c542a19534ac33972c5 -->

The display follows the configured square-off time (defaults to 3:15 PM IST) and a 3:30 PM IST closing countdown on weekdays. It also shows the competition's actual open/pause state. Enable Live NSE Market Sync for benchmark exchange quotes; the screen shows quote delays when available and labels competition prices separately. When the projector is open, the sync rotates through the full NSE catalog in bounded batches while prioritizing viewed stocks and watchlists. With the admin browser relay open, each request adds up to 200 more rotating symbols. A full pass takes multiple intervals and may take longer when sources reject requests; exchange quotes may be delayed. The Movers card shows the number of recently quoted equities, and other equities retain their last competition price. Market headlines come from [Economic Times Markets RSS](https://economictimes.indiatimes.com/rssfeeds/1977021501.cms). If RSS is unavailable, organizer messages and game news still appear. The included branding shows the event and college name; add an official `public/college-logo.png` before starting the app to display a separate college crest.

<!-- /coderabbit-ai-generated:v1 -->

<!-- /coderabbit-ai-generated:v1 -->
