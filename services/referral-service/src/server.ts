import dotenv from "dotenv";
import { createApp } from "./app.js";
import { env } from "./env.js";
import { prisma } from "./db.js";
import { shutdownGracefully } from "./lib/lifecycle.js";

dotenv.config();

const app = createApp();
const server = app.listen(env.PORT, env.HOST, () => {
  console.log(`[referral-service] listening on http://${env.HOST}:${env.PORT}`);
});

async function shutdown(signal: string) {
  console.log(`[referral-service] received ${signal}, shutting down`);
  await shutdownGracefully(
    callback => server.close(callback),
    () => prisma.$disconnect(),
    code => process.exit(code),
    (message, error) => console.error(`[referral-service] ${message}`, error)
  );
}

process.on("SIGINT", () => {
  void shutdown("SIGINT");
});
process.on("SIGTERM", () => {
  void shutdown("SIGTERM");
});
