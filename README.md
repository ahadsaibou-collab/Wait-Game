# Wait Game — Gamified Waitlist MVP

Minimal Node.js + Express + PostgreSQL app implementing a scoped gamified waitlist MVP.

## MVP capabilities
- Founder creates project (`name`, `description`, `slug`, `target_signup_count`)
- Public project page: signup form, progress bar, verified totals
- Participant signup with optional referral code
- Duplicate email prevention per project
- Email verification flow (MVP logs link to server console)
- Magic-link login (MVP logs link to server console)
- Dashboard with dynamic rank, referral count, referral link, progress

## Key constraints implemented
- Rank is **not stored**. Computed dynamically with:
  - `ROW_NUMBER() OVER (ORDER BY referral_count DESC, created_at ASC)`
- Referral increments only after verification in a DB transaction
- Progress = verified_signups / target_signup_count, capped at 100%

## Setup
1. Install dependencies:
   ```bash
   npm install
   ```
2. Copy env file:
   ```bash
   cp .env.example .env
   ```
3. Ensure PostgreSQL is running and `DATABASE_URL` is valid.
4. Start app:
   ```bash
   npm start
   ```
5. Open `http://localhost:3000`.

## Routes
- `GET /project/create`
- `POST /project/create`
- `GET /project/:slug`
- `POST /project/:slug/signup`
- `GET /verify?token=...`
- `POST /project/:slug/login`
- `GET /project/:slug/dashboard?token=...`
