# cobol-iso8583-ton-bridge

[![CI](https://github.com/Aloeidae/cobol-iso8583-ton-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/Aloeidae/cobol-iso8583-ton-bridge/actions/workflows/ci.yml)

An ISO 8583 payment switch backed by GnuCOBOL fixed-point clearing (`COMP-3`) and a TON Highload Wallet v3 settlement batcher.

[Use Cases](#use-cases) | [Quick Start](#quick-start) | [How It Works](#how-it-works) | [Ports & Endpoints](#ports--endpoints) | [CLI & Env Vars](#cli--env-vars) | [Repo Map](#repo-map)

## Use Cases

- **Faster cross-border merchant payouts:** Card payments normally take 2-3 days to settle by bank wire. Here, COBOL handles card checks and exact fee math, while net payouts go out together in one TON Highload Wallet batch.
- **Card checkout to TON wallets (such as Telegram Mini Apps):** Customers pay with a regular debit or credit card, and the merchant's TON address rides along in `DE 48` so settled funds land straight in their TON wallet.
- **Local ISO 8583 test bench:** Developers can simulate card swipes, invalid card declines (`14`), blocked merchant categories (`57`), and over-limit declines (`51`) over TCP without needing a live card processor.
- **Fee and rounding verification:** Because the GnuCOBOL binary and JS reference engine are parity-tested, teams can verify that modern payout services match legacy mainframe decimal math down to the last cent and nanoton.

## How It Works

1. A POS terminal (or `pos-sim.js`) sends a length-prefixed ISO 8583 `0100` or `0200` message over TCP with the merchant's TON wallet address in private field `DE 48`.
2. The switch passes fixed-width records (`ISO8583-MSG.cpy`) to the GnuCOBOL clearing binary (`iso-switch`), which:
   - validates the PAN with Luhn mod-10 (`LUHN-CHECK`)
   - enforces MCC and single-transaction limits
   - computes interchange, scheme, and acquirer fees in packed decimal (`COMP-3`)
   - masks the PAN (`BIN6******LAST4`) so raw card numbers never leave the switch
   - converts net fiat payout into `nanoton` (the integer base unit of Gram / `GRAM`, TON's native currency: `1 GRAM = 1,000,000,000 nanoton`)
3. The TON relayer aggregates approved merchant payouts into Highload Wallet v3 batches (up to 254 transfers per transaction) and simulates or broadcasts them to TON Testnet.

> When `cobol/bin/iso-switch` is compiled with `cobc`, the bridge executes the native GnuCOBOL binary. On hosts without `cobc`, it falls back to a BigInt reference engine with identical rounding rules.

## Quick Start

Run tests (Node.js 20+, zero external npm dependencies):

```bash
cd bridge
npm test
```

Compile the GnuCOBOL binary (Linux/macOS with `gnucobol` installed):

```bash
make build-cobol
make test
```

Start the switch and send a simulated card swipe:

```bash
# Terminal 1: start ISO 8583 TCP switch (8583) and HTTP API (8080)
cd bridge && npm start

# Terminal 2: send a mock $125.00 POS transaction
cd bridge && npm run pos -- --amount 12500

# Trigger dry-run TON Highload settlement batch
curl -X POST http://127.0.0.1:8080/settle
```

Or run everything in Docker with GnuCOBOL compiled inside the image:

```bash
docker build -t cobol-iso8583-ton-bridge .
docker run -p 8583:8583 -p 8080:8080 cobol-iso8583-ton-bridge
```

## Ports & Endpoints

| Service | Port | Endpoint / Protocol | Purpose |
| --- | --- | --- | --- |
| ISO 8583 Switch | `8583` | TCP (2-byte BE length prefix) | Handles `0100`/`0200` auth/sale, `0400` reversal, `0800` echo (`94` on duplicate) |
| HTTP API | `8080` | `GET /health` | Switch status and transaction count (unauthenticated) |
| HTTP API | `8080` | `GET /metrics` | Prometheus metrics (`iso8583_tx_total`, pending & settled counts) |
| HTTP API | `8080` | `GET /ledger` | Masked settlement records (no raw PANs) |
| HTTP API | `8080` | `POST /settle` | Builds and dispatches TON Highload payout batch |

## CLI & Env Vars

### `bridge/src/pos-sim.js`

| Flag | Default | Description |
| --- | --- | --- |
| `--port` | `8583` | Target ISO 8583 TCP switch port |
| `--pan` | `4111111111111111` | Test card number |
| `--amount` | `12500` | Transaction amount in minor units (cents) |
| `--mcc` | `5411` | 4-digit Merchant Category Code (`7995` and `6211` decline with `57`) |
| `--ton` | `EQD...0vo` | Destination TON address sent in `DE 48` |
| `--stan` | random 6-digit | Systems Trace Audit Number (`DE 11`) |

### `bridge/src/ton-relayer.js`

| Flag | Default | Description |
| --- | --- | --- |
| `--input` | required | Path to JSON array of settlement records |
| `--out` | stdout | Optional output file for TON batch manifest |
| `--mode` | `dry-run` | `dry-run` or `testnet` |

### Environment Variables

| Variable | Default | Description |
| --- | --- | --- |
| `ISO_TCP_PORT` | `8583` | ISO 8583 TCP listener port |
| `HTTP_PORT` | `8080` | Settlement HTTP API port |
| `SWITCH_API_TOKEN` | unset | Optional Bearer token required for `/metrics`, `/ledger`, and `/settle` |
| `COBOL_SWITCH_BIN` | `cobol/bin/iso-switch` | Path to compiled GnuCOBOL binary |
| `SWITCH_ENGINE` | auto | Set to `js` to force the JS reference engine |
| `TON_RPC_URL` | `https://testnet.toncenter.com/api/v2/jsonRPC` | TON Center JSON-RPC endpoint |
| `TON_API_KEY` | unset | Optional TON Center API key |
| `TON_SIGNED_BOC` | unset | Base64 signed BOC for `testnet` broadcast |

## Repo Map

```text
cobol-iso8583-ton-bridge/
├── cobol/
│   ├── copybooks/
│   │   ├── FEE-SCHEDULE.cpy     # Packed-decimal (COMP-3) fee and FX rates
│   │   ├── ISO8583-MSG.cpy      # Fixed-width ISO 8583 input record
│   │   └── SETTLEMENT-REC.cpy   # Fixed-width masked settlement output
│   └── src/
│       ├── iso-switch.cob       # Main COBOL auth and clearing engine
│       └── luhn.cob             # Luhn mod-10 validation subprogram
├── bridge/
│   ├── src/
│   │   ├── cobol-runner.js      # COBOL binary runner + BigInt reference engine
│   │   ├── iso8583.js           # ISO 8583 bitmap encoder/decoder
│   │   ├── pos-sim.js           # Mock POS TCP client
│   │   ├── server.js            # TCP switch + HTTP settlement API
│   │   └── ton-relayer.js       # TON Highload Wallet v3 batcher
│   └── test/
│       └── bridge.test.js       # Unit and live TCP/HTTP integration tests
├── .github/workflows/ci.yml
├── Dockerfile
├── Makefile
└── LICENSE
```
