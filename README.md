# ChainlyBank

Indonesian digital banking demo (blue-white myBCA-style) in the Chainly
ecosystem: register or sign in with ChainlySSO, complete a simulated KYC to
open an account at a chosen branch, get a virtual debit card, request a
physical card, then transfer, top up e-wallets, buy mobile credit & data packages, scan/pay
QRIS and invest in simulated crypto.

Built with Node.js ≥ 22.5, Express (the only dependency) and the built-in
`node:sqlite`. No build step.

> **Demo only — not a real bank.** Every branch, balance and transaction is
> fictional. **Never enter a real NIK, KTP photo or personal data.** See the
> KYC privacy note below.

## Features

- **Auth** — email/password registration & login (scrypt-hashed passwords,
  HMAC-signed HttpOnly session cookie), plus a ChainlySSO SSO demo contract
  that auto-provisions an account.
- **Branches** — 12 fictional branches with 3-digit codes, searchable.
- **KYC onboarding** — personal data, address, NIK, KTP photo metadata,
  occupation/income, account purpose, branch choice, face verification flag
  and a 6-digit transaction PIN. Simulated instant approval opens the
  account with a Rp5.000.000 demo balance and issues a virtual debit card.
- **Account numbers** — numeric only, 10 digits:
  `branch code (3) + 6 random digits + Luhn check digit`, unique in the DB
  (collision retry). Example: branch `101` → `1012345672`.
- **Banking** — balance/account view, transfers **only to fellow
  ChainlyBank accounts** (fee Rp0; typing the 10-digit account number
  auto-detects the recipient name from the directory, unregistered
  numbers and self-transfers are blocked), top-up, bill payments
  (listrik, BPJS, internet) and QRIS
  payments. All money is integer rupiah; every movement is recorded with
  its running balance inside a SQLite transaction. PIN required for
  money-out operations.
- **Finance dashboard** — KPI cards, hero line chart of balance / cash
  flow (7/30 days, tap points for values), spending-by-category donut,
  weekly in-vs-out bars, monthly budget target and money insights.
- **Goal savings (tabungan tujuan)** — named pockets with target,
  deadline, icon, deposit/withdraw against the main balance (PIN to
  deposit), daily/weekly/monthly autodebet with simulate-run, simulated
  3.5%/yr interest, history and close-and-refund.
- **Bills (bayar tagihan)** — PLN token (generates a 20-digit token),
  PLN postpaid, PDAM, internet/TV, BPJS, vehicle tax/PBB, credit card
  and education; customer-ID lookup auto-detects name and amount,
  review + PIN, scheduled bills with due reminders and per-biller
  autodebet toggle, payment history.
- **Split bill & request money** — equal or manual splits among fellow
  ChainlyBank users, per-participant QRIS request QR, share text,
  reminders, mark-paid crediting the balance, money-request QR, and an
  incoming-request inbox (pay with review + PIN, or reject).
- **E-Wallet top-up (simulated)** — DANA (fee Rp1.000), OVO (Rp1.500),
  GoPay (Rp1.000), ShopeePay (Rp1.500), LinkAja (Rp1.000); Indonesian
  mobile validation (`08…`/`+62…`) and a deterministic simulated
  recipient-name detection.
- **Pulsa & data packages (simulated)** — operator auto-detected from the
  number prefix (Telkomsel, Indosat, XL, Axis, Tri, Smartfren); pulsa
  Rp5.000–Rp100.000 with a Rp1.500 service markup, data packages
  1 GB–Unlimited with validity periods.
