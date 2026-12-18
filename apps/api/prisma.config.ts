import { defineConfig } from "prisma/config";

export default defineConfig({
  schema: "prisma/schema.prisma",
  migrations: { path: "prisma/migrations" },
  // `prisma generate` needs no database; the placeholder only keeps it from failing
  // when DATABASE_URL is unset. Commands that connect (migrate, db) use the real value.
  datasource: { url: process.env["DATABASE_URL"] ?? "postgresql://placeholder:placeholder@localhost:5432/placeholder" },
});
