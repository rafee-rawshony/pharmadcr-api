# PharmaDCR API

An offline-first REST API backend for a **Pharmaceutical Daily Call Report (DCR) & Prescription Capture** mobile application. Built for Medical Promotion Officers (MPOs) to sync field visits, sample distributions, doctor requests, and prescription photos reliably from low-connectivity areas.

---

## System & Data Flow

```text
[Android App (Offline Room DB)]
       │
       ├── 1. POST /api/v1/auth/login ─────────────────────► [JWT Auth]
       ├── 2. GET  /api/v1/sync/master-data ───────────────► [Doctors, Products, Stocks, Tour Plan]
       ├── 3. POST /api/v1/sync/upload-prescription-image ─► [Multer RAM Buffer] ──► [Cloudinary]
       └── 4. POST /api/v1/sync/visits & /prescriptions ───► [Idempotency Check + DB Transaction]
                                                                      │
                                                                      ▼
                                                        [Oracle Autonomous Database]
                                                                      │
                                                                      ▼
                                                         [SAP Sync (/api/v1/sap/*)]
```

---

## Core Features

- **Offline-First Batch Sync:** Downloads active territory doctors, product catalog, sample stocks, and today's tour plan in one request; accepts batched offline visits and prescriptions once back online.
- **Idempotency & Transactions:** Prevents duplicate uploads using client-generated `visit_id` / `prescription_id` and performs atomic sample stock deduction with automatic rollback on failure.
- **Stateless Image Upload:** Streams prescription images (JPG, PNG, WEBP up to 5MB) from memory (`Multer`) directly to **Cloudinary**.
- **Pooled Oracle Connection & Health Check:** Uses lazy singleton `oracledb` connection pooling and exposes `/api/v1/health` for uptime monitoring.
- **SAP Sync Queue:** Tracks `sap_sync_status` (`PENDING` / `SYNCED`) across visits and prescriptions with batch sync and status endpoints.

---

## Tech Stack

- **Runtime & Framework:** Node.js (`>=20`), Express 5 (ESM)
- **Database:** Oracle Autonomous Database (`oracledb` Thin mode)
- **Media Storage:** Cloudinary + Multer (`memoryStorage`)
- **Authentication:** JWT (`jsonwebtoken`) & `bcryptjs`
- **Deployment:** Render

---

## API Endpoints

| Method | Endpoint | Auth | Description |
| --- | --- | --- | --- |
| `GET` | `/` | No | Service status check |
| `GET` | `/api/v1/health` | No | Oracle DB connection & health check |
| `POST` | `/api/v1/auth/login` | No | Authenticate MPO and return JWT |
| `GET` | `/api/v1/mpo/dashboard` | Yes | Today's summary stats, recent visits & prescriptions |
| `POST` | `/api/v1/mpo/doctors` | Yes | Submit a new doctor approval request (`PENDING`) |
| `GET` | `/api/v1/mpo/doctors/requests` | Yes | List doctor requests submitted by the MPO |
| `PATCH` | `/api/v1/mpo/doctors/:doctorId/approval` | Yes | Approve or reject a doctor request |
| `GET` | `/api/v1/sync/master-data` | Yes | Download doctors, products, stocks & tour plan |
| `POST` | `/api/v1/sync/visits` | Yes | Batch sync offline DCR visits & deduct sample stock |
| `POST` | `/api/v1/sync/upload-prescription-image` | Yes | Upload prescription photo to Cloudinary |
| `POST` | `/api/v1/sync/prescriptions` | Yes | Batch sync captured prescriptions |
| `POST` | `/api/v1/sap/sync-pending` | Yes | Sync pending visits & prescriptions to SAP |
| `GET` | `/api/v1/sap/status` | Yes | View SAP sync queue counts |

---

## Local Setup

1. **Install dependencies:**
   ```bash
   pnpm install
   ```

2. **Create a `.env` file in the project root:**
   ```env
   PORT=5000
   DB_USER=your_oracle_user
   DB_PASSWORD=your_oracle_password
   DB_CONNECT_STRING=your_oracle_connect_string
   JWT_SECRET=your_jwt_secret
   CLOUDINARY_CLOUD_NAME=your_cloud_name
   CLOUDINARY_API_KEY=your_api_key
   CLOUDINARY_API_SECRET=your_api_secret
   ```

3. **Run the server:**
   ```bash
   pnpm dev    # Development (nodemon)
   pnpm start  # Production (node server.js)
   ```