- **QRIS EMVCo payloads** — build/parse real EMVCo TLV payloads with
  CRC16-CCITT validation (tags 00/01/26/52/53=360/54/55/58=ID/59/60/61/62/63).
  `POST /api/qris/pay` accepts a scanned `payload` (dynamic amount from
  tag 54 wins over any client amount) or the legacy merchant+amount.
  **The money actually arrives at the destination**: the receive QR embeds
  the destination ChainlyBank account in tag 62 subfield 05 (`CB:<acct>`,
  legacy tag 62/01 `CB<acct>` and tag 26/02 merchantId also understood);
  paying it atomically debits the payer (fee Rp0) and credits that
  account with a `QRIS masuk` history entry — including your own QR
  (debit + credit, balance unchanged) and the demo merchant settlement
  accounts (Warung Kopi Chainly `1019000015`, Toko Sari `2019000021`,
  Kedai Arunika `3019000037`). External merchant QRIS and
  not-yet-opened destination accounts are recorded in the
  `qris_settlements` ledger (`settled_external` / `pending_account`)
  instead of vanishing.
  The live demo UI adds a real camera scanner (`getUserMedia` rear camera
  + inlined jsQR decoder, torch when supported), a scannable receive QR,
  image-upload decoding and manual payload entry.
  **Cross-device receive (demo)**: the receive QR also embeds a per-account
  sync token (tag 62/05 `CB:<acct>:<token>`). When another device scans
  and pays it, the payer publishes a retained credit event to a hashed
  topic on a public MQTT broker (`chainlybank/qris/v1/<hash>/<ref>`,
  HiveMQ/EMQX WSS, minimal in-page MQTT 3.1.1 client); the destination
  device subscribes to its topic and credits balance + `QRIS masuk`
  history in real time, or on next open from the retained message
  (deduplicated by reference, retained message cleared after applying).
  The Receive tab shows a live "waiting for payment" sync status.
  Simulated funds only — anyone who can see a receive QR could forge a
  demo credit, so never use this transport for real money.
- **Cross-device transfers + review step (demo)** — same-bank transfers
  reuse that sync transport: each account publishes a retained profile
  (name/branch) on `chainlybank/acct/v1/<hash>/profile`, so entering an
  account number auto-detects the recipient's real registered name even
  from another device; paying publishes a retained credit event to
  `chainlybank/acct/v1/<hash>/credit/<ref>` (channel derived from the
  account number + app salt — demo-grade, forgeable by anyone who knows
  both). The recipient balance + `Transfer masuk` history update in real
  time with toast/sound, or on next open, deduplicated by reference.
  Before any money moves, a **Review Transfer** screen shows recipient,
  destination account/bank, amount, fee, total debit, sender account,
  balance after, note and date/time, with *Periksa Kembali / Ubah* to
  edit (values preserved) and *Konfirmasi & Kirim* proceeding to PIN;
  cancelling PIN returns to the review. QRIS/e-wallet/pulsa already had
  equivalent confirmation screens. Backend `POST /api/transfer` credits
  the recipient atomically and accepts `clientRef`/`idempotencyKey` so a
  replayed request never double-debits or double-credits.
- **Crypto investment (simulated)** — BTC/ETH/SOL/USDT/BNB/XRP with
  simulated IDR/USD prices that drift every 3 seconds (base ≈ BTC
  Rp1,7 M, ETH Rp55 jt, SOL Rp3,5 jt, USDT Rp16.500, BNB Rp11 jt,
  XRP Rp35 rb), 0,1% buy/sell fee, per-account holdings with average
  cost and profit/loss. **Not real assets and not investment advice.**
- **Desktop & mobile layouts** — the live demo is responsive: phones
  (<768px) keep the mobile-app layout with bottom navigation, while
  tablet/desktop (>=768px) gets a sidebar banking layout (13 menu items,
  menu search, multi-column home, table-style history, wider QRIS scanner
  and crypto pages). A manual **Otomatis / Mode Desktop / Mode Mobile**
  toggle in Profil > Pengaturan forces either layout and persists in
  localStorage (`chainlybank_layout`).
- **Virtual debit card** — issued on KYC approval (and seeded for the demo
  user): 16-digit Luhn-valid number, expiry MM/YY (+4 years), 3-digit CVV,
  cardholder name from KYC. Masked everywhere except the PIN-gated reveal
  endpoint. Freeze/unfreeze and daily/online limits.
- **Physical card request** — three designs, courier delivery (address
  prefilled from KYC) or branch pickup (defaults to the KYC branch), with a
  status timeline `diajukan → dicetak → dikirim → diterima → aktif`.
- **Security basics** — `nosniff`, CSP `default-src 'self'`, JSON errors,
  scrypt-hashed passwords and PINs.

## Run

```bash
npm install
npm start          # http://localhost:3000
npm run dev        # watch mode
npm test           # node:test + fetch against an ephemeral port
npm run seed       # create/seed data/chainlybank.db (idempotent)
```

Configuration via environment (see `.env.example`): `PORT`,
`SESSION_SECRET`, `CHAINLYBANK_DB`.

## Demo credentials

| Role | Email | Password | Notes |
| --- | --- | --- | --- |
| Customer | `demo@chainlybank.id` | `chainlybank-demo` | Already KYC-approved, account at Jakarta Sudirman (101), balance Rp5.000.000, seeded history, virtual card. Transaction PIN: `123456` |
| Admin | `admin@chainlybank.id` | `chainlybank-admin` | Admin role account |

