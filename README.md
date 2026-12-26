# 2DWeb

A business changes its products, prices and promotions itself, and its website updates by itself. The same app holds the orders (the kitchen and the till) and the bookings. 2DWeb is part of the Studio plan.

- Live app: https://2dweb-9i0.pages.dev/
- About it: https://djinja-c.com/2dweb.html
- Notes in the app repo: `docs/claude/website.md`

## What is where

| File | What it does |
|---|---|
| `site/index.html` | The whole app: six screens, one form box, the sample shop |
| `site/i18n.js` | Eleven languages, and the language button in the bar |
| `site/assets/djinja-visuals.css`, `djinja-app.js`, `app-hex.jpg`, `logo.png` | Shared with every Djinja-C app. Never edit them here |
| `functions/api/_app.js` | The server: who is asking, products, promotions, orders, bookings, the public feed |
| `schema.sql` | The database (Cloudflare D1, `2dwebsite`) |
| `scripts/test-api.mjs` | `npm test`: the server on a real database, the page, every word in every language |

## The look and the sign-in (2026-12-26)

The bar, the menu, the door, the buttons and the colours come from the design convention in the intelligence repository, folder `design-convention/` (start with its README). To change them, edit them there and run:

    node djinja-c-intelligence/design-convention/convention.mjs sync

People sign in with their Djinja-C account. 2DWeb has no passwords of its own any more. The app sends that sign-in with every call, and the server asks djinja-c.com whose it is and whether the plan has 2DWeb:

- the answer is kept for ten minutes, and it counts for 14 days while djinja-c.com cannot be reached;
- no sign-in: 401 with `need: 'signin'`, and the app shows the door;
- no plan: 402 with `need: 'pay'`. Without the plan a member can look at the sample shop, or at what they made before. Reading never needs the plan, changing always does;
- the first visit asks for the business name, and that makes the site. Its short name (the address the client's website reads) never changes after that; the business name can.

Carlos can prepare a site before its owner arrives: `POST /api/master/clients` with the `x-admin-secret`, a short name, a name and the owner's email. The owner opens it by signing in with that email. The columns `pw_hash` and `pw_salt` and the table `resets` belong to the old passwords and stay empty.

## What a client's own website uses, without a sign-in

- `GET /api/public/<short name>`: products and the promotions that run today
- `POST /api/public/<short name>/order` and `/booking`: a guest orders or asks for a table (10 in ten minutes from one address)

## Languages

English is the key in `site/i18n.js`. The shared bar speaks English, Portuguese, Spanish, French, German and Italian by itself and asks this dictionary for the other five, so its words stand at the end of `id`, `zh`, `ja`, `ko` and `ru`. `npm test` says which word is missing in which language, and which word nobody uses any more.

## Publishing

From this folder, after `npm test`:

    npx wrangler@3 pages deploy --branch=main --commit-dirty=true

djinja-c.com must have the account server of 2026-12-26 first: before that it does not know the sign-ins of the apps.

When a file of the app changes, raise `VERSION` in `site/sw.js`.
