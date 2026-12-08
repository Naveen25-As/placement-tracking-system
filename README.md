# Placement Tracking System

Full-stack app for students to track placement applications and for admins to monitor users, placements, and login activity.

| Layer | Stack |
|---|---|
| Frontend | React 18, Vite 6, React Router 6, Axios (`frontend/`) |
| Backend (Spring Boot) | Java 17, Spring Boot 3.4, Spring Data JPA, Spring Security + JWT (`backend/`) |
| AI Studio / Node Runtime | Node.js 22 + Express (`server.js` serving `/api/*` and `frontend/dist` on port 3000) |
| Database | Supabase PostgreSQL (`database/schema.sql` for reference; Hibernate creates/updates tables automatically) |

## Features

- Register / login / logout with JWT (BCrypt-hashed passwords, immediate token revocation on logout, login activity tracking)
- Students: dashboard stats (including Online Assessment), add / edit / delete / search / filter placement applications, profile management
- Admins: dashboard, user management (view / delete with self & admin-account protection), login activity (search, status and date filters), all placements

## Running in AI Studio / Node.js (Port 3000)

```bash
npm install
npm run dev
```

`npm run dev` builds `frontend/` and starts `server.js` on `http://0.0.0.0:3000` (with an in-memory store fallback when `DATABASE_URL` is not connected).

## 1. Supabase PostgreSQL Database

1. Create a Supabase project and obtain your PostgreSQL connection string (`Project Settings -> Database -> Connection string -> JDBC`).
2. Optionally run `database/schema.sql` in the Supabase SQL Editor, or let Hibernate (`ddl-auto=update`) create and update tables on startup.

## 2. Spring Boot Backend (`http://localhost:8080`)

Create `backend/.env` (git-ignored, loaded automatically) or export the environment variables:

```properties
DB_URL=jdbc:postgresql://db.<project-ref>.supabase.co:5432/postgres?sslmode=require
DB_USERNAME=postgres
DB_PASSWORD=<your_supabase_db_password>
# Base64 key, at least 256 bits: openssl rand -base64 64
JWT_SECRET=<output of openssl rand -base64 64>
JWT_EXPIRATION=86400000
# Optional: creates an admin account on first start
ADMIN_NAME=Admin
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=<strong password>
# Optional, comma-separated CORS origins
FRONTEND_URL=http://localhost:3000,http://localhost:5173
```

```bash
cd backend
./mvnw spring-boot:run
curl http://localhost:8080/api/health
```

## 3. Frontend (`frontend/`)

```bash
cd frontend
npm install
npm run dev        # /api is proxied to http://localhost:8080
npm run build      # production build in dist/
```

For production, set `VITE_API_BASE_URL` to your backend URL including `/api`.

## API Overview

| Method | Path | Auth |
|---|---|---|
| POST | `/api/auth/register`, `/api/auth/login`, `/api/auth/logout` | public / bearer |
| GET | `/api/health` | public |
| GET/POST | `/api/placements` (`search`, `status`, `page`, `size`) | user |
| GET/PUT/DELETE | `/api/placements/{id}` | owner |
| GET | `/api/placements/stats` | user |
| GET/PUT | `/api/users/profile` | user |
| GET | `/api/admin/dashboard`, `/api/admin/users`, `/api/admin/users/{id}`, `/api/admin/login-activities`, `/api/admin/placements` | admin |
| DELETE | `/api/admin/users/{id}` | admin |

Errors use `{ "success": false, "message": "...", "data": {field: error} }` with standard HTTP status codes (`400`, `401`, `403`, `404`, `409`, `500`).