ChainlySSO demo login: `POST /api/auth/chainlyid` with
`{ "email": "you@chainly.id", "name": "Your Name" }` auto-provisions or logs
in the matching user. **This is a demo contract only** — production must
verify an OIDC ID token issued by the ChainlySSO IdP (signature, `iss`/`aud`/
`exp`, PKCE code exchange) and never trust a bare email from the client.

## API

All responses are JSON. Errors look like `{ "error": "...", "fields": { ... } }`
for validation failures. Auth uses the `chainlybank_session` HttpOnly cookie.

| Method & path | Auth | Description |
| --- | --- | --- |
| `GET /api/health` | – | Service status |
| `GET /api/branches?q=` | – | List/search branches (name, city, code) |
| `POST /api/auth/register` | – | `{ name, email, password }` → 201 + session |
| `POST /api/auth/login` | – | `{ email, password }` |
| `POST /api/auth/logout` | – | Clear session |
| `POST /api/auth/chainlyid` | – | `{ email, name }` demo SSO auto-provision/login |
| `GET /api/me` | ✓ | Profile, KYC status, account (if any) |
| `POST /api/kyc` | ✓ | Submit KYC → approved (simulated), account + virtual card created |
| `GET /api/kyc/status` | ✓ | KYC status, masked NIK, account |
| `GET /api/account` | ✓ + account | Balance, account number, branch, masked card |
| `GET /api/accounts/lookup/:number` | ✓ | Auto-detect a ChainlyBank recipient by 10-digit account number → `{ name, branch }` only (no balance/PIN); 404 if not found |
| `POST /api/transfer` | ✓ + account | `{ bank, destinationAccount, destinationName?, amount, pin, note?, clientRef? }`; transfers only to fellow ChainlyBank accounts: the 10-digit number must exist in the ChainlyBank directory, recipient name is auto-detected from the directory (client-supplied name ignored), fee Rp0, recipient credited atomically with an incoming history entry; unregistered numbers (incl. other banks) are rejected 404, self-transfer 400 |
| `POST /api/topup` | ✓ + account | `{ amount, method }` |
| `POST /api/payments` | ✓ + account | `{ type: pulsa\|listrik\|bpjs\|internet, customerId, amount, pin }` |
| `POST /api/ewallet/topup` | ✓ + account | `{ wallet: DANA\|OVO\|GoPay\|ShopeePay\|LinkAja, phone, amount, pin }` — fee per wallet, simulated recipient name |
| `GET /api/pulsa/products` | – | Pulsa denominations + data package catalog |
| `POST /api/pulsa` | ✓ + account | `{ phone, productId: pulsa-50000\|data-5gb\|…, pin }` — operator auto-detected from prefix |
| `POST /api/qris/pay` | ✓ + account | `{ merchant, amount, pin }` or `{ payload, amount?, pin }` — EMVCo payload parsed + CRC-validated, dynamic tag-54 amount wins; destination account in payload is credited (`credited: true`, fee Rp0) |
| `GET /api/crypto/prices` | – | Simulated coin prices (IDR/USD, 24h change), fee rate, disclaimer |
| `GET /api/crypto/holdings` | ✓ + account | Holdings with avg cost, value and P/L |
| `POST /api/crypto/buy` | ✓ + account | `{ coin, amountIdr, pin }` — 0,1% fee inside the amount, min Rp10.000 |
| `POST /api/crypto/sell` | ✓ + account | `{ coin, percent\|amountIdr\|qty, pin }` — 0,1% fee, returns credit + realized P/L |
| `GET /api/transactions?type=` | ✓ + account | History, newest first, with running balance; filter by `opening\|transfer\|topup\|payment\|qris\|ewallet\|pulsa\|data\|crypto` |
| `GET /api/cards` | ✓ + account | Virtual card (masked) + physical card request (if any) |
| `POST /api/cards/virtual/reveal` | ✓ + account | `{ pin }` → full number, expiry, CVV (demo) |
| `POST /api/cards/virtual/freeze` | ✓ + account | `{ frozen: boolean }` |
| `PATCH /api/cards/virtual/limits` | ✓ + account | `{ dailyLimit, onlineLimit }` — daily Rp100.000–Rp50.000.000, online Rp0–Rp25.000.000, online ≤ daily |
| `POST /api/cards/physical` | ✓ + account | `{ design, deliveryMethod, address?, branchCode? }` |
| `POST /api/cards/physical/advance` | ✓ + account | **Demo only:** advance status one step (`diajukan → dicetak → dikirim → diterima`) |
| `POST /api/cards/physical/activate` | ✓ + account | `{ pin }`, only when status is `diterima` → `aktif` |

