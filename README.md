# Just U Drive – Full-stack car rental site

Node.js server + SQLite database + the website, in one folder. No npm packages needed.

## Run on your computer
1. Install Node.js 22.13 or newer (nodejs.org).
2. Copy `.env.example` to `.env` and set JWT_SECRET and ADMIN_PASSWORD.
3. Run `node server.js` and open http://localhost:3000
4. Owner login: open http://localhost:3000/#admin and enter ADMIN_PASSWORD.

## Put it online
Use any host that runs Node 22+ and has a persistent disk (the database is a file in `data/`):
- A small VPS (DigitalOcean, Hetzner, AWS Lightsail): copy this folder, run with `pm2 start server.js`, put Caddy or Nginx in front for HTTPS.
- Railway or Fly.io: deploy with the included Dockerfile and attach a volume at `/data`.
- Do NOT use a host with a temporary disk (e.g. Render free plan) or bookings will be lost on restart.
Then buy a domain, point its A record to your server, and enable HTTPS.

## Features
- Live fleet, filters, automatic-car section, booking with server-side price and double-booking checks
- Rent a driver: customers can hire a driver for their own car. Owner sets the per-day driver rate in Admin > Settings.
- Owner dashboard: bookings and status, enquiries, car prices/availability/photos, business details, CSV export
- Razorpay advance payment (add keys in `.env`), UPI link (set UPI ID in Admin > Settings)
- Telegram alert for every new booking or enquiry (add bot token and chat id in `.env`)

## Backup
Copy the `data/` folder (app.db and uploads/) regularly.

## Customer accounts
Customers can sign up (name, phone, optional email, password) and log in. Passwords are stored hashed (scrypt), never in plain text.
Logged-in customers get their name and phone filled in when booking, and see all their bookings and live status under "My account".
There is no "forgot password" yet. If a customer forgets it, they can still book as a guest and track by reference and phone.

## My account page
Logged-in customers can edit their profile (email, address), save driving licence and ID details, keep up to 5 saved pick-up addresses (shown in the booking form) and see a summary of trips and spend. Licence/ID numbers are stored encrypted with a key derived from JWT_SECRET, so do not change JWT_SECRET after launch.