### KYC request body

```json
{
  "fullName": "Rina Amelia",
  "birthDate": "1995-05-17",
  "phone": "081298765432",
  "address": {
    "street": "Jl. Kenanga No. 8", "rtRw": "003/005",
    "kelurahan": "Margahayu", "kecamatan": "Bekasi Timur",
    "city": "Bekasi", "province": "Jawa Barat", "postalCode": "17113"
  },
  "nik": "3275015705950002",
  "ktpPhotoName": "ktp-rina.jpg",
  "occupation": "Desainer Grafis",
  "incomeSource": "Gaji",
  "incomeRange": "Rp5-10 juta",
  "accountPurpose": "Tabungan & transaksi harian",
  "branchCode": "201",
  "faceVerified": true,
  "pin": "246810"
}
```

Validation: NIK exactly 16 digits, PIN exactly 6 digits, branch must exist,
`faceVerified` must be `true`, Indonesian mobile number, 5-digit postal code.
Failures return `400` with per-field errors; a second KYC for a user who
already has an account returns `409`.

### Cards

- **Virtual card** is issued automatically on KYC approval. Responses only
  ever show the masked number (`5425 **** **** 1234`) except
  `POST /api/cards/virtual/reveal`, which requires the account PIN and
  returns the 16-digit number, expiry and CVV. Status is `active`/`frozen`;
  limits default to Rp10.000.000/day and Rp5.000.000 online.
- **Physical card**: designs `biru-klasik`, `biru-gradasi`, `hitam-premium`;
  delivery `kurir` (address required, prefilled from the KYC address when
  omitted) or `cabang` (pickup branch, defaults to the KYC branch). One
  physical card per customer — a duplicate request returns `409`. The
  timeline records timestamps for `diajukan`, `dicetak`, `dikirim`,
  `diterima`, `aktif`. `POST /api/cards/physical/advance` exists **for the
  demo only** so the timeline can be shown without waiting days; in
  production those transitions come from printer/courier/branch systems.
  Activation requires status `diterima` and the account PIN.

## KYC & card privacy note (demo)

- The **raw NIK is never stored** — only its last 4 digits (display) and a
  SHA-256 hash (duplicate checks). There is no `nik` column in the database.
- The **KTP photo is never stored** — only its file name as metadata
  (`ktpPhotoName`). No image upload endpoint exists.
- Passwords and PINs are scrypt-hashed with random salts.
- **Demo exception:** the full virtual/physical card number and CVV are
  stored so the PIN-gated reveal endpoint can display them. A production
  bank must tokenize the PAN in an HSM/vault and must never store the CVV
  (PCI DSS).
- Approval, face verification, balances and all money movement are
  simulated. This is a portfolio project, not a licensed bank.

## Branches

| Code | Branch | City |
| --- | --- | --- |
| 101 | Jakarta Sudirman | Jakarta |
| 102 | Jakarta Thamrin | Jakarta |
| 201 | Bekasi | Bekasi |
| 301 | Bandung Dago | Bandung |
| 401 | Surabaya Tunjungan | Surabaya |
| 501 | Semarang Pemuda | Semarang |
| 502 | Yogyakarta Malioboro | Yogyakarta |
| 601 | Medan Merdeka | Medan |
| 602 | Palembang Sudirman | Palembang |
| 701 | Makassar Pettarani | Makassar |
| 801 | Denpasar Renon | Denpasar |
| 802 | Balikpapan | Balikpapan |

All branch names/addresses are fictional. The 3-digit code prefixes every
account number opened at that branch.

## Project structure

```
server.js            entry point
src/app.js           createApp(dbPath) -> { app, db }, all routes
src/db.js            schema, branches, account-number generation (Luhn)
src/auth.js          scrypt password/PIN hashing, HMAC session cookie
src/services.js      e-wallet/pulsa catalogs, operator prefixes, QRIS EMVCo build/parse, simulated crypto prices
src/seed.js          demo/admin users, demo KYC/account/card/history
public/index.html    landing page (blue #005BAC) with API docs + demo logins
tests/               node:test suite (ephemeral port + temp DB)
data/                SQLite database (gitignored)
```

## License

MIT © 2026 Zico Marchellino Sinaga
